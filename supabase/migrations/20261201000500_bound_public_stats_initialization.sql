-- Existing projects may have cold pages when populating the projection.
-- Use smaller transactions until the first exact snapshot is ready.
alter table corpus.public_stats_backfill add column initialized boolean not null default false;

create or replace function corpus.refresh_public_stats_projection(p_seed_limit integer, p_sample_limit integer) returns jsonb
language plpgsql set search_path = pg_catalog as $$
declare
  seeded boolean;
  processed integer;
  pending boolean;
begin
  if not pg_try_advisory_xact_lock(hashtextextended('corpus.public_stats_cache', 0)) then
    return jsonb_build_object('status', 'busy');
  end if;
  seeded := corpus.enqueue_public_stats_backfill(p_seed_limit);
  processed := corpus.apply_public_stats_batch(p_sample_limit);
  pending := exists (select 1 from corpus.public_stats_dirty);
  if seeded and not pending then
    update corpus.public_stats_backfill set initialized = true where singleton and not initialized;
    delete from corpus.public_stats_activity where minute < date_trunc('minute', now() - interval '3 days');
    insert into corpus.public_stats_cache (singleton, stats, expires_at)
    values (true, corpus.read_public_stats_projection(), clock_timestamp() + interval '45 seconds')
    on conflict (singleton) do update set stats = excluded.stats, expires_at = excluded.expires_at;
  end if;
  return jsonb_build_object('status', case when seeded and not pending then 'ready' else 'catching_up' end,
    'processed', processed, 'seeded', seeded);
end;
$$;

create or replace function public.corpus_stats_public_cached() returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  snapshot corpus.public_stats_cache;
begin
  select * into snapshot from corpus.public_stats_cache where singleton;
  if current_setting('transaction_read_only') = 'off'
    and (snapshot.expires_at is null or snapshot.expires_at <= clock_timestamp()) then
    if (select initialized from corpus.public_stats_backfill where singleton) then
      perform corpus.refresh_public_stats_projection(1500, 1000);
    else
      perform corpus.refresh_public_stats_projection(80, 160);
    end if;
    select * into snapshot from corpus.public_stats_cache where singleton;
  end if;
  if snapshot.stats is null then return null; end if;
  return jsonb_build_object('stats', snapshot.stats, 'expires_at', snapshot.expires_at);
end;
$$;
