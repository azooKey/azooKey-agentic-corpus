insert into corpus.task_definitions (task_type, version, new_gold_percent, regular_gold_percent, trusted_gold_percent)
values ('reading_adjudication', 1, 0, 0, 0);

alter table corpus.work_items
  add column review_basis uuid[],
  add column review_candidates jsonb;
create unique index work_items_review_basis on corpus.work_items (sample_id, review_basis)
  where review_basis is not null;
create index annotations_review_work on corpus.annotations (work_item_id)
  where work_item_id is not null and invalidated_at is null;

alter table corpus.resolutions
  add column next_review_work_item_id uuid references corpus.work_items(id),
  add column accepted_results jsonb not null default '[]';

-- A work item captures one set of evidence. Keep it stable across lease retries.
-- If upstream evidence is replaced, give the replacement its own work item.
create function corpus.dispute_work(p_sample uuid, p_basis uuid[], p_a jsonb, p_b jsonb, p_c jsonb default null)
returns corpus.work_items language plpgsql set search_path = pg_catalog as $$
declare
  work corpus.work_items;
  candidates jsonb;
begin
  select * into work from corpus.work_items
    where sample_id = p_sample and review_basis = p_basis;
  if found then return work; end if;

  candidates := case when random() < 0.5 then jsonb_build_object('A', p_a, 'B', p_b)
    else jsonb_build_object('A', p_b, 'B', p_a) end;
  if p_c is not null then candidates := candidates || jsonb_build_object('C', p_c); end if;
  insert into corpus.work_items (sample_id, round, review_basis, review_candidates)
    select p_sample, greatest(1, coalesce(max(round), 1)) + 1, p_basis, candidates
    from corpus.work_items where sample_id = p_sample
    returning * into work;
  return work;
end;
$$;

create or replace function corpus.resolve(p_sample uuid) returns void language plpgsql
set search_path = pg_catalog as $$
declare
  s corpus.samples;
  a corpus.annotations;
  b corpus.annotations;
  adjudicator corpus.annotations;
  work corpus.work_items;
  reviewer corpus.operator_reviews;
  a_key jsonb;
  b_key jsonb;
  next_result jsonb;
  next_state text := 'pending';
  evidence uuid[] := '{}';
  used_review uuid;
  next_review uuid;
  accepted jsonb := '[]';
  qc text := 'reading_review_qc/2';
