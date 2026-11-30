create or replace function corpus.assert_lease_policy(p_lease uuid) returns void language plpgsql
set search_path = pg_catalog as $$
declare
  d corpus.dataset_revisions;
begin
  for d in
    select revision.* from corpus.dataset_revisions revision
    where revision.id in (
      select s.dataset_revision_id from corpus.lease_items li join corpus.samples s on s.id = li.sample_id
      where li.lease_id = p_lease
    )
    order by revision.id for share
  loop
    if d.approved_at is null or not d.allow_agent_input or d.paused then
      perform corpus.fail('DATASET_UNAVAILABLE');
    end if;
  end loop;
end;
$$;

create or replace function public.corpus_claim(p_hash text, p_session uuid, p_request uuid, p_max_items integer)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  s corpus.sessions;
  l corpus.leases;
  allowed_datasets uuid[];
  source_type text;
  source_version integer;
  is_review boolean;
  prefer_review boolean := random() < 0.2;
  selected_type text;
  selected_version integer;
  candidates uuid[];
  gold uuid[];
  batch_size integer;
  gold_size integer;
  gold_rate integer;
  settings corpus.task_definitions;
  claim_time timestamptz;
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

  -- Hold enabled dataset policies through assignment and use one lock order
  -- for both claims and checks of existing leases.
  select array_agg(enabled.id) into allowed_datasets
  from (
    select d.id from corpus.dataset_revisions d
    where d.approved_at is not null and d.allow_agent_input and not d.paused
    order by d.id for share
  ) enabled;
  if allowed_datasets is null then return jsonb_build_object('status', 'no_tasks'); end if;

  claim_time := clock_timestamp();
  -- A lease still contains one task type and version.
  foreach is_review in array array[prefer_review, not prefer_review] loop
    if is_review and not (
      s.capabilities @> '[{"task_type":"reading_adjudication","version":1}]'::jsonb
    ) then continue; end if;

    select sample.task_type, sample.task_version into source_type, source_version
    from corpus.work_items w join corpus.samples sample on sample.id = w.sample_id
    where sample.dataset_revision_id = any(allowed_datasets)
      and w.completed_by is null and (w.round >= 2) = is_review
      and (is_review or s.capabilities @> jsonb_build_array(
        jsonb_build_object('task_type', sample.task_type, 'version', sample.task_version)))
      and (not is_review or exists (select 1 from corpus.resolutions r
        where r.sample_id = sample.id and r.next_review_work_item_id = w.id))
      and not exists (select 1 from corpus.work_items earlier
        where earlier.sample_id = w.sample_id and earlier.round < least(w.round, 2) and earlier.completed_by is null)
      and not exists (select 1 from corpus.leases prev where prev.id = w.lease_id
        and prev.state = 'active' and prev.expires_at > claim_time)
      and not exists (select 1 from corpus.annotations a where a.sample_id = sample.id
        and a.contributor_id = t.contributor_id and a.invalidated_at is null)
    limit 1;
    exit when found;
  end loop;
  if source_type is null then return jsonb_build_object('status', 'no_tasks'); end if;

  selected_type := case when is_review then 'reading_adjudication' else source_type end;
  selected_version := case when is_review then 1 else source_version end;

  select * into settings from corpus.task_definitions
    where task_type = selected_type and version = selected_version;
  batch_size := least(p_max_items, t.quota - t.issued_items, settings.max_batch_size);
  select array_agg(pick.id order by pick.draw) into candidates
  from (
    select w.id, random() as draw
    from corpus.work_items w join corpus.samples sample on sample.id = w.sample_id
    where sample.dataset_revision_id = any(allowed_datasets)
      and sample.task_type = source_type and sample.task_version = source_version
      and w.completed_by is null and (w.round >= 2) = is_review
      and (not is_review or exists (select 1 from corpus.resolutions r
        where r.sample_id = sample.id and r.next_review_work_item_id = w.id))
      and not exists (select 1 from corpus.work_items earlier
        where earlier.sample_id = w.sample_id and earlier.round < least(w.round, 2) and earlier.completed_by is null)
      and not exists (select 1 from corpus.leases prev where prev.id = w.lease_id
        and prev.state = 'active' and prev.expires_at > claim_time)
      and not exists (select 1 from corpus.annotations a where a.sample_id = sample.id
        and a.contributor_id = t.contributor_id and a.invalidated_at is null)
    order by draw
    for update of w skip locked limit batch_size
  ) pick;
  if candidates is null then return jsonb_build_object('status', 'busy'); end if;

  gold := '{}'::uuid[];
  if not is_review then
    -- An unpredictable offset spreads gold across even single-item claims.
    gold_rate := corpus.gold_percent(t.contributor_id, source_type, source_version);
    gold_size := least(case when batch_size = 1 then 1 else batch_size - 1 end,
      ((t.issued_items + batch_size) * gold_rate + t.gold_offset) / 100
        - (t.issued_items * gold_rate + t.gold_offset) / 100);
    select coalesce(array_agg(pick.id), '{}'::uuid[]) into gold
    from (
      select sample.id from corpus.samples sample join corpus.gold_answers a on a.sample_id = sample.id
      where sample.pool = 'gold' and sample.task_type = source_type and sample.task_version = source_version
        and sample.dataset_revision_id in (
          select input.dataset_revision_id from corpus.work_items w
          join corpus.samples input on input.id = w.sample_id where w.id = any(candidates)
        )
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
