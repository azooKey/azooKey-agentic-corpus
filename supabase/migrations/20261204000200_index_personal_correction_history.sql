-- In production this index can be built concurrently before the migration.
create index if not exists annotations_personal_correction_history
  on corpus.annotations (contributor_id, created_at desc, id desc) include (sample_id)
  where invalidated_at is null and work_item_id is not null
    and corpus.reading_opinion(result)->>'verdict' = 'incorrect';

create or replace function public.corpus_corrections_me(p_contributor uuid, p_offset integer default 0) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  -- Apply visibility before pagination, so hidden datasets never consume a slot.
  with recent as materialized (
    select a.id, a.created_at
    from corpus.annotations a
    cross join lateral (
      select 1 from corpus.samples s join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      where s.id = a.sample_id and s.task_type = 'reading_review' and s.task_version = 1
        and d.approved_at is not null and d.allow_agent_input
      limit 1
    ) visible
    where a.contributor_id = p_contributor and a.invalidated_at is null
      and a.work_item_id is not null and corpus.reading_opinion(a.result)->>'verdict' = 'incorrect'
    order by a.created_at desc, a.id desc
    limit 21 offset greatest(0, least(p_offset, 10000))
  ), page as (
    select * from recent order by created_at desc, id desc limit 20
  ), details as (
    select a.id, p.created_at as submitted_at, d.name as dataset,
      case when s.source_group_id ~ '^https://[^[:space:]]+$' then s.source_group_id
        else d.source_url end as source_url,
      s.input->>'text' as text, s.input->>'reading' as before_reading,
      corpus.reading_opinion(a.result)->>'corrected_reading' as after_reading, a.result->>'reason' as reason,
      case
        when r.state is distinct from 'verified' then 'pending'
        when a.id = any(r.annotation_ids) and corpus.accepted_opinion(r, s, a.result) then 'accepted'
        else 'not_adopted'
      end as status
    from page p join corpus.annotations a on a.id = p.id
      join corpus.samples s on s.id = a.sample_id
      join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      left join corpus.resolutions r on r.sample_id = s.id
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(to_jsonb(d) order by d.submitted_at desc, d.id desc) from details d), '[]'),
    'has_more', (select count(*) > 20 from recent)
  )
$$;
