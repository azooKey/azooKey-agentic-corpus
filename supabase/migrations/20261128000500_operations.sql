create function public.corpus_dataset_register(p_dataset jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  d corpus.dataset_revisions;
begin
  insert into corpus.dataset_revisions (slug, name, revision, source_url, license, attribution, policy_note)
    values (p_dataset->>'slug', p_dataset->>'name', p_dataset->>'revision', p_dataset->>'source_url',
      p_dataset->>'license', p_dataset->>'attribution', p_dataset->>'policy_note')
    returning * into d;
  insert into corpus.audit_events (event, details) values ('dataset.registered', jsonb_build_object('dataset_revision_id', d.id));
  return to_jsonb(d);
end;
$$;

create function public.corpus_dataset_policy(p_dataset uuid, p_policy jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  d corpus.dataset_revisions;
begin
  update corpus.dataset_revisions set paused = (p_policy->>'paused')::boolean,
    allow_agent_input = (p_policy->>'allow_agent_input')::boolean,
    allow_result_export = (p_policy->>'allow_result_export')::boolean,
    allow_raw_export = (p_policy->>'allow_raw_export')::boolean,
    allow_training = (p_policy->>'allow_training')::boolean,
    policy_note = p_policy->>'policy_note',
    approved_at = case when (p_policy->>'approved')::boolean then coalesce(approved_at, now()) end
  where id = p_dataset returning * into d;
  if not found then perform corpus.fail('DATASET_NOT_FOUND'); end if;
  insert into corpus.audit_events (event, details)
    values ('dataset.policy', jsonb_build_object('dataset_revision_id', d.id, 'policy', p_policy));
  return to_jsonb(d);
end;
$$;

create function public.corpus_dataset_list() returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(to_jsonb(d) order by d.slug, d.revision), '[]') from corpus.dataset_revisions d
$$;

create function public.corpus_import(p_dataset uuid, p_samples jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  d corpus.dataset_revisions;
  s corpus.samples;
  item jsonb;
  v_pool text;
  result_count integer := 0;
  input_hash text;
begin
  select * into d from corpus.dataset_revisions where id = p_dataset for update;
  if not found then perform corpus.fail('DATASET_NOT_FOUND'); end if;
  if not d.paused then perform corpus.fail('PAUSE_REQUIRED'); end if;
  if jsonb_array_length(p_samples) not between 1 and 100 then perform corpus.fail('INVALID_RESULTS'); end if;
  for item in select value from jsonb_array_elements(p_samples) loop
    v_pool := item->>'pool';
    input_hash := encode(sha256(convert_to((item->'input')::text, 'UTF8')), 'hex');
    insert into corpus.samples (dataset_revision_id, source_id, source_group_id, task_type, task_version,
      input, input_hash, pool, priority)
      values (d.id, item->>'source_id', item->>'source_group_id', item->>'task_type',
        (item->>'task_version')::integer, item->'input', input_hash, v_pool, (item->>'priority')::integer)
      on conflict (dataset_revision_id, source_id, task_type, task_version) do nothing returning * into s;
    if found then
      if v_pool in ('gold', 'holdout') then
        insert into corpus.gold_answers (sample_id, accepted_results) values (s.id, item->'gold_results');
      else
        insert into corpus.work_items (sample_id, round) values (s.id, 0);
      end if;
      result_count := result_count + 1;
    elsif not exists (
      select 1 from corpus.samples old left join corpus.gold_answers g on g.sample_id = old.id
      where old.dataset_revision_id = d.id and old.source_id = item->>'source_id' and old.task_type = item->>'task_type'
        and old.task_version = (item->>'task_version')::integer and old.input = item->'input'
        and old.pool = v_pool and old.priority = (item->>'priority')::integer
        and old.source_group_id is not distinct from (item->>'source_group_id')
        and g.accepted_results is not distinct from (item->'gold_results')
    ) then
      perform corpus.fail('IMPORT_CONFLICT');
    end if;
  end loop;
  if result_count > 0 then
    insert into corpus.audit_events (event, details)
      values ('dataset.imported', jsonb_build_object('dataset_revision_id', d.id, 'inserted', result_count));
  end if;
  return jsonb_build_object('inserted', result_count, 'unchanged', jsonb_array_length(p_samples) - result_count);
end;
$$;

create function public.corpus_review_queue(p_dataset uuid, p_limit integer, p_after uuid default null) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(to_jsonb(q)), '[]') from (
    select s.id as sample_id, s.task_type, s.task_version, s.input, r.state
    from corpus.resolutions r join corpus.samples s on s.id = r.sample_id
    where s.dataset_revision_id = p_dataset and r.state = 'disputed' and (p_after is null or s.id > p_after)
    order by s.id limit least(p_limit, 100)
  ) q
$$;

create function public.corpus_inspect(p_sample uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select jsonb_build_object('sample', to_jsonb(s), 'resolution',
    (select to_jsonb(r) from corpus.resolutions r where r.sample_id = s.id),
    'annotations', coalesce((select jsonb_agg(to_jsonb(a) order by a.created_at)
      from corpus.annotations a where a.sample_id = s.id), '[]'),
    'reviews', coalesce((select jsonb_agg(to_jsonb(r) order by r.created_at)
      from corpus.operator_reviews r where r.sample_id = s.id), '[]')
  ) from corpus.samples s where s.id = p_sample
$$;

create function public.corpus_operator_review(p_sample uuid, p_task_type text, p_task_version integer,
  p_result jsonb, p_reviewer text, p_adjudicate boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  s corpus.samples;
  review_id uuid;
begin
  select * into s from corpus.samples where id = p_sample;
  if not found then perform corpus.fail('SAMPLE_NOT_FOUND'); end if;
  if s.pool not in ('priority', 'random') or s.task_type <> p_task_type or s.task_version <> p_task_version then
    perform corpus.fail('TASK_VERSION_MISMATCH');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_sample::text, 1));
  insert into corpus.operator_reviews (sample_id, reviewer, result, adjudicate)
    values (s.id, p_reviewer, p_result, p_adjudicate) returning id into review_id;
  insert into corpus.audit_events (event, details)
    values ('sample.reviewed', jsonb_build_object('sample_id', s.id, 'review_id', review_id));
  perform corpus.resolve(s.id);
  return (select to_jsonb(r) from corpus.resolutions r where r.sample_id = s.id);
end;
$$;

create function public.corpus_reputation(p_contributor uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(to_jsonb(q)), '[]') from (
    select agent.id as agent_id, agent.harness, agent.model, a.contributor_id, s.task_type, s.task_version,
      count(*) filter (where a.gold_correct is not null) as gold_seen,
      count(*) filter (where a.gold_correct) as gold_correct,
      count(*) filter (where a.gold_correct is null) as normal_submissions
    from corpus.annotations a join corpus.samples s on s.id = a.sample_id
      join corpus.submissions sub on sub.id = a.submission_id join corpus.leases l on l.id = sub.lease_id
      join corpus.sessions sess on sess.id = l.session_id join corpus.agents agent on agent.id = sess.agent_id
    where a.contributor_id = p_contributor and a.invalidated_at is null
    group by agent.id, agent.harness, agent.model, a.contributor_id, s.task_type, s.task_version
  ) q
$$;

create function public.corpus_disable_contributor(p_contributor uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  affected uuid[];
  sample uuid;
  invalidated integer;
begin
  update corpus.contributors set disabled_at = coalesce(disabled_at, now()) where id = p_contributor;
  if not found then perform corpus.fail('CONTRIBUTOR_NOT_FOUND'); end if;
  update corpus.agent_tokens set revoked_at = coalesce(revoked_at, now()) where contributor_id = p_contributor;
  update corpus.leases set state = 'released' where contributor_id = p_contributor and state = 'active';
  select coalesce(array_agg(distinct a.sample_id order by a.sample_id), '{}') into affected
    from corpus.annotations a where a.contributor_id = p_contributor
      and a.invalidated_at is null and a.work_item_id is not null;
  update corpus.work_items set completed_by = null, lease_id = null where completed_by = p_contributor;
  update corpus.annotations set invalidated_at = now()
    where contributor_id = p_contributor and invalidated_at is null;
  get diagnostics invalidated = row_count;
  foreach sample in array affected loop
    perform corpus.resolve(sample);
  end loop;
  insert into corpus.audit_events (event, details) values ('contributor.disabled',
    jsonb_build_object('contributor_id', p_contributor, 'reason', p_reason, 'invalidated', invalidated));
  return jsonb_build_object('invalidated', invalidated, 'recomputed', cardinality(affected));
end;
$$;

create function public.corpus_release_create(p_dataset uuid, p_version text, p_mode text) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  d corpus.dataset_revisions;
  meta jsonb;
  row_count integer;
begin
  select * into d from corpus.dataset_revisions where id = p_dataset for share;
  if not found then perform corpus.fail('DATASET_NOT_FOUND'); end if;
  if d.approved_at is null or
    (p_mode = 'training' and not d.allow_training) or
    (p_mode in ('corpus', 'diff') and not d.allow_result_export) or
    (p_mode = 'corpus' and not d.allow_raw_export) or
    p_mode not in ('training', 'corpus', 'diff') then perform corpus.fail('EXPORT_NOT_ALLOWED'); end if;
  perform pg_advisory_xact_lock(hashtextextended(d.id::text || '/' || p_version, 2));
  select metadata into meta from corpus.releases where dataset_revision_id = d.id and version = p_version;
  if found then
    if meta->>'mode' <> p_mode then perform corpus.fail('REQUEST_CONFLICT'); end if;
    return meta;
  end if;
  meta := jsonb_build_object('dataset', d.slug, 'name', d.name, 'source_revision', d.revision,
    'source_url', d.source_url, 'license', d.license, 'attribution', d.attribution,
    'version', p_version, 'mode', p_mode, 'format_version', 1, 'created_at', now());
  insert into corpus.releases (dataset_revision_id, version, metadata) values (d.id, p_version, meta);
  insert into corpus.release_items (dataset_revision_id, version, ordinal, row_data)
  select d.id, p_version, row_number() over (order by s.source_id collate "C", s.task_type, s.task_version)::int,
    jsonb_strip_nulls(jsonb_build_object('sample_id', s.id, 'source_dataset', d.slug,
      'source_revision', d.revision, 'source_sample_id', s.source_id, 'source_group_id', s.source_group_id,
      'task_type', s.task_type, 'task_version', s.task_version, 'reading',
      case r.result->>'verdict' when 'correct' then s.input->>'reading' when 'incorrect' then r.result->>'corrected_reading' end,
      'verdict', r.result->>'verdict', 'annotation_status', 'verified', 'quality_control_version', r.qc_version)) ||
    case when p_mode <> 'diff' then jsonb_build_object('text', s.input->'text', 'context', coalesce(s.input->'context', '[]'))
      else '{}'::jsonb end
  from corpus.samples s join corpus.resolutions r on r.sample_id = s.id
  where s.dataset_revision_id = d.id and r.state = 'verified' and s.task_type = 'reading_review'
    and r.result->>'verdict' in ('correct', 'incorrect')
    and (p_mode <> 'diff' or r.result->>'verdict' = 'incorrect');
  get diagnostics row_count = row_count;
  meta := meta || jsonb_build_object('rows', row_count);
  update corpus.releases set metadata = meta where dataset_revision_id = d.id and version = p_version;
  insert into corpus.audit_events (event, details) values ('release.created', meta);
  return meta;
end;
$$;

create function public.corpus_release_page(p_dataset uuid, p_version text, p_after integer)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog as $$
declare
  r corpus.releases;
  d corpus.dataset_revisions;
begin
  select * into r from corpus.releases where dataset_revision_id = p_dataset and version = p_version;
  if not found then perform corpus.fail('RELEASE_NOT_FOUND'); end if;
  select * into d from corpus.dataset_revisions where id = p_dataset;
  if d.approved_at is null or
    (r.metadata->>'mode' = 'training' and not d.allow_training) or
    (r.metadata->>'mode' in ('corpus', 'diff') and not d.allow_result_export) or
    (r.metadata->>'mode' = 'corpus' and not d.allow_raw_export) then perform corpus.fail('EXPORT_NOT_ALLOWED'); end if;
  return (select coalesce(jsonb_agg(to_jsonb(q) order by q.ordinal), '[]') from (
    select ordinal, row_data from corpus.release_items
    where dataset_revision_id = p_dataset and version = p_version and ordinal > p_after
    order by ordinal limit 100
  ) q);
end;
$$;

create function public.corpus_release_publish(p_dataset uuid, p_version text, p_url text)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  d corpus.dataset_revisions;
  r corpus.releases;
begin
  select * into d from corpus.dataset_revisions where id = p_dataset for share;
  select * into r from corpus.releases where dataset_revision_id = p_dataset and version = p_version for update;
  if not found then perform corpus.fail('RELEASE_NOT_FOUND'); end if;
  if d.approved_at is null or not d.allow_result_export or r.metadata->>'mode' = 'training'
    or (r.metadata->>'mode' = 'corpus' and not d.allow_raw_export) then
    perform corpus.fail('EXPORT_NOT_ALLOWED');
  end if;
  if r.published_at is not null and r.publication_url <> p_url then perform corpus.fail('REQUEST_CONFLICT'); end if;
  if r.published_at is null then
    update corpus.releases set publication_url = p_url, published_at = now()
      where dataset_revision_id = p_dataset and version = p_version;
    insert into corpus.audit_events (event, details) values ('release.published',
      jsonb_build_object('dataset_revision_id', p_dataset, 'version', p_version, 'url', p_url));
  end if;
  return jsonb_build_object('version', p_version, 'url', p_url);
end;
$$;

create function public.corpus_holdout(p_dataset uuid, p_answers boolean) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(jsonb_build_object('sample_id', s.id, 'task_type', s.task_type,
    'task_version', s.task_version, 'input', s.input) ||
    case when p_answers then jsonb_build_object('accepted_results', g.accepted_results) else '{}'::jsonb end
    order by s.source_id), '[]')
    from corpus.samples s join corpus.gold_answers g on g.sample_id = s.id
    where s.dataset_revision_id = p_dataset and s.pool = 'holdout'
$$;

create function public.corpus_task_settings(p_type text, p_version integer, p_settings jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  d corpus.task_definitions;
begin
  update corpus.task_definitions set
    max_batch_size = coalesce((p_settings->>'max_batch_size')::integer, max_batch_size),
    lease_minutes = coalesce((p_settings->>'lease_minutes')::integer, lease_minutes),
    max_lease_minutes = coalesce((p_settings->>'max_lease_minutes')::integer, max_lease_minutes),
    random_verify_percent = coalesce((p_settings->>'random_verify_percent')::integer, random_verify_percent),
    new_gold_percent = coalesce((p_settings->>'new_gold_percent')::integer, new_gold_percent),
    regular_gold_percent = coalesce((p_settings->>'regular_gold_percent')::integer, regular_gold_percent),
    trusted_gold_percent = coalesce((p_settings->>'trusted_gold_percent')::integer, trusted_gold_percent)
  where task_type = p_type and version = p_version returning * into d;
  if not found then perform corpus.fail('UNSUPPORTED_TASK'); end if;
  insert into corpus.audit_events (event, details) values ('task.settings', to_jsonb(d));
  return to_jsonb(d);
end;
$$;

select corpus.restrict_rpcs();
