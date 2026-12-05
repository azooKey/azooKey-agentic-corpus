set time zone 'UTC';
-- One snapshot for records and sentinel, without materializing the evidence twice.
select record from corpus.window_inventory
union all
select jsonb_build_object('inventory_version',1,'rows',count(*))
from corpus.samples where pool in ('priority','random');
