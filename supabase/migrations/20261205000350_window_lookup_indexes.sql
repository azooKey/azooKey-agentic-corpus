-- Retirement includes invalidated annotations. The partial indexes used by
-- normal claims do not cover the archive or all referencing FK rows.
create index if not exists annotations_archive_sample on corpus.annotations(sample_id);
create index if not exists operator_reviews_archive_sample on corpus.operator_reviews(sample_id);
create index if not exists lease_items_work_fk on corpus.lease_items(work_item_id) where work_item_id is not null;
create index if not exists annotations_work_fk on corpus.annotations(work_item_id) where work_item_id is not null;
create index if not exists resolutions_next_work_fk on corpus.resolutions(next_review_work_item_id) where next_review_work_item_id is not null;
create index if not exists resolutions_operator_review_fk on corpus.resolutions(operator_review_id) where operator_review_id is not null;

-- Serialize account operations with disable and one another. Retirement also
-- references owners from its history cache; that FK only needs KEY SHARE.
create or replace function corpus.assert_contributor(p_id uuid) returns void language plpgsql
set search_path = pg_catalog as $$
begin
  perform 1 from corpus.contributors where id = p_id and disabled_at is null for no key update;
  if not found then perform corpus.fail('CONTRIBUTOR_DISABLED'); end if;
end;
$$;
