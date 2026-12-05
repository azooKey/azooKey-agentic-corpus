create temp table retiring on commit drop as
select (record->'sample'->>'id')::uuid id, record from restore_records;
alter table retiring add primary key (id);
analyze retiring;

-- Lock the parent first: an FK insert for a new opinion, lease item or round
-- then waits for this sample only. Protect existing mutable children before
-- comparing the complete inventory with a fresh READ COMMITTED snapshot.
do $$
begin
  perform 1 from corpus.samples s join retiring r using(id) order by s.id for update of s;
  perform 1 from corpus.work_items w join retiring r on r.id=w.sample_id for update of w;
  perform 1 from corpus.lease_items i join retiring r on r.id=i.sample_id for update of i;
  perform 1 from corpus.leases l where exists (
    select from corpus.lease_items i join retiring r on r.id=i.sample_id where i.lease_id=l.id
  ) order by l.id for share of l;
  perform 1 from corpus.annotations a join retiring r on r.id=a.sample_id for update of a;
  perform 1 from corpus.resolutions v join retiring r on r.id=v.sample_id for update of v;
  perform 1 from corpus.operator_reviews o join retiring r on r.id=o.sample_id for update of o;
end;
$$;
