-- Invalidating a contribution can reopen a round while later rounds remain queued.
-- Only the earliest incomplete round for each sample may be claimed.
create or replace function public.corpus_claim(p_hash text, p_session uuid, p_request uuid, p_max_items integer)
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
    and not exists (select 1 from corpus.work_items earlier
      where earlier.sample_id = w.sample_id and earlier.round < w.round and earlier.completed_by is null)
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
      and not exists (select 1 from corpus.work_items earlier
        where earlier.sample_id = w.sample_id and earlier.round < w.round and earlier.completed_by is null)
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
