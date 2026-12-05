-- Executed inside the restore-sql transaction. Shared submission, lease and
-- participant identities come from the same database lineage as the archive.
do $$
begin
  if exists(select from corpus.window_head where digest <> (select digest from rotation))
    then raise exception 'Restore bundle does not match retired history'; end if;
  if exists (
    select from restore_records b left join corpus.dataset_revisions d
      on d.id = (b.record->'sample'->>'dataset_revision_id')::uuid
    where d.slug is distinct from b.record->>'dataset' or d.revision is distinct from b.record->>'revision'
  ) then raise exception 'Archive dataset identity mismatch'; end if;
  if exists (
    select from restore_records b cross join lateral jsonb_array_elements(b.record->'evidence'->'annotations') a
    left join corpus.submissions sub on sub.id = (a->>'submission_id')::uuid
    left join corpus.leases l on l.id = sub.lease_id
    left join corpus.sessions s on s.id = l.session_id
    left join corpus.agent_tokens t on t.id = s.token_id
    where t.terms_version is distinct from a->>'terms_version'
       or l.contributor_id is distinct from (a->>'contributor_id')::uuid
  ) then raise exception 'Archive contributor or terms mismatch'; end if;
end;
$$;

insert into corpus.samples
select (jsonb_populate_record(null::corpus.samples, record->'sample')).* from restore_records;

insert into corpus.work_items
select w.* from restore_records b
cross join lateral jsonb_populate_recordset(null::corpus.work_items, b.record->'evidence'->'work') w;

insert into corpus.lease_items
select i.* from restore_records b
cross join lateral jsonb_populate_recordset(null::corpus.lease_items, b.record->'evidence'->'lease_items') i;

insert into corpus.annotations
select a.* from restore_records b
cross join lateral jsonb_populate_recordset(null::corpus.annotations, b.record->'evidence'->'annotations') a;

insert into corpus.operator_reviews
select o.* from restore_records b
cross join lateral jsonb_populate_recordset(null::corpus.operator_reviews, b.record->'evidence'->'reviews') o;

insert into corpus.resolutions
select (jsonb_populate_record(null::corpus.resolutions, record->'evidence'->'resolution')).* from restore_records;

-- When reopening the current archive its counts are already in the hot totals.
-- Seed the prior projection so later corrections are applied as differences.
insert into corpus.public_stats_projected
select (jsonb_populate_record(null::corpus.public_stats_projected,record->'evidence'->'projection')).*
from restore_records where exists(select from corpus.window_head);

update corpus.public_stats_sample_totals t set total = t.total - delta.n
from (select (record->'sample'->>'dataset_revision_id')::uuid dataset_id, count(*) n
      from restore_records group by 1) delta
where t.dataset_id = delta.dataset_id and exists(select from corpus.window_head);
delete from corpus.window_history where id in (
  select (a->>'id')::uuid from restore_records b cross join lateral jsonb_array_elements(b.record->'evidence'->'annotations') a
);
-- Partial reopening keeps the archive lineage and reserves the added hot rows.
update corpus.window_head set remaining = greatest(0,remaining - (select count(*) from restore_records))
where not (select full_restore from rotation);
delete from corpus.window_head where (select full_restore from rotation);
