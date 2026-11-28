create function public.corpus_public_diff(p_slug text, p_revision text) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select jsonb_build_object(
    'dataset', d.slug, 'name', d.name, 'source_revision', d.revision,
    'source_url', d.source_url, 'license', d.license, 'attribution', d.attribution,
    'format_version', 1, 'items', coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'source_sample_id', s.source_id, 'source_group_id', s.source_group_id, 'task_version', s.task_version,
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

revoke all on function public.corpus_public_diff(text, text) from public, anon, authenticated;
grant execute on function public.corpus_public_diff(text, text) to service_role;
