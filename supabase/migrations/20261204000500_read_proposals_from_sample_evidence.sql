-- Only look up proposals among the evidence of this sample. Completed samples
-- and a lone unchanged judgment have no pending corrections to look up.
create or replace function public.corpus_public_readings(p_slug text, p_revision text, p_part integer) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  with dataset as materialized (
    select d.*, (lpad(to_hex(p_part * 4), 2, '0') || repeat('0', 30))::uuid as lo,
      (lpad(to_hex(p_part * 4 + 3), 2, '0') || repeat('f', 30))::uuid as hi
    from corpus.dataset_revisions d
    where d.slug = p_slug and d.revision = p_revision and p_part between 0 and 63
      and d.approved_at is not null and d.allow_raw_export and d.allow_result_export
  ), rows as (
    select s.source_id as source_sample_id, s.source_group_id, s.task_version,
      s.input->>'text' as text, s.input->>'reading' as initial_reading,
      case when r.result->>'verdict' = 'correct' then s.input->>'reading'
           when r.state = 'verified' and r.result->>'verdict' = 'incorrect' then r.result->>'corrected_reading'
           when r.state = 'pending' and cardinality(p.readings) = 1 then p.readings[1] end as reading,
      coalesce(r.result->>'verdict', case when r.state = 'pending' and cardinality(p.readings) = 1 then 'incorrect' end) as verdict,
      coalesce(p.readings, '{}'::text[]) as proposed_readings, r.qc_version as quality_control_version,
      case when r.state = 'verified' then 'verified' else 'checked' end as status
    from dataset d join corpus.samples s on s.dataset_revision_id = d.id and s.id between d.lo and d.hi
    cross join lateral (select state, result, qc_version, annotation_ids from corpus.resolutions
      where sample_id = s.id and cardinality(annotation_ids) > 0 limit 1) r
    left join lateral (
      select array_agg(distinct candidate.reading order by candidate.reading) as readings
      from unnest(r.annotation_ids) evidence(id)
      cross join lateral (
        select corpus.reading_opinion(a.result)->>'corrected_reading' as reading,
          a.submission_id, a.contributor_id, a.created_at
        from corpus.annotations a where a.id = evidence.id and a.sample_id = s.id
          and a.invalidated_at is null and a.work_item_id is not null
          and corpus.reading_opinion(a.result)->>'verdict' = 'incorrect'
          and corpus.reading_opinion(a.result)->>'corrected_reading' is not null
        limit 1
      ) candidate
      join corpus.submissions sub on sub.id = candidate.submission_id
      join corpus.leases l on l.id = sub.lease_id
      join corpus.sessions sess on sess.id = l.session_id
      join corpus.agent_tokens token on token.id = sess.token_id
      join corpus.pending_correction_publication policy on policy.dataset_revision_id = d.id
      where r.state <> 'verified'
        and not (r.state = 'provisional' and cardinality(r.annotation_ids) = 1 and r.result->>'verdict' = 'correct')
        and (token.terms_version = any(policy.terms_versions)
          or (candidate.contributor_id = policy.legacy_contributor_id and candidate.created_at <= policy.legacy_submitted_through))
    ) p on true
    where s.pool in ('priority','random') and s.task_type = 'reading_review'
  )
  select jsonb_build_object('dataset', d.slug, 'source_revision', d.revision, 'name', d.name,
    'source_url', d.source_url, 'license', d.license, 'attribution', d.attribution, 'part', p_part, 'format_version', 1,
    'items', coalesce((select jsonb_agg(to_jsonb(rows) order by source_sample_id collate "C", task_version) from rows), '[]'))
  from dataset d
$$;
