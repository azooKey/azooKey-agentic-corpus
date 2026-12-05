set time zone 'UTC';
-- One snapshot for records and sentinel, without materializing the evidence twice.
select record from corpus.window_inventory
union all
select jsonb_build_object('dataset', d.slug, 'revision', d.revision, 'sample',
  jsonb_build_object('pool', s.pool, 'source_id', s.source_id, 'task_type', s.task_type, 'task_version', s.task_version))
from corpus.samples s join corpus.dataset_revisions d on d.id=s.dataset_revision_id
where s.pool in ('gold','holdout')
union all
select jsonb_build_object('inventory_version',2,'rows',count(*)) from corpus.samples;
