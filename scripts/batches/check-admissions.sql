-- Evaluation imports hold a conflicting lock on window_head through commit.
do $$
begin
  if exists (
    select from planned_admissions a
    join corpus.dataset_revisions d using (slug, revision)
    join corpus.samples s on s.dataset_revision_id=d.id and s.source_id=a.source_id
      and s.task_type=a.task_type and s.task_version=a.task_version
    where s.pool in ('gold','holdout')
  ) then raise exception 'IMPORT_CONFLICT: planned admission is now an evaluation sample. Rebuild the plan.'; end if;
end;
$$;
