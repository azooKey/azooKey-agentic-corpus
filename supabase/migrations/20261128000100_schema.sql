create schema corpus;
revoke all on schema corpus from public, anon, authenticated;

create table corpus.task_definitions (
  task_type text not null,
  version integer not null check (version > 0),
  max_batch_size integer not null default 50 check (max_batch_size between 1 and 50),
  lease_minutes integer not null default 30 check (lease_minutes between 1 and 120),
  max_lease_minutes integer not null default 120 check (max_lease_minutes between lease_minutes and 240),
  random_verify_percent integer not null default 5 check (random_verify_percent between 0 and 100),
  new_gold_percent integer not null default 10 check (new_gold_percent between 0 and 100),
  regular_gold_percent integer not null default 5 check (regular_gold_percent between 0 and new_gold_percent),
  trusted_gold_percent integer not null default 2 check (trusted_gold_percent between 0 and regular_gold_percent),
  primary key (task_type, version)
);
insert into corpus.task_definitions (task_type, version) values ('reading_review', 1);

create table corpus.contributors (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid unique not null references auth.users(id),
  display_name text not null,
  show_on_leaderboard boolean not null default false,
  disabled_at timestamptz
);

create table corpus.agent_tokens (
  id uuid primary key default gen_random_uuid(),
  contributor_id uuid not null references corpus.contributors(id),
  secret_hash text unique not null check (secret_hash ~ '^[0-9a-f]{64}$'),
  gold_offset integer not null default floor(random() * 100)::int check (gold_offset between 0 and 99),
  quota integer not null check (quota between 1 and 1000),
  issued_items integer not null default 0 check (issued_items between 0 and quota),
  terms_version text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);

create table corpus.agents (
  id uuid primary key default gen_random_uuid(),
  contributor_id uuid not null references corpus.contributors(id),
  harness text not null,
  model text not null default '',
  model_version text not null default '',
  unique (contributor_id, harness, model, model_version)
);

create table corpus.sessions (
  id uuid primary key default gen_random_uuid(),
  token_id uuid not null references corpus.agent_tokens(id),
  agent_id uuid not null references corpus.agents(id),
  request_id uuid not null,
  capabilities jsonb not null,
  created_at timestamptz not null default now(),
  unique (token_id, request_id)
);

create table corpus.dataset_revisions (
  id uuid primary key default gen_random_uuid(),
  slug text not null,
  name text not null,
  revision text not null,
  source_url text not null,
  license text not null,
  attribution text not null,
  policy_note text not null,
  allow_agent_input boolean not null default false,
  allow_raw_export boolean not null default false,
  allow_result_export boolean not null default false,
  allow_training boolean not null default false,
  approved_at timestamptz,
  paused boolean not null default true,
  unique (slug, revision)
);

create table corpus.samples (
  id uuid primary key default gen_random_uuid(),
  dataset_revision_id uuid not null references corpus.dataset_revisions(id),
  source_id text not null,
  source_group_id text,
  task_type text not null,
  task_version integer not null,
  input jsonb not null check (jsonb_typeof(input) = 'object'),
  input_hash text not null,
  priority integer not null default 0,
  pool text not null check (pool in ('priority', 'random', 'gold', 'holdout')),
  foreign key (task_type, task_version) references corpus.task_definitions,
  unique (dataset_revision_id, source_id, task_type, task_version)
);

create table corpus.work_items (
  id uuid primary key default gen_random_uuid(),
  sample_id uuid not null references corpus.samples(id),
  round integer not null check (round >= 0),
  completed_by uuid references corpus.contributors(id),
  lease_id uuid,
  unique (sample_id, round)
);
create index work_items_available on corpus.work_items (sample_id) where completed_by is null;

create table corpus.gold_answers (
  sample_id uuid primary key references corpus.samples(id),
  accepted_results jsonb not null check (jsonb_array_length(accepted_results) > 0)
);

create table corpus.leases (
  id uuid primary key default gen_random_uuid(),
  contributor_id uuid not null references corpus.contributors(id),
  session_id uuid not null references corpus.sessions(id),
  request_id uuid not null,
  task_type text not null,
  task_version integer not null,
  extension_minutes integer not null,
  max_expires_at timestamptz not null,
  state text not null default 'active' check (state in ('active', 'submitted', 'released')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  foreign key (task_type, task_version) references corpus.task_definitions,
  unique (session_id, request_id)
);
alter table corpus.work_items add foreign key (lease_id) references corpus.leases(id);
create index leases_contributor on corpus.leases(contributor_id, expires_at) where state = 'active';

create table corpus.lease_items (
  lease_id uuid not null references corpus.leases(id),
  sample_id uuid not null references corpus.samples(id),
  work_item_id uuid references corpus.work_items(id),
  ordinal integer not null,
  primary key (lease_id, sample_id),
  unique (lease_id, ordinal)
);
create index lease_items_sample on corpus.lease_items(sample_id, lease_id);

create table corpus.submissions (
  id uuid primary key,
  lease_id uuid not null unique references corpus.leases(id),
  payload jsonb not null,
  response jsonb not null,
  received_at timestamptz not null default now()
);

create table corpus.annotations (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null references corpus.submissions(id),
  sample_id uuid not null references corpus.samples(id),
  work_item_id uuid references corpus.work_items(id),
  contributor_id uuid not null references corpus.contributors(id),
  result jsonb not null,
  gold_correct boolean,
  invalidated_at timestamptz,
  created_at timestamptz not null default now(),
  unique (submission_id, sample_id)
);
create index annotations_sample on corpus.annotations(sample_id) where invalidated_at is null;
create index annotations_contributor on corpus.annotations(contributor_id) where invalidated_at is null;

create table corpus.operator_reviews (
  id uuid primary key default gen_random_uuid(),
  sample_id uuid not null references corpus.samples(id),
  reviewer text not null,
  result jsonb not null,
  adjudicate boolean not null default false,
  created_at timestamptz not null default clock_timestamp()
);

create table corpus.resolutions (
  sample_id uuid primary key references corpus.samples(id),
  state text not null check (state in ('pending', 'provisional', 'disputed', 'verified')),
  result jsonb,
  annotation_ids uuid[] not null,
  operator_review_id uuid references corpus.operator_reviews(id),
  qc_version text not null,
  updated_at timestamptz not null default now()
);

create table corpus.releases (
  dataset_revision_id uuid not null references corpus.dataset_revisions(id),
  version text not null,
  metadata jsonb not null,
  publication_url text,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (dataset_revision_id, version)
);

create table corpus.release_items (
  dataset_revision_id uuid not null,
  version text not null,
  ordinal integer not null,
  row_data jsonb not null,
  primary key (dataset_revision_id, version, ordinal),
  foreign key (dataset_revision_id, version) references corpus.releases
);

create table corpus.audit_events (
  id bigint generated always as identity primary key,
  event text not null,
  details jsonb not null,
  created_at timestamptz not null default now()
);