begin
  select * into s from corpus.samples where id = p_sample;
  if s.pool not in ('priority', 'random') then return; end if;
  if s.task_type <> 'reading_review' or s.task_version <> 1 then
    perform corpus.fail('UNSUPPORTED_TASK');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_sample::text, 1));
  select ann.* into a
  from corpus.annotations ann join corpus.work_items w on w.id = ann.work_item_id
  where ann.sample_id = p_sample and ann.invalidated_at is null and w.round = 0;
  select ann.* into b
  from corpus.annotations ann join corpus.work_items w on w.id = ann.work_item_id
  where ann.sample_id = p_sample and ann.invalidated_at is null and w.round = 1;
  if a.id is not null then
    evidence := array_append(evidence, a.id);
    a_key := corpus.result_key(s.task_type, s.task_version, a.result);
    if a_key->>'verdict' = 'correct' then
      next_state := 'provisional';
      next_result := a_key;
    end if;
  end if;
  if b.id is not null then
    evidence := array_append(evidence, b.id);
    b_key := corpus.result_key(s.task_type, s.task_version, b.result);
  end if;
  if a.id is not null and b.id is not null and a.contributor_id <> b.contributor_id then
    next_state := 'disputed';
    next_result := null;
    if a_key = b_key then
      next_state := 'verified';
      next_result := a_key;
    else
      select * into reviewer from corpus.operator_reviews where sample_id = p_sample
      order by created_at desc, id desc limit 1;
      if reviewer.adjudicate then
        next_state := 'verified';
        next_result := corpus.result_key(s.task_type, s.task_version, reviewer.result);
        used_review := reviewer.id;
      else
        work := corpus.dispute_work(p_sample, evidence, a_key, b_key);
        select * into adjudicator from corpus.annotations
          where work_item_id = work.id and invalidated_at is null;
        if adjudicator.result->>'decision' = 'propose' then
          evidence := array_append(evidence, adjudicator.id);
          work := corpus.dispute_work(p_sample, evidence, a_key, b_key,
            corpus.result_key(s.task_type, s.task_version, adjudicator.result->'proposal'));
          select * into adjudicator from corpus.annotations
            where work_item_id = work.id and invalidated_at is null;
        end if;
        if adjudicator.id is null then
          next_review := work.id;
        else
          evidence := array_append(evidence, adjudicator.id);
          if adjudicator.result->>'decision' = 'accept' then
            select jsonb_agg(candidate order by (candidate->>'verdict' = 'correct') desc,
              (candidate->>'corrected_reading') collate "C", candidate)
            into accepted
            from (
              select work.review_candidates->choice as candidate
              from jsonb_array_elements_text(adjudicator.result->'choices') choices(choice)
            ) chosen;
            next_state := 'verified';
            next_result := accepted->0;
            qc := 'reading_review_qc/3';
          end if;
        end if;
      end if;
    end if;
  end if;
  insert into corpus.resolutions as r
    (sample_id, state, result, annotation_ids, operator_review_id, qc_version, next_review_work_item_id, accepted_results)
    values (p_sample, next_state, next_result, evidence, used_review, qc, next_review, accepted)
  on conflict (sample_id) do update set state = excluded.state, result = excluded.result,
    annotation_ids = excluded.annotation_ids, operator_review_id = excluded.operator_review_id,
    qc_version = excluded.qc_version, next_review_work_item_id = excluded.next_review_work_item_id,
    accepted_results = excluded.accepted_results, updated_at = now()
  where (r.state, r.result, r.annotation_ids, r.operator_review_id, r.qc_version, r.next_review_work_item_id, r.accepted_results)
    is distinct from (excluded.state, excluded.result, excluded.annotation_ids, excluded.operator_review_id,
      excluded.qc_version, excluded.next_review_work_item_id, excluded.accepted_results);
end;
$$;

create function corpus.validate_dispute_review(p_sample corpus.samples, work corpus.work_items, p_result jsonb)
returns void language plpgsql set search_path = pg_catalog as $$
declare
  candidate jsonb;
  choices jsonb := p_result->'choices';
begin
  -- Submission holds the work-item row. Match the lock order of annotation
  -- invalidation and let a replaced set of candidates expire without resolving it.
  perform pg_advisory_xact_lock(hashtextextended(p_sample.id::text, 1));
  if not exists (select 1 from corpus.resolutions
    where sample_id = p_sample.id and next_review_work_item_id = work.id) then
    perform corpus.fail('LEASE_INACTIVE');
  end if;
  if nullif(btrim(p_result->>'reason'), '') is null then perform corpus.fail('INVALID_RESULTS'); end if;

  case p_result->>'decision'
    when 'accept' then
      if jsonb_typeof(choices) is distinct from 'array' then perform corpus.fail('INVALID_RESULTS'); end if;
      if jsonb_array_length(choices) not between 1 and 3 or exists (
        select 1 from jsonb_array_elements_text(choices) selected(choice)
        where choice is null or not (work.review_candidates ? choice)
          or (jsonb_array_length(choices) > 1
            and work.review_candidates->choice->>'verdict' not in ('correct', 'incorrect'))
      ) or (select count(distinct value) from jsonb_array_elements_text(choices)) <> jsonb_array_length(choices)
      then perform corpus.fail('INVALID_RESULTS'); end if;
    when 'propose' then
      candidate := corpus.result_key(p_sample.task_type, p_sample.task_version, p_result->'proposal');
      if work.review_candidates ? 'C'
        or coalesce(candidate->>'verdict', '') not in ('correct', 'incorrect', 'ambiguous', 'invalid')
        or (candidate->>'verdict' = 'incorrect' and nullif(candidate->>'corrected_reading', '') is null)
        or candidate in (work.review_candidates->'A', work.review_candidates->'B')
      then perform corpus.fail('INVALID_RESULTS'); end if;
    when 'undecided' then
      null;
    else
      perform corpus.fail('INVALID_RESULTS');
  end case;
