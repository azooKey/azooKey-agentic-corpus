create table corpus.window_head (
  singleton boolean primary key check (singleton),
  remaining integer not null check (remaining between 0 and 100000),
  digest text not null check (digest ~ '^[0-9a-f]{64}$')
);
create table corpus.window_history (
  id uuid primary key, owner uuid not null references corpus.contributors(id),
  dataset_id uuid not null references corpus.dataset_revisions(id),
  submitted_at timestamptz not null, item jsonb not null
);
create index window_history_owner on corpus.window_history(owner, submitted_at desc, id desc);

create function corpus.live_correction_items(p_contributor uuid, p_limit integer)
returns setof jsonb language sql stable set search_path = pg_catalog as $$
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
    limit p_limit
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
    from recent p join corpus.annotations a on a.id = p.id
      join corpus.samples s on s.id = a.sample_id
      join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      left join corpus.resolutions r on r.sample_id = s.id
  )
  select to_jsonb(d) from details d
$$;

create or replace function public.corpus_corrections_me(p_contributor uuid, p_offset integer default 0) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  with recent as materialized (
    select item from (
      select item from corpus.live_correction_items(p_contributor, least(100,greatest(0,least(p_offset,99))+21)) item
      union all
      select h.item from corpus.window_history h join corpus.dataset_revisions d on d.id = h.dataset_id
      where h.owner = p_contributor and d.approved_at is not null and d.allow_agent_input
    ) combined order by (item->>'submitted_at')::timestamptz desc, item->>'id' desc limit 100
  ), page as (
    select item from recent where p_offset between 0 and 99
    order by (item->>'submitted_at')::timestamptz desc, item->>'id' desc offset greatest(0,p_offset) limit 20
  )
  select jsonb_build_object('items', coalesce((select jsonb_agg(item order by
    (item->>'submitted_at')::timestamptz desc,item->>'id' desc) from page), '[]'),
    'has_more',p_offset >= 0 and (select count(*) > p_offset+20::bigint from recent))
$$;
