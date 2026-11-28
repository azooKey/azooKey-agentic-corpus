create function public.corpus_create_session(p_hash text, p_request uuid, p_harness text, p_model text,
  p_model_version text, p_capabilities jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  s corpus.sessions;
  a corpus.agents;
begin
  insert into corpus.agents as agent (contributor_id, harness, model, model_version)
    values (t.contributor_id, p_harness, p_model, p_model_version)
  on conflict (contributor_id, harness, model, model_version) do update set harness = excluded.harness
  returning * into a;
  insert into corpus.sessions (token_id, agent_id, request_id, capabilities)
    values (t.id, a.id, p_request, p_capabilities)
  on conflict (token_id, request_id) do nothing;
  select * into s from corpus.sessions where token_id = t.id and request_id = p_request;
  if s.agent_id <> a.id or s.capabilities <> p_capabilities then
    perform corpus.fail('REQUEST_CONFLICT');
  end if;
  return jsonb_build_object('session_id', s.id, 'agent_id', a.id,
    'remaining_quota', t.quota - t.issued_items, 'token_expires_at', t.expires_at);
end;
$$;

create function corpus.lease_response(l corpus.leases, t corpus.agent_tokens) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('lease_id', l.id, 'task_type', l.task_type, 'task_version', l.task_version,
    'expires_at', l.expires_at, 'remaining_quota', t.quota - t.issued_items,
    'items', (select jsonb_agg(jsonb_build_object('sample_id', s.id, 'input', s.input) order by li.ordinal)
      from corpus.lease_items li join corpus.samples s on s.id = li.sample_id where li.lease_id = l.id))
$$;

create function corpus.assert_lease_policy(p_lease uuid) returns void language plpgsql
set search_path = pg_catalog as $$
declare
  d corpus.dataset_revisions;
begin
  select d0.* into d from corpus.dataset_revisions d0 where d0.id = (
    select s.dataset_revision_id from corpus.lease_items li join corpus.samples s on s.id = li.sample_id
    where li.lease_id = p_lease limit 1
  ) for share;
  if d.approved_at is null or not d.allow_agent_input or d.paused then
    perform corpus.fail('DATASET_UNAVAILABLE');
  end if;
end;
$$;

create function public.corpus_claim(p_hash text, p_session uuid, p_request uuid, p_max_items integer)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  s corpus.sessions;
  l corpus.leases;
  exemplar corpus.samples;
  d corpus.dataset_revisions;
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

  select sample.* into exemplar
  from corpus.work_items w join corpus.samples sample on sample.id = w.sample_id
    join corpus.dataset_revisions revision on revision.id = sample.dataset_revision_id
  where revision.approved_at is not null and revision.allow_agent_input and not revision.paused
    and s.capabilities @> jsonb_build_array(jsonb_build_object('task_type', sample.task_type, 'version', sample.task_version))
    and w.completed_by is null
    and not exists (select 1 from corpus.leases prev where prev.id = w.lease_id
      and prev.state = 'active' and prev.expires_at > clock_timestamp())
    and not exists (select 1 from corpus.annotations a where a.sample_id = sample.id
      and a.contributor_id = t.contributor_id and a.invalidated_at is null)
  order by w.round desc, sample.priority desc, sample.id
  limit 1;
  if not found then return jsonb_build_object('status', 'no_tasks'); end if;

  select * into d from corpus.dataset_revisions where id = exemplar.dataset_revision_id for share;
  if d.approved_at is null or not d.allow_agent_input or d.paused then
    return jsonb_build_object('status', 'no_tasks');
  end if;
  select * into settings from corpus.task_definitions
    where task_type = exemplar.task_type and version = exemplar.task_version;
  batch_size := least(p_max_items, t.quota - t.issued_items, settings.max_batch_size);
  select array_agg(pick.id order by pick.round desc, pick.priority desc, pick.sample_id) into candidates
  from (
    select w.id, w.round, sample.priority, sample.id as sample_id
    from corpus.work_items w join corpus.samples sample on sample.id = w.sample_id
    where sample.dataset_revision_id = d.id and sample.task_type = exemplar.task_type
      and sample.task_version = exemplar.task_version and w.completed_by is null
      and not exists (select 1 from corpus.leases prev where prev.id = w.lease_id
        and prev.state = 'active' and prev.expires_at > clock_timestamp())
      and not exists (select 1 from corpus.annotations a where a.sample_id = sample.id
        and a.contributor_id = t.contributor_id and a.invalidated_at is null)
    order by w.round desc, sample.priority desc, sample.id
    for update of w skip locked limit batch_size
  ) pick;
  if candidates is null then return jsonb_build_object('status', 'busy'); end if;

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
  candidates := candidates[1:batch_size - cardinality(gold)];

  insert into corpus.leases (contributor_id, session_id, request_id, task_type, task_version,
      extension_minutes, max_expires_at, expires_at)
    values (t.contributor_id, s.id, p_request, exemplar.task_type, exemplar.task_version,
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

create function corpus.assert_lease(p_token uuid, p_lease uuid) returns corpus.leases language plpgsql
set search_path = pg_catalog as $$
declare
  l corpus.leases;
begin
  select leased.* into l from corpus.leases leased
    join corpus.sessions s on s.id = leased.session_id
    where leased.id = p_lease and s.token_id = p_token for update of leased;
  if not found then perform corpus.fail('LEASE_NOT_FOUND'); end if;
  return l;
end;
$$;

create function public.corpus_heartbeat(p_hash text, p_lease uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  l corpus.leases := corpus.assert_lease(t.id, p_lease);
begin
  if l.state <> 'active' or l.expires_at <= clock_timestamp() then
    perform corpus.fail('LEASE_INACTIVE');
  end if;
  perform corpus.assert_lease_policy(l.id);
  update corpus.leases set expires_at = greatest(l.expires_at, least(l.max_expires_at,
    clock_timestamp() + make_interval(mins => l.extension_minutes))) where id = l.id returning * into l;
  return jsonb_build_object('lease_id', l.id, 'expires_at', l.expires_at);
end;
$$;

create function public.corpus_release(p_hash text, p_lease uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  l corpus.leases := corpus.assert_lease(t.id, p_lease);
begin
  if l.state = 'submitted' then perform corpus.fail('LEASE_INACTIVE'); end if;
  update corpus.leases set state = 'released' where id = l.id;
  return jsonb_build_object('status', 'released');
end;
$$;

create function corpus.process_annotation(p_sample corpus.samples, p_item uuid, p_result jsonb)
returns void language plpgsql set search_path = pg_catalog as $$
begin
  if p_sample.task_type = 'reading_review' and p_sample.task_version = 1 then
    if (select round = 0 from corpus.work_items where id = p_item)
      and (p_result->>'verdict' <> 'correct' or p_sample.pool = 'random'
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

create function public.corpus_submit(p_hash text, p_lease uuid, p_submission uuid, p_results jsonb,
  p_task_type text, p_task_version integer) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  l corpus.leases := corpus.assert_lease(t.id, p_lease);
  sent corpus.submissions;
  li corpus.lease_items;
  sample corpus.samples;
  item jsonb;
  is_gold_correct boolean;
  response jsonb;
begin
  if l.task_type <> p_task_type or l.task_version <> p_task_version then
    perform corpus.fail('TASK_VERSION_MISMATCH');
  end if;
  select * into sent from corpus.submissions where id = p_submission;
  if found then
    if sent.lease_id <> l.id or sent.payload <> p_results then perform corpus.fail('REQUEST_CONFLICT'); end if;
    return sent.response;
  end if;
  if l.state <> 'active' or l.expires_at <= clock_timestamp() then perform corpus.fail('LEASE_INACTIVE'); end if;
  perform corpus.assert_lease_policy(l.id);
  if jsonb_array_length(p_results) not between 1 and 50 or exists (
    select 1 from jsonb_array_elements(p_results) j group by j->>'sample_id' having count(*) > 1
  ) then perform corpus.fail('INVALID_RESULTS'); end if;

  response := jsonb_build_object('accepted', jsonb_array_length(p_results), 'rejected', 0,
    'remaining_quota', t.quota - t.issued_items, 'status', 'pending_verification');
  insert into corpus.submissions (id, lease_id, payload, response)
    values (p_submission, l.id, p_results, response) on conflict (id) do nothing;
  if not found then perform corpus.fail('REQUEST_CONFLICT'); end if;
  for item in select value from jsonb_array_elements(p_results) order by value->>'sample_id' loop
    select * into li from corpus.lease_items
      where lease_id = l.id and sample_id = (item->>'sample_id')::uuid;
    if not found then perform corpus.fail('SAMPLE_NOT_IN_LEASE'); end if;
    select * into sample from corpus.samples where id = li.sample_id;
    is_gold_correct := null;
    if li.work_item_id is null then
      select exists (
        select 1 from corpus.gold_answers g, jsonb_array_elements(g.accepted_results) answer
        where g.sample_id = sample.id
          and corpus.result_key(l.task_type, l.task_version, answer)
            = corpus.result_key(l.task_type, l.task_version, item->'result')
      ) into is_gold_correct;
    else
      update corpus.work_items set completed_by = t.contributor_id
        where id = li.work_item_id and lease_id = l.id and completed_by is null;
      if not found then perform corpus.fail('LEASE_INACTIVE'); end if;
    end if;
    insert into corpus.annotations (submission_id, sample_id, work_item_id, contributor_id, result, gold_correct)
      values (p_submission, sample.id, li.work_item_id, t.contributor_id, item->'result', is_gold_correct);
    if li.work_item_id is not null then
      perform corpus.process_annotation(sample, li.work_item_id, item->'result');
    end if;
  end loop;
  update corpus.leases set state = 'submitted' where id = l.id;
  return response;
end;
$$;

select corpus.restrict_rpcs();
