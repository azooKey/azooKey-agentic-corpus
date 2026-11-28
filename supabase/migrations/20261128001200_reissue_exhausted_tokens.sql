create function corpus.token_has_active_lease(p_token uuid, p_contributor uuid) returns boolean
language sql stable set search_path = pg_catalog as $$
  select exists (
    select 1 from corpus.leases l join corpus.sessions s on s.id = l.session_id
    where l.contributor_id = p_contributor and s.token_id = p_token
      and l.state = 'active' and l.expires_at > statement_timestamp()
  )
$$;

create function public.corpus_token_reissue(p_contributor uuid, p_previous uuid, p_hash text,
  p_quota integer, p_terms_version text) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  previous corpus.agent_tokens;
begin
  -- Claims and submissions take the same contributor lock before touching a token.
  perform corpus.assert_contributor(p_contributor);
  select * into previous from corpus.agent_tokens
    where id = p_previous and contributor_id = p_contributor and revoked_at is null;
  if not found then perform corpus.fail('TOKEN_NOT_FOUND'); end if;
  if previous.issued_items < previous.quota and previous.expires_at > clock_timestamp() then
    perform corpus.fail('TOKEN_QUOTA_REMAINING');
  end if;
  if corpus.token_has_active_lease(previous.id, p_contributor) then
    perform corpus.fail('ACTIVE_LEASE');
  end if;
  perform public.corpus_token_revoke(p_contributor, previous.id);
  return public.corpus_token_create(p_contributor, p_hash, p_quota, p_terms_version);
end;
$$;

revoke all on function public.corpus_token_reissue(uuid, uuid, text, integer, text) from public, anon, authenticated;
grant execute on function public.corpus_token_reissue(uuid, uuid, text, integer, text) to service_role;

create or replace function public.corpus_stats_me(p_contributor uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select jsonb_build_object(
    'display_name', c.display_name, 'disabled', c.disabled_at is not null,
    'show_on_leaderboard', c.show_on_leaderboard,
    'submitted', (select count(*) from corpus.annotations a where a.contributor_id = c.id and a.invalidated_at is null),
    'verified', (select count(*) from corpus.annotations a join corpus.resolutions r on r.sample_id = a.sample_id
      join corpus.samples s on s.id = a.sample_id
      join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      where a.contributor_id = c.id and r.state = 'verified' and a.id = any(r.annotation_ids)
      and d.approved_at is not null
      and corpus.result_key(s.task_type, s.task_version, a.result) = r.result),
    'tokens', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'quota', t.quota,
      'issued_items', t.issued_items, 'expires_at', t.expires_at,
      'has_active_lease', corpus.token_has_active_lease(t.id, c.id)) order by t.created_at desc)
      from corpus.agent_tokens t where t.contributor_id = c.id and t.revoked_at is null and t.expires_at > now()), '[]'),
    'sessions', coalesce((select jsonb_agg(to_jsonb(session_summary) order by session_summary.created_at desc)
      from (select s.id, s.created_at, agent.harness,
        (select coalesce(sum(jsonb_array_length(sub.payload)), 0) from corpus.leases l
          join corpus.submissions sub on sub.lease_id = l.id where l.session_id = s.id) as submitted,
        exists (select 1 from corpus.leases l where l.session_id = s.id and l.state = 'active' and l.expires_at > now()) as active
        from corpus.sessions s join corpus.agent_tokens t on t.id = s.token_id
        join corpus.agents agent on agent.id = s.agent_id where t.contributor_id = c.id
        order by s.created_at desc, s.id limit 8) session_summary), '[]')
  ) from corpus.contributors c where c.id = p_contributor
$$;
