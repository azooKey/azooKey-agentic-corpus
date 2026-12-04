-- The corpus has one row per checked sample. The corrections endpoint remains
-- available for consumers that explicitly want a list of proposed changes.
create function public.corpus_public_readings(p_slug text, p_revision text, p_part integer) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  with dataset as materialized (
    select d.*, (lpad(to_hex(p_part * 4), 2, '0') || repeat('0', 30))::uuid as lo,
      (lpad(to_hex(p_part * 4 + 3), 2, '0') || repeat('f', 30))::uuid as hi
    from corpus.dataset_revisions d
    where d.slug = p_slug and d.revision = p_revision and p_part between 0 and 63
      and d.approved_at is not null and d.allow_raw_export and d.allow_result_export
  ), proposals as materialized (
    select p.source_sample_id, p.task_version, array_agg(distinct p.reading order by p.reading) as readings
    from dataset d cross join lateral jsonb_to_recordset(corpus.public_pending_corrections(d.id, d.lo, d.hi))
      as p(source_sample_id text, task_version integer, reading text)
    group by p.source_sample_id, p.task_version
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
    cross join lateral (select state, result, qc_version from corpus.resolutions
      where sample_id = s.id and cardinality(annotation_ids) > 0 limit 1) r
    left join proposals p on p.source_sample_id = s.source_id and p.task_version = s.task_version
    where s.pool in ('priority','random') and s.task_type = 'reading_review'
  )
  select jsonb_build_object('dataset', d.slug, 'source_revision', d.revision, 'name', d.name,
    'source_url', d.source_url, 'license', d.license, 'attribution', d.attribution, 'part', p_part, 'format_version', 1,
    'items', coalesce((select jsonb_agg(to_jsonb(rows) order by source_sample_id collate "C", task_version) from rows), '[]'))
  from dataset d
$$;
revoke all on function public.corpus_public_readings(text, text, integer) from public, anon, authenticated;
grant execute on function public.corpus_public_readings(text, text, integer) to service_role;
