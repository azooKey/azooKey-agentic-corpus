create function public.corpus_ensure_contributor(p_auth_user uuid, p_display_name text)
returns uuid language sql security definer set search_path = pg_catalog as $$
  insert into corpus.contributors as c (auth_user_id, display_name)
    values (p_auth_user, p_display_name)
  on conflict (auth_user_id) do update set display_name = excluded.display_name
  returning id
$$;

create function public.corpus_token_create(p_contributor uuid, p_hash text, p_quota integer, p_terms_version text)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens;
begin
  perform corpus.assert_contributor(p_contributor);
  if exists (select 1 from corpus.agent_tokens where contributor_id = p_contributor
    and revoked_at is null and expires_at > clock_timestamp()) then
    perform corpus.fail('ACTIVE_TOKEN');
  end if;
  if (select count(*) from corpus.agent_tokens
    where contributor_id = p_contributor and created_at > now() - interval '1 day') >= 4 then
    perform corpus.fail('TOKEN_ISSUANCE_LIMIT');
  end if;
  insert into corpus.agent_tokens (contributor_id, secret_hash, quota, terms_version, expires_at)
    values (p_contributor, p_hash, p_quota, p_terms_version, now() + interval '4 hours') returning * into t;
  return jsonb_build_object('id', t.id, 'quota', t.quota, 'issued_items', t.issued_items, 'expires_at', t.expires_at);
end;
$$;

create function public.corpus_token_revoke(p_contributor uuid, p_token uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
begin
  perform corpus.assert_contributor(p_contributor);
  update corpus.agent_tokens set revoked_at = coalesce(revoked_at, now())
    where id = p_token and contributor_id = p_contributor;
  if not found then perform corpus.fail('TOKEN_NOT_FOUND'); end if;
  update corpus.leases l set state = 'released'
    from corpus.sessions s where l.session_id = s.id and s.token_id = p_token and l.state = 'active';
  return jsonb_build_object('status', 'revoked');
end;
$$;

create function public.corpus_update_profile(p_contributor uuid, p_visible boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
begin
  perform corpus.assert_contributor(p_contributor);
  update corpus.contributors set show_on_leaderboard = p_visible where id = p_contributor;
  return jsonb_build_object('show_on_leaderboard', p_visible);
end;
$$;

create function public.corpus_stats_me(p_contributor uuid) returns jsonb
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
      'issued_items', t.issued_items, 'expires_at', t.expires_at) order by t.created_at desc)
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

create function public.corpus_stats_public() returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  with data as (
    select d.id, d.slug, d.name, d.revision, d.source_url, d.license, d.attribution, d.paused, d.allow_result_export as public_results, d.allow_raw_export as public_raw,
      count(s.id) as total, count(r.sample_id) filter (where cardinality(r.annotation_ids) > 0) as checked,
      count(*) filter (where r.state = 'verified') as verified,
      count(*) filter (where r.state = 'verified' and r.result->>'verdict' = 'incorrect') as corrections
    from corpus.dataset_revisions d
    left join corpus.samples s on s.dataset_revision_id = d.id and s.pool in ('priority', 'random')
    left join corpus.resolutions r on r.sample_id = s.id
    where d.approved_at is not null and d.allow_agent_input
    group by d.id
  ), verified as (
    select a.contributor_id, count(*) as verified,
      count(*) filter (where r.result->>'verdict' = 'incorrect') as corrections
    from corpus.annotations a join corpus.samples s on s.id = a.sample_id
      join data d on d.id = s.dataset_revision_id
      join corpus.resolutions r on r.sample_id = s.id and a.id = any(r.annotation_ids)
    where r.state = 'verified' and corpus.result_key(s.task_type, s.task_version, a.result) = r.result
    group by a.contributor_id
  ), leaders as (
    select c.display_name, v.verified, v.corrections
    from verified v join corpus.contributors c on c.id = v.contributor_id
    where c.show_on_leaderboard and c.disabled_at is null
    order by v.verified desc, c.display_name, c.id limit 25
  )
  select jsonb_build_object(
    'total', coalesce(sum(data.total), 0), 'checked', coalesce(sum(data.checked), 0),
    'verified', coalesce(sum(data.verified), 0), 'corrections', coalesce(sum(data.corrections), 0),
    'datasets', coalesce(jsonb_agg((to_jsonb(data) - 'id' - 'public_results' - 'public_raw') || jsonb_build_object('releases',
      coalesce((select jsonb_agg(jsonb_build_object('version', r.version, 'created_at', r.created_at,
        'mode', r.metadata->>'mode', 'url', r.publication_url) order by r.created_at desc)
        from corpus.releases r where r.dataset_revision_id = data.id and r.published_at is not null
          and data.public_results and (r.metadata->>'mode' <> 'corpus' or data.public_raw)), '[]')
    ) order by data.slug, data.revision), '[]'),
    'leaderboard', coalesce((select jsonb_agg(to_jsonb(l) order by l.verified desc, l.display_name) from leaders l), '[]')
  ) from data
$$;

select corpus.restrict_rpcs();
