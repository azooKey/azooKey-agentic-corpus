-- The operator stages only this dataset's verified, usable readings in a
-- transaction-local table. No archive cache is added to the live database.
create function corpus.archived_release_candidates(p_dataset uuid,p_mode text)
returns table(id uuid,source_id text,source_group_id text,task_type text,task_version integer,
  input jsonb,result jsonb,qc_version text)
language plpgsql stable set search_path = pg_catalog as $$
declare generation text;
begin
  select h.digest into generation from corpus.window_head h where h.singleton;
  if generation is null then
    if to_regclass('pg_temp.release_archive_header') is not null then perform corpus.fail('STALE_WINDOW'); end if;
    return;
  end if;
  if to_regclass('pg_temp.release_archive_header') is null then perform corpus.fail('RELEASE_ARCHIVE_REQUIRED'); end if;
  if not exists(select from pg_temp.release_archive_header h where h.digest=generation and h.dataset=p_dataset and h.mode=p_mode)
    then perform corpus.fail('STALE_WINDOW'); end if;
  return query select a.id,a.source_id,a.source_group_id,a.task_type,a.task_version,a.input,a.result,a.qc_version
    from pg_temp.release_archive_rows a
    where not exists(select from corpus.samples s where s.dataset_revision_id=p_dataset and
      s.source_id=a.source_id and s.task_type=a.task_type and s.task_version=a.task_version)
      and not exists(select from corpus.contributors c where c.disabled_at is not null and c.id=any(a.owners));
end;
$$;

create or replace function public.corpus_release_create(p_dataset uuid, p_version text, p_mode text) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  d corpus.dataset_revisions;
  meta jsonb;
  row_count integer;
begin
  lock table corpus.window_head in share mode;
  select * into d from corpus.dataset_revisions where id = p_dataset for share;
  if not found then perform corpus.fail('DATASET_NOT_FOUND'); end if;
  if d.approved_at is null or
    (p_mode = 'training' and not d.allow_training) or
    (p_mode in ('corpus', 'diff') and not d.allow_result_export) or
    (p_mode = 'corpus' and not d.allow_raw_export) or
    p_mode not in ('training', 'corpus', 'diff') then perform corpus.fail('EXPORT_NOT_ALLOWED'); end if;
  perform pg_advisory_xact_lock(hashtextextended(d.id::text || '/' || p_version, 2));
  select metadata into meta from corpus.releases where dataset_revision_id = d.id and version = p_version;
  if found then
    if meta->>'mode' <> p_mode then perform corpus.fail('REQUEST_CONFLICT'); end if;
    return meta;
  end if;
  meta := jsonb_build_object('dataset', d.slug, 'name', d.name, 'source_revision', d.revision,
    'source_url', d.source_url, 'license', d.license, 'attribution', d.attribution,
    'version', p_version, 'mode', p_mode, 'format_version', 1, 'created_at', now());
  insert into corpus.releases (dataset_revision_id, version, metadata) values (d.id, p_version, meta);
  insert into corpus.release_items (dataset_revision_id, version, ordinal, row_data)
  with candidates as (
    select s.id,s.source_id,s.source_group_id,s.task_type,s.task_version,s.input,r.result,r.qc_version
    from corpus.samples s join corpus.resolutions r on r.sample_id=s.id
    where s.dataset_revision_id=d.id and r.state='verified' and s.task_type='reading_review'
    union all
    select * from corpus.archived_release_candidates(d.id,p_mode)
  )
  select d.id, p_version, row_number() over (order by s.source_id collate "C", s.task_type, s.task_version)::int,
    jsonb_strip_nulls(jsonb_build_object('sample_id', s.id, 'source_dataset', d.slug,
      'source_revision', d.revision, 'source_sample_id', s.source_id, 'source_group_id', s.source_group_id,
      'task_type', s.task_type, 'task_version', s.task_version, 'reading',
      case s.result->>'verdict' when 'correct' then s.input->>'reading' when 'incorrect' then s.result->>'corrected_reading' end,
      'verdict', s.result->>'verdict', 'annotation_status', 'verified', 'quality_control_version', s.qc_version)) ||
    case when p_mode <> 'diff' then jsonb_build_object('text', s.input->'text', 'context', coalesce(s.input->'context', '[]'))
      else '{}'::jsonb end
  from candidates s
  where s.result->>'verdict' in ('correct', 'incorrect')
    and (p_mode <> 'diff' or s.result->>'verdict' = 'incorrect');
  get diagnostics row_count = row_count;
  meta := meta || jsonb_build_object('rows', row_count);
  update corpus.releases set metadata = meta where dataset_revision_id = d.id and version = p_version;
  insert into corpus.audit_events (event, details) values ('release.created', meta);
  return meta;
end;
$$;
