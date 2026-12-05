create temp table retiring on commit drop as
  select (record->'sample'->>'id')::uuid as id, record from restore_records;
alter table retiring add primary key (id);
create unique index on current_inventory (((record->'sample'->>'id')::uuid));

do $$
begin
  if (select digest from corpus.window_head where singleton) is distinct from (select parent from rotation)
    then raise exception 'Window parent mismatch'; end if;
  if not exists (select from corpus.public_stats_backfill where singleton and initialized)
    then raise exception 'Statistics have not finished initializing'; end if;
  if exists (select from retiring r left join current_inventory i on (i.record->'sample'->>'id')::uuid = r.id
    where i.record is distinct from r.record or not (r.record->>'finished')::boolean)
    then raise exception 'Window changed since inventory'; end if;
end;
$$;

-- Preserve only the personal history entries that could still be displayed.
insert into corpus.window_history
select ranked.id, ranked.owner, ranked.dataset_id, ranked.submitted_at, ranked.item
from (
  select a.id, a.contributor_id as owner, s.dataset_revision_id as dataset_id, a.created_at as submitted_at,
    to_jsonb(h) as item,
    row_number() over (partition by a.contributor_id order by a.created_at desc, a.id desc) as position
  from retiring r join corpus.annotations a on a.sample_id = r.id
  join corpus.samples s on s.id = r.id join corpus.dataset_revisions d on d.id = s.dataset_revision_id
  join corpus.resolutions res on res.sample_id = r.id
  cross join lateral (select a.id, a.created_at as submitted_at, d.name as dataset,
    case when s.source_group_id ~ '^https://[^[:space:]]+$' then s.source_group_id else d.source_url end as source_url,
    s.input->>'text' as text, s.input->>'reading' as before_reading,
    corpus.reading_opinion(a.result)->>'corrected_reading' as after_reading, a.result->>'reason' as reason,
    case when res.state <> 'verified' then 'pending'
      when a.id = any(res.annotation_ids) and corpus.accepted_opinion(res,s,a.result) then 'accepted'
      else 'not_adopted' end as status) h
  where a.invalidated_at is null and a.work_item_id is not null and s.task_type = 'reading_review'
    and s.task_version = 1 and corpus.reading_opinion(a.result)->>'verdict' = 'incorrect'
) ranked where position <= 100;

delete from corpus.window_history where id in (
  select id from (select id, row_number() over (partition by owner order by submitted_at desc, id desc) n
    from corpus.window_history) ranked where n > 100
);

delete from corpus.resolutions where sample_id in (select id from retiring);
delete from corpus.annotations where sample_id in (select id from retiring);
delete from corpus.operator_reviews where sample_id in (select id from retiring);
delete from corpus.lease_items where sample_id in (select id from retiring);
delete from corpus.work_items where sample_id in (select id from retiring);
delete from corpus.samples where id in (select id from retiring);

-- Sample deletions decrement the source totals and mark the samples dirty.
-- Keep the already-accounted contribution, activity and dataset buckets.
update corpus.public_stats_sample_totals t set total = t.total + delta.n
from (select (record->'sample'->>'dataset_revision_id')::uuid dataset_id, count(*) n
      from retiring group by 1) delta where t.dataset_id = delta.dataset_id;
delete from corpus.public_stats_projected where sample_id in (select id from retiring);
delete from corpus.public_stats_dirty where sample_id in (select id from retiring);
insert into corpus.window_head(singleton, digest, remaining)
select true, digest, greatest(0,capacity - (select count(*) from corpus.samples where pool in ('priority','random')))
from rotation on conflict (singleton) do update set digest = excluded.digest, remaining = excluded.remaining;

-- Deleted work otherwise leaves holes in the random draw range indefinitely.
-- RESTART (unlike setval) rolls back together with a failed rotation.
alter sequence corpus.ordinary_draw_number restart with 1;
alter sequence corpus.review_draw_number restart with 1;
delete from corpus.claim_draw_slots;
insert into corpus.claim_draw_slots(work_id, review, slot)
select id, round >= 2, corpus.next_draw_number(round >= 2) from corpus.work_items;
