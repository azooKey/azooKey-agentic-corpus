-- Most page views are returning contributors whose GitHub name hasn't changed.
-- Avoid competing with claims and submissions for a write lock on their row.
create or replace function public.corpus_ensure_contributor(p_auth_user uuid, p_display_name text)
returns uuid language plpgsql security definer set search_path = pg_catalog as $$
declare
  contributor uuid;
begin
  select id into contributor from corpus.contributors
    where auth_user_id = p_auth_user and display_name = p_display_name;
  if found then return contributor; end if;
  insert into corpus.contributors (auth_user_id, display_name) values (p_auth_user, p_display_name)
    on conflict (auth_user_id) do update set display_name = excluded.display_name
    returning id into contributor;
  return contributor;
end;
$$;

create function corpus.personal_counts(owner_id uuid)
returns table(submitted bigint, verified bigint) language plpgsql stable set search_path = pg_catalog as $$
begin
  if not (select initialized from corpus.public_stats_backfill where singleton) then
    -- A fresh installation may serve requests before its first rollup is ready.
    return query select
      (select count(*) from corpus.annotations a where a.contributor_id = owner_id and a.invalidated_at is null),
      (select count(*) from corpus.annotations a join corpus.resolutions r on r.sample_id = a.sample_id
        join corpus.samples s on s.id = a.sample_id join corpus.dataset_revisions d on d.id = s.dataset_revision_id
        where a.contributor_id = owner_id and r.state = 'verified' and a.id = any(r.annotation_ids)
          and d.approved_at is not null and corpus.accepted_opinion(r, s, a.result));
    return;
  end if;

  -- In a single snapshot, replace the previously counted contribution for
  -- each dirty sample with its live value. Submissions and invalidations are
  -- immediately visible, including before the background job runs.
  return query
    with changes as (
      select p.participated as n, case when d.approved_at is not null then p.verified else 0 end as v
      from corpus.public_stats_contributor p join corpus.dataset_revisions d on d.id = p.dataset_id
      where p.contributor_id = owner_id
      union all
      select -old.participated, case when d.approved_at is not null then -old.verified else 0 end
      from corpus.public_stats_dirty q join corpus.public_stats_projected p using (sample_id)
      join corpus.dataset_revisions d on d.id = p.dataset_id cross join lateral unnest(p.contributors) old
      where old.contributor_id = owner_id
      union all
      select
        (select count(*) from corpus.annotations a where a.sample_id = q.sample_id
          and a.contributor_id = owner_id and a.invalidated_at is null),
        case when d.approved_at is not null and r.state = 'verified' then (
          select count(*) from corpus.annotations a where a.id = any(r.annotation_ids)
            and a.sample_id = q.sample_id and a.contributor_id = owner_id
            and corpus.accepted_opinion(r,s,a.result)
        ) else 0 end
      from corpus.public_stats_dirty q
      join corpus.samples s on s.id = q.sample_id join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      left join corpus.resolutions r on r.sample_id = q.sample_id
    )
    select coalesce(sum(n),0)::bigint, coalesce(sum(v),0)::bigint from changes;
end;
$$;

create or replace function public.corpus_stats_me(p_contributor uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select jsonb_build_object(
    'display_name', c.display_name, 'disabled', c.disabled_at is not null,
    'show_on_leaderboard', c.show_on_leaderboard,
    'submitted', totals.submitted, 'verified', totals.verified,
    'tokens', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'quota', t.quota,
      'issued_items', t.issued_items, 'expires_at', t.expires_at,
      'has_active_lease', corpus.token_has_active_lease(t.id, c.id)) order by t.created_at desc)
      from corpus.agent_tokens t where t.contributor_id = c.id and t.revoked_at is null and t.expires_at > now()), '[]'),
    'sessions', coalesce((select jsonb_agg(to_jsonb(session_summary) order by session_summary.created_at desc)
      from (select s.id, s.created_at, agent.harness,
        (select coalesce(sum(coalesce((sub.response->>'accepted')::integer, jsonb_array_length(sub.payload))), 0) from corpus.leases l
          join corpus.submissions sub on sub.lease_id = l.id where l.session_id = s.id) as submitted,
        exists (select 1 from corpus.leases l where l.session_id = s.id and l.state = 'active' and l.expires_at > now()) as active
        from corpus.sessions s join corpus.agent_tokens t on t.id = s.token_id
        join corpus.agents agent on agent.id = s.agent_id where t.contributor_id = c.id
        order by s.created_at desc, s.id limit 8) session_summary), '[]')
  ) from corpus.contributors c cross join lateral corpus.personal_counts(c.id) totals where c.id = p_contributor
$$;
