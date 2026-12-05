-- Executed inside the restore-sql transaction. Shared submission, lease and
-- participant identities come from the same database lineage as the archive.
do $$
begin
  if exists(select from corpus.window_head where digest <> (select digest from rotation))
    then raise exception 'Restore bundle does not match retired history'; end if;
  if not (select full_restore from rotation) and not exists(select from corpus.window_head)
    then raise exception 'Partial restore requires an active window'; end if;
  if exists (
    select from restore_records b left join corpus.dataset_revisions d
      on d.id = (b.record->'sample'->>'dataset_revision_id')::uuid
    where d.slug is distinct from b.record->>'dataset' or d.revision is distinct from b.record->>'revision'
  ) then raise exception 'Archive dataset identity mismatch'; end if;
  if (select full_restore from rotation) then
    -- The cumulative archive can still contain samples reopened in this window.
    -- Keep all live decisions, reviews, and projections for identical samples.
    if exists (
      select from restore_records b join corpus.samples s on s.id=(b.record->'sample'->>'id')::uuid
      where to_jsonb(s) is distinct from b.record->'sample'
    ) then raise exception 'Restored sample identity mismatch'; end if;
    delete from restore_records b using corpus.samples s where s.id=(b.record->'sample'->>'id')::uuid;
  end if;
  if not (select full_restore and full_clone from rotation) and
      (select count(*) from restore_records) > (
        select remaining - case when (select full_restore from rotation) then 0 else reserved_admissions end
        from corpus.window_head where singleton
      ) then raise exception 'WINDOW_FULL'; end if;
  -- Invalidation advances this row before scanning annotations. Serialize the
  -- restore with that scan while leaving participant authentication available.
  perform 1 from corpus.evidence_epoch where singleton for update;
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

-- Evidence may have been revoked during cold storage. Reopen the corresponding
-- rounds and recompute from surviving opinions, just as a live disable does.
create temp table revoked_work on commit drop as
select a.id,a.work_item_id,a.sample_id,c.disabled_at
from restore_records b join corpus.annotations a on a.sample_id=(b.record->'sample'->>'id')::uuid
join corpus.contributors c on c.id=a.contributor_id where c.disabled_at is not null and a.invalidated_at is null;
update corpus.annotations a set invalidated_at=v.disabled_at from revoked_work v where a.id=v.id;
update corpus.work_items w set completed_by=null,lease_id=null from revoked_work v where w.id=v.work_item_id;
select corpus.resolve(sample_id) from (select distinct sample_id from revoked_work where work_item_id is not null) affected;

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
update corpus.window_head set remaining = remaining - (select count(*) from restore_records)
where not (select full_restore from rotation);
update corpus.evidence_epoch set version=version+1
where not (select full_restore from rotation) and exists(select from restore_records);
delete from corpus.window_head where (select full_restore from rotation);
