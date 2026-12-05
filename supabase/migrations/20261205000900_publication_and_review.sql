create trigger pending_publication_epoch
after insert or update or delete or truncate on corpus.pending_correction_publication
for each statement execute function corpus.bump_evidence_epoch();

-- Only an explicit review of these two matching annotations overrides them.
alter table corpus.operator_reviews add column agreement_basis uuid[];

create or replace function public.corpus_operator_review(p_sample uuid, p_task_type text, p_task_version integer,
  p_result jsonb, p_reviewer text, p_adjudicate boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  s corpus.samples;
  review_id uuid;
  basis uuid[];
begin
  select * into s from corpus.samples where id = p_sample;
  if not found then perform corpus.fail('SAMPLE_NOT_FOUND'); end if;
  if s.pool not in ('priority', 'random') or s.task_type <> p_task_type or s.task_version <> p_task_version then
    perform corpus.fail('TASK_VERSION_MISMATCH');
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_sample::text, 1));
  if p_adjudicate then
    select array_agg(a.id order by w.round) into basis
    from corpus.annotations a join corpus.work_items w on w.id=a.work_item_id
    where a.sample_id=s.id and w.round in (0,1) and a.invalidated_at is null
    having count(distinct w.round)=2 and count(distinct a.contributor_id)=2
       and count(distinct corpus.result_key(s.task_type,s.task_version,a.result))=1;
  end if;
  insert into corpus.operator_reviews (sample_id, reviewer, result, adjudicate, agreement_basis)
    values (s.id, p_reviewer, p_result, p_adjudicate, basis) returning id into review_id;
  insert into corpus.audit_events (event, details)
    values ('sample.reviewed', jsonb_build_object('sample_id', s.id, 'review_id', review_id));
  perform corpus.resolve(s.id);
  update corpus.evidence_epoch set version=version+1 where singleton;
  return (select to_jsonb(r) from corpus.resolutions r where r.sample_id = s.id);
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
    select * into reviewer from corpus.operator_reviews where sample_id = p_sample
      order by created_at desc, id desc limit 1;
    if reviewer.adjudicate and (reviewer.agreement_basis = evidence
        or (reviewer.agreement_basis is null and a_key <> b_key)) then
      next_state := 'verified';
      next_result := corpus.result_key(s.task_type, s.task_version, reviewer.result);
      used_review := reviewer.id;
    elsif a_key = b_key then
      next_state := 'verified';
      next_result := a_key;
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
