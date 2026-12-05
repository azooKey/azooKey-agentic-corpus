-- Run on a consistent database copy. Each line from psql -XAt is one private
-- record. Include a trailer in the SAME statement to detect a truncated export.
with inventory as (
  select s, d.slug, d.revision, r.state, r.result,
    exists (select from corpus.lease_items i join corpus.leases l on l.id = i.lease_id
      where i.sample_id = s.id and l.state = 'active' and l.expires_at > statement_timestamp()) as leased,
    exists (select from corpus.work_items w where w.sample_id = s.id and w.completed_by is null
      and (w.round < 2 or w.id = r.next_review_work_item_id)) as unfinished,
    cardinality(r.annotation_ids) > 0 as has_evidence
  from corpus.samples s join corpus.dataset_revisions d on d.id = s.dataset_revision_id
  left join corpus.resolutions r on r.sample_id = s.id
  where s.pool in ('priority', 'random')
), records as (
  select (s).id as id, slug, revision,
    coalesce(not leased and not unfinished and has_evidence and
      exists (select from corpus.public_stats_projected p where p.sample_id = (s).id) and
      not exists (select from corpus.public_stats_dirty q where q.sample_id = (s).id) and
      (state = 'verified' or (state = 'provisional' and result->>'verdict' = 'correct')), false) as finished,
    s from inventory
)
select jsonb_build_object('dataset', slug, 'revision', revision, 'sample', to_jsonb(s),
    'finished', finished, 'evidence', case when finished then jsonb_build_object(
      'projection', (select to_jsonb(p) from corpus.public_stats_projected p where p.sample_id = records.id),
      'resolution', (select to_jsonb(r) from corpus.resolutions r where r.sample_id = records.id),
      'work', (select jsonb_agg(to_jsonb(w) order by w.round) from corpus.work_items w where w.sample_id = records.id),
      'lease_items', coalesce((select jsonb_agg(to_jsonb(i) order by i.lease_id)
        from corpus.lease_items i where i.sample_id = records.id), '[]'),
      'annotations', coalesce((select jsonb_agg(to_jsonb(a) || jsonb_build_object('terms_version', t.terms_version)
        order by a.created_at, a.id) from corpus.annotations a join corpus.submissions sub on sub.id = a.submission_id
        join corpus.leases l on l.id = sub.lease_id join corpus.sessions sess on sess.id = l.session_id
        join corpus.agent_tokens t on t.id = sess.token_id where a.sample_id = records.id), '[]'),
      'reviews', coalesce((select jsonb_agg(to_jsonb(o) order by o.created_at, o.id) from corpus.operator_reviews o
        where o.sample_id = records.id), '[]')
    ) end) as record from records
union all
select jsonb_build_object('inventory_version', 1, 'rows', count(*)) from inventory;