end;
$$;

create or replace function corpus.process_annotation(p_sample corpus.samples, p_item uuid, p_result jsonb)
returns void language plpgsql set search_path = pg_catalog as $$
declare
  work corpus.work_items;
begin
  if p_sample.task_type = 'reading_review' and p_sample.task_version = 1 then
    select * into work from corpus.work_items where id = p_item;
    if work.round >= 2 then
      perform corpus.validate_dispute_review(p_sample, work, p_result);
    elsif work.round = 0 and (p_result->>'verdict' <> 'correct' or p_sample.pool = 'random'
        or get_byte(sha256(convert_to(p_sample.id::text, 'UTF8')), 0) * 100 < 256 * (
          select random_verify_percent from corpus.task_definitions
          where task_type = p_sample.task_type and version = p_sample.task_version)) then
      insert into corpus.work_items (sample_id, round) values (p_sample.id, 1)
      on conflict (sample_id, round) do nothing;
    end if;
    perform corpus.resolve(p_sample.id);
    return;
  end if;
  perform corpus.fail('UNSUPPORTED_TASK');
end;
$$;

create or replace function corpus.lease_response(l corpus.leases, t corpus.agent_tokens) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('lease_id', l.id, 'task_type', l.task_type, 'task_version', l.task_version,
    'expires_at', l.expires_at, 'remaining_quota', t.quota - t.issued_items,
    'items', (
      select jsonb_agg(jsonb_build_object(
        'sample_id', s.id,
        'input', case when w.review_candidates is null then s.input
          else s.input || jsonb_build_object('candidates', w.review_candidates) end,
        'source', jsonb_strip_nulls(jsonb_build_object(
          'dataset', d.name, 'dataset_url', d.source_url, 'reference', s.source_group_id,
          'license', d.license, 'attribution', d.attribution
        ))
      ) order by li.ordinal)
      from corpus.lease_items li join corpus.samples s on s.id = li.sample_id
      left join corpus.work_items w on w.id = li.work_item_id
      join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      where li.lease_id = l.id
    ))
$$;

create or replace function public.corpus_claim(p_hash text, p_session uuid, p_request uuid, p_max_items integer)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  s corpus.sessions;
  l corpus.leases;
  exemplar corpus.samples;
  d corpus.dataset_revisions;
  exemplar_is_review boolean;
  prefer_review boolean := random() < 0.2;
  selected_type text;
  selected_version integer;
  candidates uuid[];
  gold uuid[];
  batch_size integer;
  gold_size integer;
  gold_rate integer;
  settings corpus.task_definitions;
