create index leases_active_by_expiry on corpus.leases (expires_at) where state = 'active';

-- Use minute counters for the rolling window and find live leases before joining their items.
create or replace function corpus.read_public_stats_projection() returns jsonb
language sql stable set search_path = pg_catalog as $$
  with data as (
    select d.id, d.slug, d.name, d.revision, d.source_url, d.license, d.attribution, d.paused,
      d.allow_result_export as public_results, d.allow_raw_export as public_raw,
      coalesce(s.total, 0) as total, coalesce(r.checked, 0) as checked,
      coalesce(r.verified, 0) as verified, coalesce(r.corrections, 0) as corrections
    from corpus.dataset_revisions d
    left join corpus.public_stats_sample_totals s on s.dataset_id = d.id
    left join corpus.public_stats_dataset r on r.dataset_id = d.id
    where d.approved_at is not null and d.allow_agent_input
  ), participation as (
    select p.contributor_id, sum(p.unchanged) as unchanged, sum(p.proposals) as proposals,
      sum(p.verified) as verified, sum(p.corrections) as corrections
    from corpus.public_stats_contributor p join data d on d.id = p.dataset_id
    join corpus.contributors c on c.id = p.contributor_id
    where c.show_on_leaderboard and c.disabled_at is null
    group by p.contributor_id having sum(p.participated) > 0
  ), leaders as (
    select coalesce(github.login, c.display_name) as display_name,
      github.login as github_login, github.provider_id as github_id, p.unchanged, p.proposals,
      p.verified, p.corrections
    from corpus.contributors c join participation p on p.contributor_id = c.id
    left join lateral (
      select i.provider_id, coalesce(nullif(i.identity_data->>'preferred_username', ''), i.identity_data->>'user_name') as login
      from auth.identities i
      where i.user_id = c.auth_user_id and i.provider = 'github'
        and i.provider_id ~ '^[0-9]{1,20}$'
        and coalesce(nullif(i.identity_data->>'preferred_username', ''), i.identity_data->>'user_name')
          ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}$'
      order by i.last_sign_in_at desc nulls last, i.id desc limit 1
    ) github on true
    where c.show_on_leaderboard and c.disabled_at is null
    order by verified desc, display_name, c.id limit 25
  ), recent as (
    select a.minute as submitted_at, sum(a.submitted) as submitted
    from corpus.public_stats_activity a
    join data d on d.id = a.dataset_id
    where a.minute >= date_trunc('minute', now()) - interval '24 hours'
    group by a.minute
  ), live_leases as materialized (
    select id, session_id
    from corpus.leases
    where state = 'active' and expires_at > now()
  ), active as (
    select count(distinct sess.agent_id) as count
    from live_leases lease
    cross join lateral (select token_id, agent_id from corpus.sessions where id = lease.session_id limit 1) sess
    cross join lateral (
      select id from corpus.agent_tokens where id = sess.token_id
        and revoked_at is null and expires_at > now() limit 1
    ) token
    where exists (
      select 1 from corpus.lease_items li
      cross join lateral (select dataset_revision_id from corpus.samples where id = li.sample_id limit 1) s
      join data d on d.id = s.dataset_revision_id and not d.paused
      where li.lease_id = lease.id
    )
  ), buckets as (
    select generate_series(
      date_bin(interval '2 hours', now(), timestamp with time zone '2000-01-01 00:00:00+00') - interval '24 hours',
      now(), interval '2 hours'
    ) as starts_at
  ), activity as (
    select b.starts_at, coalesce(r.submitted, 0) as submitted
    from buckets b
    left join (
      select date_bin(interval '2 hours', submitted_at, timestamp with time zone '2000-01-01 00:00:00+00') as starts_at,
        sum(submitted) as submitted
      from recent group by 1
    ) r using (starts_at)
  )
  select jsonb_build_object(
    'total', coalesce(sum(data.total) filter (where not data.paused), 0), 'checked', coalesce(sum(data.checked) filter (where not data.paused), 0),
    'verified', coalesce(sum(data.verified) filter (where not data.paused), 0), 'corrections', coalesce(sum(data.corrections) filter (where not data.paused), 0),
    'datasets', coalesce(jsonb_agg((to_jsonb(data) - 'id' - 'public_results' - 'public_raw') || jsonb_build_object('releases',
      coalesce((select jsonb_agg(jsonb_build_object('version', r.version, 'created_at', r.created_at,
        'mode', r.metadata->>'mode', 'url', r.publication_url) order by r.created_at desc)
        from corpus.releases r where r.dataset_revision_id = data.id and r.published_at is not null
          and data.public_results and (r.metadata->>'mode' <> 'corpus' or data.public_raw)), '[]')
    ) order by data.slug, data.revision), '[]'),
    'active_agents', (select count from active),
    'submitted_last_24h', (select coalesce(sum(submitted), 0) from recent),
    'activity', coalesce((select jsonb_agg(to_jsonb(a) order by a.starts_at) from activity a), '[]'),
    'leaderboard', coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(l)) order by l.verified desc, l.display_name) from leaders l), '[]')
  ) from data
$$;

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
    snapshot := corpus.read_public_stats_projection();
    insert into corpus.public_stats_cache (singleton, stats, expires_at)
    values (true, snapshot, clock_timestamp() + interval '45 seconds')
    on conflict (singleton) do update set stats = excluded.stats, expires_at = excluded.expires_at;
  end if;
  return jsonb_build_object('status', case when seeded and not pending then 'ready' else 'catching_up' end,
    'processed', processed, 'seeded', seeded);
end;
$$;
