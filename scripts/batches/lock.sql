-- Offline copy only. Stop rather than waiting for a copy with active writers.
set local lock_timeout = '2s';
select pg_advisory_xact_lock(hashtextextended('corpus.public_stats_cache', 0));
lock table corpus.window_head, corpus.dataset_revisions, corpus.samples, corpus.work_items, corpus.leases,
  corpus.lease_items, corpus.annotations, corpus.submissions, corpus.resolutions,
  corpus.operator_reviews in share row exclusive mode;
