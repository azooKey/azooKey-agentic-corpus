-- Reading the last published snapshot must not wait for its replacement.
create function public.corpus_stats_public_snapshot() returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select jsonb_build_object('stats', stats, 'expires_at', expires_at)
  from corpus.public_stats_cache where singleton
$$;

revoke all on function public.corpus_stats_public_snapshot() from public, anon, authenticated;
grant execute on function public.corpus_stats_public_snapshot() to service_role;

create or replace function public.corpus_stats_public_cached() returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  snapshot corpus.public_stats_cache;
begin
  select * into snapshot from corpus.public_stats_cache where singleton;
  if snapshot.expires_at is null or snapshot.expires_at <= clock_timestamp() then
    if pg_try_advisory_xact_lock(hashtextextended('corpus.public_stats_cache', 0)) then
      select * into snapshot from corpus.public_stats_cache where singleton;
      if snapshot.expires_at is null or snapshot.expires_at <= clock_timestamp() then
        snapshot.stats := public.corpus_stats_public();
        snapshot.expires_at := clock_timestamp() + interval '45 seconds';
        insert into corpus.public_stats_cache (singleton, stats, expires_at)
          values (true, snapshot.stats, snapshot.expires_at)
          on conflict (singleton) do update set stats = excluded.stats, expires_at = excluded.expires_at;
      end if;
    end if;
  end if;
  if snapshot.stats is null then return null; end if;
  return jsonb_build_object('stats', snapshot.stats, 'expires_at', snapshot.expires_at);
end;
$$;

notify pgrst, 'reload schema';
