create or replace function public.corpus_stats_public() returns jsonb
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
  ), participation as (
    select a.contributor_id,
      count(*) filter (where a.work_item_id is not null and a.result->>'verdict' = 'correct') as unchanged,
      count(*) filter (where a.work_item_id is not null and a.result->>'verdict' = 'incorrect') as proposals
    from corpus.annotations a join corpus.samples s on s.id = a.sample_id
    join data d on d.id = s.dataset_revision_id
    where a.invalidated_at is null
    group by a.contributor_id
  ), leaders as (
    select coalesce(github.login, c.display_name) as display_name,
      github.login as github_login, github.provider_id as github_id, p.unchanged, p.proposals,
      coalesce(v.verified, 0) as verified, coalesce(v.corrections, 0) as corrections
    from corpus.contributors c join participation p on p.contributor_id = c.id
    left join verified v on v.contributor_id = c.id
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
    select a.created_at
    from corpus.annotations a join corpus.samples s on s.id = a.sample_id
    join data d on d.id = s.dataset_revision_id
    where a.invalidated_at is null and a.work_item_id is not null
      and a.created_at >= now() - interval '24 hours'
  ), active as (
    select count(distinct sess.agent_id) as count
    from corpus.leases lease join corpus.sessions sess on sess.id = lease.session_id
      join corpus.agent_tokens token on token.id = sess.token_id
    where lease.state = 'active' and lease.expires_at > now()
      and token.revoked_at is null and token.expires_at > now()
      and exists (
        select 1 from corpus.lease_items li join corpus.samples s on s.id = li.sample_id
        join data d on d.id = s.dataset_revision_id
        where li.lease_id = lease.id and not d.paused
      )
  ), buckets as (
    select generate_series(
      date_bin(interval '2 hours', now(), timestamp with time zone '2000-01-01 00:00:00+00') - interval '24 hours',
      now(), interval '2 hours'
    ) as starts_at
  ), activity as (
    select b.starts_at, count(r.created_at) as submitted
    from buckets b left join recent r
      on r.created_at >= b.starts_at and r.created_at < b.starts_at + interval '2 hours'
    group by b.starts_at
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
    'submitted_last_24h', (select count(*) from recent),
    'activity', coalesce((select jsonb_agg(to_jsonb(a) order by a.starts_at) from activity a), '[]'),
    'leaderboard', coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(l)) order by l.verified desc, l.display_name) from leaders l), '[]')
  ) from data
$$;

create or replace function public.corpus_corrections_me(p_contributor uuid, p_offset integer default 0) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  with proposals as (
    select a.id, a.created_at as submitted_at, d.name as dataset,
      case when s.source_group_id ~ '^https://[^[:space:]]+$' then s.source_group_id
        else d.source_url end as source_url,
      s.input->>'text' as text, s.input->>'reading' as before_reading,
      a.result->>'corrected_reading' as after_reading, a.result->>'reason' as reason,
      case
        when r.state is distinct from 'verified' then 'pending'
        when a.id = any(r.annotation_ids) and corpus.result_key(s.task_type, s.task_version, a.result) = r.result then 'accepted'
        else 'not_adopted'
      end as status
    from corpus.annotations a
      join corpus.samples s on s.id = a.sample_id
      join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      left join corpus.resolutions r on r.sample_id = s.id
    where a.contributor_id = p_contributor and a.invalidated_at is null
      and a.work_item_id is not null and a.result->>'verdict' = 'incorrect'
      and s.task_type = 'reading_review' and s.task_version = 1
      and d.approved_at is not null and d.allow_agent_input
    order by a.created_at desc, a.id desc
    limit 21 offset greatest(0, least(p_offset, 10000))
  ), page as (
    select * from proposals order by submitted_at desc, id desc limit 20
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(to_jsonb(p) order by p.submitted_at desc, p.id desc) from page p), '[]'),
    'has_more', (select count(*) > 20 from proposals)
  )
$$;

create or replace function corpus.lease_response(l corpus.leases, t corpus.agent_tokens) returns jsonb
language sql stable set search_path = pg_catalog as $$
  select jsonb_build_object('lease_id', l.id, 'task_type', l.task_type, 'task_version', l.task_version,
    'expires_at', l.expires_at, 'remaining_quota', t.quota - t.issued_items,
    'items', (
      select jsonb_agg(jsonb_build_object(
        'sample_id', s.id,
        'input', s.input,
        'source', jsonb_strip_nulls(jsonb_build_object(
          'dataset', d.name, 'dataset_url', d.source_url, 'reference', s.source_group_id,
          'license', d.license, 'attribution', d.attribution
        ))
      ) order by li.ordinal)
      from corpus.lease_items li join corpus.samples s on s.id = li.sample_id
      join corpus.dataset_revisions d on d.id = s.dataset_revision_id
      where li.lease_id = l.id
    ))
$$;