begin
  select * into s from corpus.sessions where id = p_session and token_id = t.id;
  if not found then perform corpus.fail('SESSION_NOT_FOUND'); end if;
  select * into l from corpus.leases where session_id = s.id and request_id = p_request;
  if found then
    if l.state <> 'active' or l.expires_at <= clock_timestamp() then
      perform corpus.fail('LEASE_INACTIVE');
    end if;
    perform corpus.assert_lease_policy(l.id);
    return corpus.lease_response(l, t);
  end if;
  if t.issued_items >= t.quota then return jsonb_build_object('status', 'quota_exhausted'); end if;
  if exists (select 1 from corpus.leases where contributor_id = t.contributor_id
    and state = 'active' and expires_at > clock_timestamp()) then
    perform corpus.fail('ACTIVE_LEASE');
  end if;

  select sample.dataset_revision_id, sample.task_type, sample.task_version, w.round >= 2
  into exemplar.dataset_revision_id, exemplar.task_type, exemplar.task_version, exemplar_is_review
  from corpus.work_items w join corpus.samples sample on sample.id = w.sample_id
    join corpus.dataset_revisions revision on revision.id = sample.dataset_revision_id
    left join corpus.resolutions resolution on resolution.sample_id = sample.id
  where revision.approved_at is not null and revision.allow_agent_input and not revision.paused
    and s.capabilities @> jsonb_build_array(case when w.round < 2
      then jsonb_build_object('task_type', sample.task_type, 'version', sample.task_version)
      else '{"task_type":"reading_adjudication","version":1}'::jsonb end)
    and (w.round < 2 or w.id = resolution.next_review_work_item_id)
    and w.completed_by is null
    and not exists (select 1 from corpus.work_items earlier
      where earlier.sample_id = w.sample_id and earlier.round < least(w.round, 2) and earlier.completed_by is null)
    and not exists (select 1 from corpus.leases prev where prev.id = w.lease_id
      and prev.state = 'active' and prev.expires_at > clock_timestamp())
    and not exists (select 1 from corpus.annotations a where a.sample_id = sample.id
      and a.contributor_id = t.contributor_id and a.invalidated_at is null)
  order by ((w.round >= 2) = prefer_review) desc, w.round desc, sample.priority desc, sample.id
  limit 1;
  if not found then return jsonb_build_object('status', 'no_tasks'); end if;

  selected_type := case when exemplar_is_review then 'reading_adjudication' else exemplar.task_type end;
  selected_version := case when exemplar_is_review then 1 else exemplar.task_version end;

  select * into d from corpus.dataset_revisions where id = exemplar.dataset_revision_id for share;
  if d.approved_at is null or not d.allow_agent_input or d.paused then
    return jsonb_build_object('status', 'no_tasks');
  end if;
  select * into settings from corpus.task_definitions
    where task_type = selected_type and version = selected_version;
  batch_size := least(p_max_items, t.quota - t.issued_items, settings.max_batch_size);
  select array_agg(pick.id order by pick.round desc, pick.priority desc, pick.sample_id) into candidates
  from (
    select w.id, w.round, sample.priority, sample.id as sample_id
    from corpus.work_items w join corpus.samples sample on sample.id = w.sample_id
      left join corpus.resolutions resolution on resolution.sample_id = sample.id
    where sample.dataset_revision_id = d.id and sample.task_type = exemplar.task_type
      and sample.task_version = exemplar.task_version and w.completed_by is null
      and (w.round >= 2) = exemplar_is_review
      and (w.round < 2 or w.id = resolution.next_review_work_item_id)
      and not exists (select 1 from corpus.work_items earlier
        where earlier.sample_id = w.sample_id and earlier.round < least(w.round, 2) and earlier.completed_by is null)
      and not exists (select 1 from corpus.leases prev where prev.id = w.lease_id
        and prev.state = 'active' and prev.expires_at > clock_timestamp())
      and not exists (select 1 from corpus.annotations a where a.sample_id = sample.id
        and a.contributor_id = t.contributor_id and a.invalidated_at is null)
    order by w.round desc, sample.priority desc, sample.id
    for update of w skip locked limit batch_size
  ) pick;
  if candidates is null then return jsonb_build_object('status', 'busy'); end if;

  gold := '{}'::uuid[];
  if not exemplar_is_review then
    -- An unpredictable offset spreads gold across even single-item claims.
    gold_rate := corpus.gold_percent(t.contributor_id, exemplar.task_type, exemplar.task_version);
    gold_size := least(case when batch_size = 1 then 1 else batch_size - 1 end,
      ((t.issued_items + batch_size) * gold_rate + t.gold_offset) / 100
        - (t.issued_items * gold_rate + t.gold_offset) / 100);
    select coalesce(array_agg(pick.id), '{}'::uuid[]) into gold
    from (
      select sample.id from corpus.samples sample join corpus.gold_answers a on a.sample_id = sample.id
      where sample.pool = 'gold' and sample.dataset_revision_id = d.id and sample.task_type = exemplar.task_type
        and sample.task_version = exemplar.task_version
        and not exists (select 1 from corpus.lease_items li join corpus.leases previous on previous.id = li.lease_id
          where li.sample_id = sample.id and previous.contributor_id = t.contributor_id)
      order by random() limit gold_size
    ) pick;
  end if;
  candidates := candidates[1:batch_size - cardinality(gold)];

  insert into corpus.leases (contributor_id, session_id, request_id, task_type, task_version,
      extension_minutes, max_expires_at, expires_at)
    values (t.contributor_id, s.id, p_request, selected_type, selected_version,
      settings.lease_minutes, least(t.expires_at, clock_timestamp() + make_interval(mins => settings.max_lease_minutes)),
      least(t.expires_at, clock_timestamp() + make_interval(mins => settings.lease_minutes))) returning * into l;
  update corpus.work_items set lease_id = l.id where id = any(candidates);
  insert into corpus.lease_items (lease_id, sample_id, work_item_id, ordinal)
  select l.id, item.sample_id, item.work_id, row_number() over (order by random())::int
  from (
    select w.sample_id, w.id as work_id from corpus.work_items w where w.id = any(candidates)
    union all select unnest(gold), null::uuid
  ) item;
  update corpus.agent_tokens set issued_items = issued_items + cardinality(candidates) + cardinality(gold)
    where id = t.id returning * into t;
  return corpus.lease_response(l, t);
