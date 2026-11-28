create index agent_tokens_contributor_created on corpus.agent_tokens (contributor_id, created_at);
create index sessions_token_created on corpus.sessions (token_id, created_at);

create or replace function public.corpus_create_session(p_hash text, p_request uuid, p_harness text, p_model text,
  p_model_version text, p_capabilities jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  s corpus.sessions;
  a corpus.agents;
begin
  select * into s from corpus.sessions where token_id = t.id and request_id = p_request;
  if found then
    select * into a from corpus.agents where id = s.agent_id;
    if (a.harness, a.model, a.model_version, s.capabilities)
      is distinct from (p_harness, p_model, p_model_version, p_capabilities) then
      perform corpus.fail('REQUEST_CONFLICT');
    end if;
  else
    if t.issued_items >= t.quota then perform corpus.fail('SESSION_QUOTA_EXHAUSTED'); end if;
    if (select count(*) from corpus.sessions where token_id = t.id) >= 20 then
      perform corpus.fail('SESSION_TOKEN_LIMIT');
    end if;
    if (select count(*) from corpus.sessions existing
        join corpus.agent_tokens token on token.id = existing.token_id
        where token.contributor_id = t.contributor_id and existing.created_at > statement_timestamp() - interval '24 hours') >= 40 then
      perform corpus.fail('SESSION_CONTRIBUTOR_LIMIT');
    end if;
    insert into corpus.agents as agent (contributor_id, harness, model, model_version)
      values (t.contributor_id, p_harness, p_model, p_model_version)
      on conflict (contributor_id, harness, model, model_version) do update set harness = excluded.harness
      returning * into a;
    insert into corpus.sessions (token_id, agent_id, request_id, capabilities)
      values (t.id, a.id, p_request, p_capabilities) returning * into s;
  end if;
  return jsonb_build_object('session_id', s.id, 'agent_id', a.id,
    'remaining_quota', t.quota - t.issued_items, 'token_expires_at', t.expires_at);
end;
$$;

create table corpus.public_stats_cache (
  singleton boolean primary key check (singleton),
  stats jsonb not null,
  expires_at timestamptz not null
);

create function public.corpus_stats_public_cached() returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  snapshot corpus.public_stats_cache;
begin
  select * into snapshot from corpus.public_stats_cache where singleton;
  if not found or snapshot.expires_at <= clock_timestamp() then
    -- All Cloudflare locations share this snapshot. Only one transaction refreshes it.
    perform pg_advisory_xact_lock(hashtextextended('corpus.public_stats_cache', 0));
    select * into snapshot from corpus.public_stats_cache where singleton;
    if not found or snapshot.expires_at <= clock_timestamp() then
      snapshot.stats := public.corpus_stats_public();
      snapshot.expires_at := clock_timestamp() + interval '45 seconds';
      insert into corpus.public_stats_cache (singleton, stats, expires_at)
        values (true, snapshot.stats, snapshot.expires_at)
        on conflict (singleton) do update set stats = excluded.stats, expires_at = excluded.expires_at;
    end if;
  end if;
  return jsonb_build_object('stats', snapshot.stats, 'expires_at', snapshot.expires_at);
end;
$$;

revoke all on function public.corpus_stats_public_cached() from public, anon, authenticated;
grant execute on function public.corpus_stats_public_cached() to service_role;
