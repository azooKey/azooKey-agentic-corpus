create or replace function corpus.public_pending_corrections(p_dataset uuid) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(case when proposals.text is null then to_jsonb(proposals) - 'text'
    else to_jsonb(proposals) end
    order by proposals.source_sample_id collate "C", proposals.task_version, proposals.reading collate "C"), '[]'::jsonb)
  from (
    select distinct s.source_id as source_sample_id, s.source_group_id, s.task_version,
      case when d.allow_raw_export then s.input->>'text' end as text,
      corpus.reading_opinion(a.result)->>'corrected_reading' as reading, r.qc_version as quality_control_version,
      case when r.state = 'disputed' then 'under_review' else 'pending_verification' end as status
    from corpus.pending_correction_publication policy
    join corpus.dataset_revisions d on d.id = policy.dataset_revision_id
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

create or replace function public.corpus_public_diff(p_slug text, p_revision text) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select jsonb_build_object(
    'dataset', d.slug, 'name', d.name, 'source_revision', d.revision,
    'source_url', d.source_url, 'license', d.license, 'attribution', d.attribution,
    'format_version', 1, 'pending_items', corpus.public_pending_corrections(d.id), 'items', coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'source_sample_id', s.source_id, 'source_group_id', s.source_group_id, 'task_version', s.task_version,
        'text', case when d.allow_raw_export then s.input->>'text' end,
        'reading', r.result->>'corrected_reading', 'quality_control_version', r.qc_version
      )) order by s.source_id collate "C", s.task_version)
      from corpus.samples s join corpus.resolutions r on r.sample_id = s.id
      where s.dataset_revision_id = d.id and s.pool in ('priority', 'random')
        and s.task_type = 'reading_review' and r.state = 'verified'
        and r.result->>'verdict' = 'incorrect' and r.result->>'corrected_reading' is not null
    ), '[]'::jsonb)
  )
  from corpus.dataset_revisions d
  where d.slug = p_slug and d.revision = p_revision
    and d.approved_at is not null and d.allow_result_export;
$$;