end;
$$;

create function corpus.reading_opinion(p_result jsonb) returns jsonb
language sql immutable set search_path = pg_catalog as $$
  select coalesce(p_result->'proposal', p_result)
$$;

-- The representative is the single public reading. All agreed alternatives
-- and the reviewer who selected them receive credit in contributor views.
create function corpus.accepted_opinion(r corpus.resolutions, s corpus.samples, p_result jsonb)
returns boolean language sql immutable set search_path = pg_catalog as $$
  select case
    when p_result->>'decision' = 'accept' then true
    else r.result = opinion.key or r.accepted_results @> jsonb_build_array(opinion.key)
  end
  from (select corpus.result_key(s.task_type, s.task_version, corpus.reading_opinion(p_result)) as key) opinion
$$;

create or replace function public.corpus_stats_me(p_contributor uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select jsonb_build_object(
    'display_name', c.display_name, 'disabled', c.disabled_at is not null,
    'show_on_leaderboard', c.show_on_leaderboard,
    'submitted', (select count(*) from corpus.annotations a where a.contributor_id = c.id and a.invalidated_at is null),
    'verified', (select count(*) from corpus.annotations a join corpus.resolutions r on r.sample_id = a.sample_id
      join corpus.samples s on s.id = a.sample_id
      join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      where a.contributor_id = c.id and r.state = 'verified' and a.id = any(r.annotation_ids)
      and d.approved_at is not null
      and corpus.accepted_opinion(r, s, a.result)),
    'tokens', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'quota', t.quota,
      'issued_items', t.issued_items, 'expires_at', t.expires_at,
      'has_active_lease', corpus.token_has_active_lease(t.id, c.id)) order by t.created_at desc)
      from corpus.agent_tokens t where t.contributor_id = c.id and t.revoked_at is null and t.expires_at > now()), '[]'),
    'sessions', coalesce((select jsonb_agg(to_jsonb(session_summary) order by session_summary.created_at desc)
      from (select s.id, s.created_at, agent.harness,
        (select coalesce(sum(jsonb_array_length(sub.payload)), 0) from corpus.leases l
          join corpus.submissions sub on sub.lease_id = l.id where l.session_id = s.id) as submitted,
        exists (select 1 from corpus.leases l where l.session_id = s.id and l.state = 'active' and l.expires_at > now()) as active
        from corpus.sessions s join corpus.agent_tokens t on t.id = s.token_id
        join corpus.agents agent on agent.id = s.agent_id where t.contributor_id = c.id
        order by s.created_at desc, s.id limit 8) session_summary), '[]')
  ) from corpus.contributors c where c.id = p_contributor
$$;

