-- Retirement includes invalidated annotations. The partial indexes used by
-- normal claims do not cover the archive or all referencing FK rows.
create index if not exists annotations_archive_sample on corpus.annotations(sample_id);
create index if not exists operator_reviews_archive_sample on corpus.operator_reviews(sample_id);
create index if not exists lease_items_work_fk on corpus.lease_items(work_item_id) where work_item_id is not null;
create index if not exists annotations_work_fk on corpus.annotations(work_item_id) where work_item_id is not null;
create index if not exists resolutions_next_work_fk on corpus.resolutions(next_review_work_item_id) where next_review_work_item_id is not null;
create index if not exists resolutions_operator_review_fk on corpus.resolutions(operator_review_id) where operator_review_id is not null;
