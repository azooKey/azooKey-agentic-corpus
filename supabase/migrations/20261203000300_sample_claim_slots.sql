-- New work already receives a slot in its insertion transaction. This also
-- completes installations where the historical rows were prefilled in batches.
insert into corpus.claim_draw_slots (work_id, review, slot)
select w.id, w.round >= 2, corpus.next_draw_number(w.round >= 2)
from corpus.work_items w where not exists (
  select 1 from corpus.claim_draw_slots slots where slots.work_id = w.id
)
on conflict (work_id) do nothing;
analyze corpus.claim_draw_slots;

-- Keep this SQL function inlinable so an indexed lookup can pass the work ID
-- down into the joins. Both the lottery and the exact fallback use these rules.
create function corpus.eligible_claim_items(
  datasets uuid[], review boolean, capabilities jsonb, owner_id uuid, at_time timestamptz
) returns table (work_id uuid, lease_id uuid, source_type text, source_version integer)
language sql stable as $$
  select w.id, w.lease_id, s.task_type, s.task_version
  from corpus.claim_draw_slots slots
  join corpus.work_items w on w.id = slots.work_id
  join corpus.samples s on s.id = w.sample_id
  where slots.review = $2 and w.completed_by is null and s.dataset_revision_id = any($1)
    and ($2 or $3 @> jsonb_build_array(jsonb_build_object('task_type', s.task_type, 'version', s.task_version)))
    and (not $2 or exists (select 1 from corpus.resolutions r
      where r.sample_id = s.id and r.next_review_work_item_id = w.id))
    and not exists (select 1 from corpus.work_items earlier where earlier.sample_id = w.sample_id
      and earlier.round < least(w.round, 2) and earlier.completed_by is null)
    and not exists (select 1 from corpus.leases l where l.id = w.lease_id
      and l.state = 'active' and l.expires_at > $5)
    and not exists (select 1 from corpus.annotations a where a.sample_id = s.id
      and a.contributor_id = $4 and a.invalidated_at is null)
$$;

-- Deduplicate repeated draws by their first position. Each occupied slot has
-- the same chance, including across dataset boundaries and gaps in the sequence.
create function corpus.draw_claim_ids(review boolean, high_slot bigint, draws integer)
returns uuid[] language sql volatile as $$
  with numbers as materialized (
    select floor(random() * $2)::bigint + 1 as slot, ord from generate_series(1, $3) ord
  ), first_draw as (
    select slot, min(ord) as ord from numbers group by slot
  )
  select array_agg(s.work_id order by d.ord) from first_draw d
  cross join lateral (select slots.work_id from corpus.claim_draw_slots slots
    where slots.review = $1 and slots.slot = d.slot limit 1) s
$$;

-- The quality-control percentage is needed on every ordinary claim. Compute
-- it from this contributor's graded answers instead of joining every sample.
create index if not exists annotations_graded_by_contributor
  on corpus.annotations (contributor_id, sample_id) include (gold_correct)
  where invalidated_at is null and gold_correct is not null;
create or replace function corpus.gold_percent(p_contributor uuid, p_type text, p_version integer)
returns integer language sql stable set search_path = pg_catalog as $$
  select case
    when quality.n >= 100 and quality.accuracy >= 0.95 then d.trusted_gold_percent
    when quality.n >= 20 and quality.accuracy >= 0.90 then d.regular_gold_percent
    else d.new_gold_percent end
  from corpus.task_definitions d cross join (
    select count(*) as n, avg(a.gold_correct::int) as accuracy
    from corpus.annotations a join corpus.samples s on s.id = a.sample_id
    where a.contributor_id = p_contributor and a.invalidated_at is null and a.gold_correct is not null
      and s.task_type = p_type and s.task_version = p_version
  ) quality where d.task_type = p_type and d.version = p_version
$$;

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
  exact_search boolean;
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
    select max(slots.slot) into high_slot from corpus.claim_draw_slots slots where slots.review = is_review;
    if high_slot is null then continue; end if;

    chosen_type := null;
    chosen_version := null;
    batch_size := batch_limit;
    for attempt in 1..3 loop
      -- Two bounded draws, followed by an exact search if this contributor
      -- has exhausted most of the queue. Small queues fit in one exact search.
      exact_search := attempt = 3 or high_slot <= batch_limit * 4;
      if exact_search then
        if chosen_type is null then
          select e.source_type, e.source_version into chosen_type, chosen_version
          from corpus.eligible_claim_items(allowed_datasets, is_review, s.capabilities, t.contributor_id, claim_time) e
          limit 1;
        end if;
        if chosen_type is null then exit; end if;
        select array_agg(p.work_id order by p.draw) into shortlist from (
          select e.work_id, random() as draw
          from corpus.eligible_claim_items(allowed_datasets, is_review, s.capabilities, t.contributor_id, claim_time) e
          where e.source_type = chosen_type and e.source_version = chosen_version
            and e.work_id <> all(candidates)
          order by draw limit (batch_size - cardinality(candidates)) * 4
        ) p;
      else
        drawn := corpus.draw_claim_ids(is_review, high_slot, (batch_size - cardinality(candidates)) * 4 * attempt);
        select e.source_type, e.source_version, array_agg(e.work_id order by d.ord) as ids into family
        from unnest(drawn) with ordinality d(id, ord)
        cross join lateral (
          select eligible.* from corpus.eligible_claim_items(
            allowed_datasets, is_review, s.capabilities, t.contributor_id, claim_time
          ) eligible where eligible.work_id = d.id offset 0
        ) e
        where e.work_id <> all(candidates) and (chosen_type is null or
          (e.source_type = chosen_type and e.source_version = chosen_version))
        group by e.source_type, e.source_version
        order by min(d.ord) limit 1;
        if not found then continue; end if;
        chosen_type := family.source_type;
        chosen_version := family.source_version;
        shortlist := family.ids;
      end if;
      if shortlist is null then exit; end if;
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
      exit when cardinality(candidates) = batch_size or exact_search;
    end loop;
    exit when cardinality(candidates) > 0;
  end loop;
  if cardinality(candidates) = 0 then
    return jsonb_build_object('status', case when saw_eligible then 'busy' else 'no_tasks' end);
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
