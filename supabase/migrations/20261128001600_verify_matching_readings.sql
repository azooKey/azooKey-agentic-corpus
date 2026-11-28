create or replace function corpus.resolve(p_sample uuid) returns void language plpgsql
set search_path = pg_catalog as $$
declare
  s corpus.samples;
  a corpus.annotations;
  b corpus.annotations;
  reviewer corpus.operator_reviews;
  a_key jsonb;
  b_key jsonb;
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
      end if;
    end if;
  end if;
  insert into corpus.resolutions as r
    (sample_id, state, result, annotation_ids, operator_review_id, qc_version)
    values (p_sample, next_state, next_result, evidence, used_review, 'reading_review_qc/2')
  on conflict (sample_id) do update set state = excluded.state, result = excluded.result,
    annotation_ids = excluded.annotation_ids, operator_review_id = excluded.operator_review_id,
    qc_version = excluded.qc_version, updated_at = now()
  where (r.state, r.result, r.annotation_ids, r.operator_review_id, r.qc_version)
    is distinct from (excluded.state, excluded.result, excluded.annotation_ids, excluded.operator_review_id, excluded.qc_version);
end;
$$;

-- Recompute old matches that were waiting for operator review. Keep the normal
-- per-sample lock and lock order used during submission and invalidation.
do $$
declare
  sample uuid;
begin
  for sample in
    select s.id from corpus.resolutions r
    join corpus.samples s on s.id = r.sample_id
    join corpus.annotations a on a.id = r.annotation_ids[1]
    join corpus.annotations b on b.id = r.annotation_ids[2]
    where r.state = 'disputed' and s.task_type = 'reading_review' and s.task_version = 1
      and a.invalidated_at is null and b.invalidated_at is null and a.contributor_id <> b.contributor_id
      and corpus.result_key(s.task_type, s.task_version, a.result) = corpus.result_key(s.task_type, s.task_version, b.result)
    order by s.id
  loop
    perform corpus.resolve(sample);
  end loop;
end;
$$;
