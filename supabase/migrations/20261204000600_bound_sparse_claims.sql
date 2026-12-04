create or replace function public.corpus_claim(p_hash text, p_session uuid, p_request uuid, p_max_items integer)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  s corpus.sessions;
  l corpus.leases;
  allowed_datasets uuid[];
  chosen_type text;
  chosen_version integer;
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
  batch_limit integer;
  high_slot bigint;
  attempt integer;
  probe_limit constant integer := 128;
  pivot uuid;
  open_window uuid[];
  incomplete_search boolean := false;
  saw_eligible boolean := false;
  drawn uuid[];
  shortlist uuid[];
  family record;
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
  -- A lease contains a single task family. Select that family from the draw
  -- itself so common claims never scan the queue to discover a type first.
  batch_limit := least(p_max_items, t.quota - t.issued_items, 50);
  candidates := '{}'::uuid[];
  foreach is_review in array array[prefer_review, not prefer_review] loop
    if is_review and not (
      s.capabilities @> '[{"task_type":"reading_adjudication","version":1}]'::jsonb
    ) then continue; end if;
    if not is_review and s.capabilities <@ '[{"task_type":"reading_adjudication","version":1}]'::jsonb
      then continue; end if;
    select max(slots.slot) into high_slot from corpus.claim_draw_slots slots where slots.review = is_review;
    if high_slot is null then continue; end if;

    chosen_type := null;
    chosen_version := null;
    batch_size := batch_limit;
    -- First draw uniformly across datasets. A small slot range fits entirely
    -- inside the budget, so it can also prove that this family is exhausted.
    for attempt in 1..2 loop
      if high_slot <= probe_limit then
        select array_agg(slots.work_id order by random()) into drawn
        from corpus.claim_draw_slots slots
        where slots.review = is_review and slots.slot between 1 and high_slot;
      elsif attempt = 1 then
        drawn := corpus.draw_claim_ids(is_review, high_slot, least(batch_limit * 4, probe_limit));
      else
        -- Completed slots can dominate the historical draw. Use the existing
        -- partial index of unfinished work for a bounded, wrapping second draw.
        -- Limit *before* applying participant, dataset or task eligibility.
        if open_window is null then
          pivot := gen_random_uuid();
          with tail as materialized (
            select w.id from corpus.work_items w
            where w.completed_by is null and w.sample_id >= pivot
            order by w.sample_id limit probe_limit + 1
          ), head as (
            select w.id from corpus.work_items w
            where w.completed_by is null and w.sample_id < pivot
            order by w.sample_id limit (select probe_limit + 1 - count(*) from tail)
          )
          select array(select id from tail union all select id from head) into open_window;
        end if;
        incomplete_search := incomplete_search or cardinality(open_window) > probe_limit;
        select array_agg(id order by random()) into drawn from unnest(open_window[1:probe_limit]) id;
      end if;

      select e.source_type, e.source_version, array_agg(e.work_id order by d.ord) as ids into family
      from unnest(drawn) with ordinality d(id, ord)
      cross join lateral (
        select eligible.* from corpus.eligible_claim_items(
          allowed_datasets, is_review, s.capabilities, t.contributor_id, claim_time
        ) eligible where eligible.work_id = d.id offset 0
      ) e
      group by e.source_type, e.source_version
      order by min(d.ord) limit 1;
      if not found then
        exit when high_slot <= probe_limit;
        continue;
      end if;
      chosen_type := family.source_type;
      chosen_version := family.source_version;
      shortlist := family.ids;
      saw_eligible := true;
      selected_type := case when is_review then 'reading_adjudication' else chosen_type end;
      selected_version := case when is_review then 1 else chosen_version end;
      select * into strict settings from corpus.task_definitions
        where task_type = selected_type and version = selected_version;
      batch_size := least(batch_limit, settings.max_batch_size);

      -- Recheck eligibility at the new statement snapshot. If a concurrent
      -- transaction replaced the lease, skip its row even after following an update.
      with available as materialized (
        select e.work_id, e.lease_id, d.ord from unnest(shortlist) with ordinality d(id, ord)
        cross join lateral (
          select eligible.* from corpus.eligible_claim_items(
            allowed_datasets, is_review, s.capabilities, t.contributor_id, claim_time
          ) eligible where eligible.work_id = d.id offset 0
        ) e
      )
      select candidates || coalesce(array_agg(p.id order by p.ord), '{}'::uuid[]) into candidates from (
        select w.id, a.ord from available a join corpus.work_items w on w.id = a.work_id
        where w.completed_by is null and w.lease_id is not distinct from a.lease_id
        order by a.ord limit batch_size - cardinality(candidates) for update of w skip locked
      ) p;
      exit when cardinality(candidates) > 0 or high_slot <= probe_limit;
    end loop;
    exit when cardinality(candidates) > 0;
  end loop;
  if cardinality(candidates) = 0 then
    return jsonb_build_object('status', case when saw_eligible or incomplete_search then 'busy' else 'no_tasks' end);
  end if;

  gold := '{}'::uuid[];
  if not is_review then
    -- An unpredictable offset spreads gold across even single-item claims.
    gold_rate := corpus.gold_percent(t.contributor_id, chosen_type, chosen_version);
    gold_size := least(case when batch_size = 1 then 1 else batch_size - 1 end,
      ((t.issued_items + batch_size) * gold_rate + t.gold_offset) / 100
        - (t.issued_items * gold_rate + t.gold_offset) / 100);
    select coalesce(array_agg(pick.id), '{}'::uuid[]) into gold
    from (
      select sample.id from corpus.samples sample join corpus.gold_answers a on a.sample_id = sample.id
      where sample.pool = 'gold' and sample.task_type = chosen_type and sample.task_version = chosen_version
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