create or replace function public.corpus_stats_public() returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  with data as (
    select d.id, d.slug, d.name, d.revision, d.source_url, d.license, d.attribution, d.paused, d.allow_result_export as public_results, d.allow_raw_export as public_raw,
      count(s.id) as total, count(r.sample_id) filter (where cardinality(r.annotation_ids) > 0) as checked,
      count(*) filter (where r.state = 'verified') as verified,
      count(*) filter (where r.state = 'verified' and r.result->>'verdict' = 'incorrect') as corrections
    from corpus.dataset_revisions d
    left join corpus.samples s on s.dataset_revision_id = d.id and s.pool in ('priority', 'random')
    left join corpus.resolutions r on r.sample_id = s.id
    where d.approved_at is not null and d.allow_agent_input
    group by d.id
  ), verified as (
    select a.contributor_id, count(*) as verified,
      count(*) filter (where r.result->>'verdict' = 'incorrect') as corrections
    from corpus.annotations a join corpus.samples s on s.id = a.sample_id
      join data d on d.id = s.dataset_revision_id
      join corpus.resolutions r on r.sample_id = s.id and a.id = any(r.annotation_ids)
    where r.state = 'verified' and corpus.accepted_opinion(r, s, a.result)
    group by a.contributor_id
  ), participation as (
    select a.contributor_id,
      count(*) filter (where a.work_item_id is not null and a.result->>'verdict' = 'correct') as unchanged,
      count(*) filter (where a.work_item_id is not null and corpus.reading_opinion(a.result)->>'verdict' = 'incorrect') as proposals
    from corpus.annotations a join corpus.samples s on s.id = a.sample_id
    join data d on d.id = s.dataset_revision_id
    where a.invalidated_at is null
    group by a.contributor_id
  ), leaders as (
    select coalesce(github.login, c.display_name) as display_name,
      github.login as github_login, github.provider_id as github_id, p.unchanged, p.proposals,
      coalesce(v.verified, 0) as verified, coalesce(v.corrections, 0) as corrections
    from corpus.contributors c join participation p on p.contributor_id = c.id
    left join verified v on v.contributor_id = c.id
    left join lateral (
      select i.provider_id, coalesce(nullif(i.identity_data->>'preferred_username', ''), i.identity_data->>'user_name') as login
      from auth.identities i
      where i.user_id = c.auth_user_id and i.provider = 'github'
        and i.provider_id ~ '^[0-9]{1,20}$'
        and coalesce(nullif(i.identity_data->>'preferred_username', ''), i.identity_data->>'user_name')
          ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$'
      order by i.last_sign_in_at desc nulls last, i.id desc limit 1
    ) github on true
    where c.show_on_leaderboard and c.disabled_at is null
    order by verified desc, display_name, c.id limit 25
  ), recent as (
    select a.created_at
    from corpus.annotations a join corpus.samples s on s.id = a.sample_id
    join data d on d.id = s.dataset_revision_id
    where a.invalidated_at is null and a.work_item_id is not null
      and a.created_at >= now() - interval '24 hours'
  ), active as (
    select count(distinct sess.agent_id) as count
    from corpus.leases lease join corpus.sessions sess on sess.id = lease.session_id
      join corpus.agent_tokens token on token.id = sess.token_id
    where lease.state = 'active' and lease.expires_at > now()
      and token.revoked_at is null and token.expires_at > now()
      and exists (
        select 1 from corpus.lease_items li join corpus.samples s on s.id = li.sample_id
        join data d on d.id = s.dataset_revision_id
        where li.lease_id = lease.id and not d.paused
      )
  ), buckets as (
    select generate_series(
      date_bin(interval '2 hours', now(), timestamp with time zone '2000-01-01 00:00:00+00') - interval '24 hours',
      now(), interval '2 hours'
    ) as starts_at
  ), activity as (
    select b.starts_at, count(r.created_at) as submitted
    from buckets b left join recent r
      on r.created_at >= b.starts_at and r.created_at < b.starts_at + interval '2 hours'
    group by b.starts_at
  )
  select jsonb_build_object(
    'total', coalesce(sum(data.total) filter (where not data.paused), 0), 'checked', coalesce(sum(data.checked) filter (where not data.paused), 0),
    'verified', coalesce(sum(data.verified) filter (where not data.paused), 0), 'corrections', coalesce(sum(data.corrections) filter (where not data.paused), 0),
    'datasets', coalesce(jsonb_agg((to_jsonb(data) - 'id' - 'public_results' - 'public_raw') || jsonb_build_object('releases',
      coalesce((select jsonb_agg(jsonb_build_object('version', r.version, 'created_at', r.created_at,
        'mode', r.metadata->>'mode', 'url', r.publication_url) order by r.created_at desc)
        from corpus.releases r where r.dataset_revision_id = data.id and r.published_at is not null
          and data.public_results and (r.metadata->>'mode' <> 'corpus' or data.public_raw)), '[]')
    ) order by data.slug, data.revision), '[]'),
    'active_agents', (select count from active),
    'submitted_last_24h', (select count(*) from recent),
    'activity', coalesce((select jsonb_agg(to_jsonb(a) order by a.starts_at) from activity a), '[]'),
    'leaderboard', coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(l)) order by l.verified desc, l.display_name) from leaders l), '[]')
  ) from data
