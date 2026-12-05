set local time zone 'UTC';
set local lock_timeout = '2s';
select pg_advisory_xact_lock(hashtextextended('corpus.public_stats_cache', 0));
lock table corpus.window_head in share row exclusive mode;
