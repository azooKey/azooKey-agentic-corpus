create table corpus.evidence_epoch (
  singleton boolean primary key check(singleton), version bigint not null
);
insert into corpus.evidence_epoch values (true,0);
create function corpus.bump_evidence_epoch() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
  update corpus.evidence_epoch set version=version+1 where singleton;
  return null;
end;
$$;
create trigger contributor_evidence_epoch after update of disabled_at on corpus.contributors
for each row when (old.disabled_at is distinct from new.disabled_at) execute function corpus.bump_evidence_epoch();
create index contributors_disabled on corpus.contributors(id) where disabled_at is not null;

-- The publisher can suppress archived rows for every live sample, including
-- samples whose last annotation has since been invalidated.
drop function public.corpus_reading_export_page(text,text,uuid);
-- Advance over source rows, including unchecked ones, so sparse datasets never
-- require an unbounded scan to fill a page. The client assembles the corpus.
create function public.corpus_reading_export_page(p_slug text, p_revision text, p_after uuid, p_coverage boolean default false,
  p_report_withdrawal boolean default false)
returns jsonb language sql stable security definer set search_path = pg_catalog as $$
  with publication as (
    select h.digest as generation, e.version as evidence_epoch from corpus.evidence_epoch e
      left join corpus.window_head h using(singleton) where e.singleton
  ), dataset as materialized (
    select id, slug, revision, name, source_url, license, attribution
    from corpus.dataset_revisions where slug = p_slug and revision = p_revision
      and approved_at is not null and allow_raw_export and allow_result_export
  ), page as materialized (
    select s.id, s.source_id, s.source_group_id, s.task_type, s.task_version, s.input
    from corpus.samples s
    where s.dataset_revision_id = (select id from dataset)
      and s.pool in ('priority','random')
      and s.id > coalesce(p_after, '00000000-0000-0000-0000-000000000000'::uuid)
    order by s.id limit 512
  ), facts as (
    select s.id, s.source_id as source_sample_id, s.source_group_id, s.task_version,
      s.input->>'text' as text, s.input->>'reading' as initial_reading,
      r.state, r.result->>'verdict' as verdict, r.qc_version as quality_control_version,
      case when r.state = 'verified' then r.result->>'corrected_reading' end as verified_reading,
      case when r.state = 'verified' or
        (r.state = 'provisional' and cardinality(r.annotation_ids) = 1 and r.result->>'verdict' = 'correct')
      then '{}'::text[] else array(
        select corpus.reading_opinion(a.result)->>'corrected_reading'
        from unnest(r.annotation_ids) e(id)
        join corpus.annotations a on a.id = e.id and a.sample_id = s.id
        join corpus.submissions sub on sub.id = a.submission_id
        join corpus.leases l on l.id = sub.lease_id
        join corpus.sessions sess on sess.id = l.session_id
        join corpus.agent_tokens t on t.id = sess.token_id
        join corpus.pending_correction_publication pol on pol.dataset_revision_id = (select id from dataset)
        where a.invalidated_at is null and a.work_item_id is not null
          and corpus.reading_opinion(a.result)->>'verdict' = 'incorrect'
          and corpus.reading_opinion(a.result)->>'corrected_reading' is not null
          and (t.terms_version = any(pol.terms_versions)
            or (a.contributor_id = pol.legacy_contributor_id and a.created_at <= pol.legacy_submitted_through))
      ) end as proposals
    from page s cross join lateral (
      select state, result, qc_version, annotation_ids from corpus.resolutions
      where sample_id = s.id and cardinality(annotation_ids) > 0 limit 1
    ) r where s.task_type = 'reading_review'
  )
  select jsonb_build_object('dataset', d.slug, 'source_revision', d.revision, 'name', d.name,
    'source_url', d.source_url, 'license', d.license, 'attribution', d.attribution,
    'next_cursor', (select id from page order by id offset 511 limit 1),
    'items', coalesce((select jsonb_agg(to_jsonb(f) order by f.id) from facts f), '[]'))
    || case when p_report_withdrawal then (select to_jsonb(p) from publication p) else '{}'::jsonb end
    || case when p_coverage and p_after is null then jsonb_build_object('revoked', coalesce((
      select jsonb_agg(encode(sha256(convert_to(p.generation || ':' || c.id::text,'UTF8')),'hex'))
      from corpus.contributors c cross join publication p where c.disabled_at is not null and p.generation is not null
    ),'[]')) else '{}'::jsonb end
    || case when p_coverage then jsonb_build_object('coverage', coalesce((select jsonb_agg(
      encode(sha256(convert_to(task_version::text || ':' || source_id, 'UTF8')), 'hex')) from page where task_type = 'reading_review'), '[]')) else '{}'::jsonb end
  from dataset d
  union all
  select jsonb_build_object('status', 'withdrawn', 'dataset', d.slug, 'source_revision', d.revision)
    || (select to_jsonb(p) from publication p)
  from corpus.dataset_revisions d where p_report_withdrawal and d.slug = p_slug and d.revision = p_revision
    and (d.approved_at is null or not d.allow_raw_export or not d.allow_result_export)
$$;
revoke all on function public.corpus_reading_export_page(text,text,uuid,boolean,boolean) from public, anon, authenticated;
grant execute on function public.corpus_reading_export_page(text,text,uuid,boolean,boolean) to service_role;