$$;

create or replace function public.corpus_corrections_me(p_contributor uuid, p_offset integer default 0) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  with proposals as (
    select a.id, a.created_at as submitted_at, d.name as dataset,
      case when s.source_group_id ~ '^https://[^[:space:]]+$' then s.source_group_id
        else d.source_url end as source_url,
      s.input->>'text' as text, s.input->>'reading' as before_reading,
      corpus.reading_opinion(a.result)->>'corrected_reading' as after_reading, a.result->>'reason' as reason,
      case
        when r.state is distinct from 'verified' then 'pending'
        when a.id = any(r.annotation_ids) and corpus.accepted_opinion(r, s, a.result) then 'accepted'
        else 'not_adopted'
      end as status
    from corpus.annotations a
      join corpus.samples s on s.id = a.sample_id
      join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      left join corpus.resolutions r on r.sample_id = s.id
    where a.contributor_id = p_contributor and a.invalidated_at is null
      and a.work_item_id is not null and corpus.reading_opinion(a.result)->>'verdict' = 'incorrect'
      and s.task_type = 'reading_review' and s.task_version = 1
      and d.approved_at is not null and d.allow_agent_input
    order by a.created_at desc, a.id desc
    limit 21 offset greatest(0, least(p_offset, 10000))
  ), page as (
    select * from proposals order by submitted_at desc, id desc limit 20
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(to_jsonb(p) order by p.submitted_at desc, p.id desc) from page p), '[]'),
    'has_more', (select count(*) > 20 from proposals)
  )
$$;

create or replace function corpus.public_pending_corrections(p_dataset uuid) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(to_jsonb(proposals)
    order by proposals.source_sample_id collate "C", proposals.task_version, proposals.reading collate "C"), '[]'::jsonb)
  from (
    select distinct s.source_id as source_sample_id, s.source_group_id, s.task_version,
      corpus.reading_opinion(a.result)->>'corrected_reading' as reading, r.qc_version as quality_control_version,
      case when r.state = 'disputed' then 'under_review' else 'pending_verification' end as status
    from corpus.pending_correction_publication policy
    join corpus.samples s on s.dataset_revision_id = policy.dataset_revision_id
    join corpus.resolutions r on r.sample_id = s.id
    join corpus.annotations a on a.sample_id = s.id and a.id = any(r.annotation_ids)
    join corpus.submissions sub on sub.id = a.submission_id
    join corpus.leases l on l.id = sub.lease_id
    join corpus.sessions session on session.id = l.session_id
    join corpus.agent_tokens token on token.id = session.token_id
    where policy.dataset_revision_id = p_dataset and s.pool in ('priority', 'random')
      and s.task_type = 'reading_review' and r.state <> 'verified'
      and a.work_item_id is not null and a.invalidated_at is null
      and corpus.reading_opinion(a.result)->>'verdict' = 'incorrect' and corpus.reading_opinion(a.result)->>'corrected_reading' is not null
      and (token.terms_version = any(policy.terms_versions)
        or (a.contributor_id = policy.legacy_contributor_id and a.created_at <= policy.legacy_submitted_through))
  ) proposals
$$;

-- Turn the existing in-question backlog into claimable reviews.
do $$
declare
  sample uuid;
begin
  for sample in
    select s.id from corpus.resolutions r join corpus.samples s on s.id = r.sample_id
    where r.state = 'disputed' and s.task_type = 'reading_review' and s.task_version = 1
    order by s.id
  loop
    perform corpus.resolve(sample);
  end loop;
end;
$$;
