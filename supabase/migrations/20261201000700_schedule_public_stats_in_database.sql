create or replace function corpus.refresh_public_stats_projection(p_seed_limit integer, p_sample_limit integer) returns jsonb
language plpgsql set search_path = pg_catalog as $$
declare
  seeded boolean;
  processed integer := 0;
  snapshot jsonb;
  pending boolean;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('corpus.public_stats_cache', 0)) then
    return jsonb_build_object('status', 'busy');
  end if;
  select annotations_done and resolutions_done into seeded from corpus.public_stats_backfill where singleton;
  if not seeded then seeded := corpus.enqueue_public_stats_backfill(p_seed_limit); end if;
  pending := exists (select 1 from corpus.public_stats_dirty);
  if pending then
    processed := corpus.apply_public_stats_batch(p_sample_limit);
    pending := exists (select 1 from corpus.public_stats_dirty);
  end if;
  if seeded and not pending then
    update corpus.public_stats_backfill set initialized = true where singleton and not initialized;
    delete from corpus.public_stats_activity where minute < date_trunc('minute', now() - interval '3 days');
    snapshot := corpus.read_public_stats_projection() || jsonb_build_object('activity_as_of', now());
    insert into corpus.public_stats_cache (singleton, stats, expires_at)
    values (true, snapshot, clock_timestamp() + interval '45 seconds')
    on conflict (singleton) do update set stats = excluded.stats, expires_at = excluded.expires_at;
  end if;
  return jsonb_build_object('status', case when seeded and not pending then 'ready' else 'catching_up' end,
    'processed', processed, 'seeded', seeded);
end;
$$;

-- Refresh next to the projections when the database supports pg_cron.
do $$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    return;
  end if;

  create extension if not exists pg_cron with schema pg_catalog;
  grant usage on schema cron to postgres;
  perform cron.schedule(
    'corpus-public-stats-refresh',
    '30 seconds',
    $job$set statement_timeout = '25s'; select corpus.refresh_public_stats_projection(1500, 1000);$job$
  );
end;
$$;
