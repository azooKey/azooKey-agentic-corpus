-- These functions are private. The worker and the operator CLI reach the database
-- exclusively through the explicitly granted public RPCs.
create function corpus.fail(code text) returns void language plpgsql
set search_path = pg_catalog as $$
begin
  raise exception using errcode = 'P0001', message = code;
end;
$$;

create function corpus.assert_contributor(p_id uuid) returns void language plpgsql
set search_path = pg_catalog as $$
begin
  perform 1 from corpus.contributors where id = p_id and disabled_at is null for update;
  if not found then perform corpus.fail('CONTRIBUTOR_DISABLED'); end if;
end;
$$;

create function corpus.assert_token(p_hash text) returns corpus.agent_tokens language plpgsql
set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens;
begin
  select * into t from corpus.agent_tokens where secret_hash = p_hash;
  if not found then perform corpus.fail('INVALID_TOKEN'); end if;
  perform corpus.assert_contributor(t.contributor_id);
  select * into t from corpus.agent_tokens where id = t.id for update;
  if t.revoked_at is not null or t.expires_at <= clock_timestamp() then
    perform corpus.fail('INVALID_TOKEN');
  end if;
  return t;
end;
$$;

create function corpus.result_key(p_type text, p_version integer, result jsonb)
returns jsonb language plpgsql immutable set search_path = pg_catalog as $$
begin
  if p_type = 'reading_review' and p_version = 1 then
    return jsonb_strip_nulls(jsonb_build_object(
      'verdict', result->>'verdict',
      'corrected_reading', case when result->>'verdict' = 'incorrect' then result->>'corrected_reading' end
    ));
  end if;
  perform corpus.fail('UNSUPPORTED_TASK');
  return null;
end;
$$;

create function corpus.resolve(p_sample uuid) returns void language plpgsql
set search_path = pg_catalog as $$
declare
  s corpus.samples;
  a corpus.annotations;
  b corpus.annotations;
  reviewer corpus.operator_reviews;
  a_key jsonb;
  b_key jsonb;
  review_key jsonb;
  next_result jsonb;
  next_state text := 'pending';
  evidence uuid[] := '{}';
  used_review uuid;
begin
  select * into s from corpus.samples where id = p_sample;
  if s.pool not in ('priority', 'random') then return; end if;
  if s.task_type <> 'reading_review' or s.task_version <> 1 then
    perform corpus.fail('UNSUPPORTED_TASK');
  end if;
  -- Serialize recomputation even when two independent opinions arrive together.
  perform pg_advisory_xact_lock(hashtextextended(p_sample::text, 1));
  select ann.* into a
  from corpus.annotations ann join corpus.work_items w on w.id = ann.work_item_id
  where ann.sample_id = p_sample and ann.invalidated_at is null and w.round = 0;
  select ann.* into b
  from corpus.annotations ann join corpus.work_items w on w.id = ann.work_item_id
  where ann.sample_id = p_sample and ann.invalidated_at is null and w.round = 1;
  select * into reviewer from corpus.operator_reviews where sample_id = p_sample
  order by created_at desc, id desc limit 1;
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
  if a.id is not null and b.id is not null then
    next_state := 'disputed';
    next_result := null;
    if reviewer.id is not null then
      review_key := corpus.result_key(s.task_type, s.task_version, reviewer.result);
    end if;
    if a_key = b_key and a_key->>'verdict' in ('correct', 'ambiguous') then
      next_state := 'verified';
      next_result := a_key;
    elsif a_key = b_key and a_key = review_key then
      next_state := 'verified';
      next_result := a_key;
      used_review := reviewer.id;
    elsif reviewer.adjudicate and a_key <> b_key then
      next_state := 'verified';
      next_result := review_key;
      used_review := reviewer.id;
    end if;
  end if;
  insert into corpus.resolutions as r
    (sample_id, state, result, annotation_ids, operator_review_id, qc_version)
    values (p_sample, next_state, next_result, evidence, used_review, 'reading_review_qc/1')
  on conflict (sample_id) do update set state = excluded.state, result = excluded.result,
    annotation_ids = excluded.annotation_ids, operator_review_id = excluded.operator_review_id,
    qc_version = excluded.qc_version, updated_at = now()
  where (r.state, r.result, r.annotation_ids, r.operator_review_id, r.qc_version)
    is distinct from (excluded.state, excluded.result, excluded.annotation_ids, excluded.operator_review_id, excluded.qc_version);
end;
$$;

create function corpus.gold_percent(p_contributor uuid, p_type text, p_version integer) returns integer
language sql stable set search_path = pg_catalog as $$
  select case
    when count(a.id) >= 100 and avg(a.gold_correct::int) >= 0.95 then d.trusted_gold_percent
    when count(a.id) >= 20 and avg(a.gold_correct::int) >= 0.90 then d.regular_gold_percent
    else d.new_gold_percent
  end
  from corpus.task_definitions d
  left join corpus.samples s on s.task_type = d.task_type and s.task_version = d.version
  left join corpus.annotations a on a.sample_id = s.id and a.contributor_id = p_contributor
    and a.invalidated_at is null and a.gold_correct is not null
  where d.task_type = p_type and d.version = p_version
  group by d.task_type, d.version
$$;

-- Supabase grants EXECUTE in public by default. Every RPC is server-only.
create function corpus.restrict_rpcs() returns void language plpgsql
set search_path = pg_catalog as $$
declare
  target regprocedure;
begin
  for target in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and left(p.proname, 7) = 'corpus_'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', target);
    execute format('grant execute on function %s to service_role', target);
  end loop;
end;
$$;
