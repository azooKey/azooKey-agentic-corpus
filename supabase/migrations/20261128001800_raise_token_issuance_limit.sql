create or replace function public.corpus_token_create(p_contributor uuid, p_hash text, p_quota integer, p_terms_version text)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens;
  available_at timestamptz;
begin
  perform corpus.assert_contributor(p_contributor);
  if exists (select 1 from corpus.agent_tokens where contributor_id = p_contributor
    and revoked_at is null and expires_at > clock_timestamp()) then
    perform corpus.fail('ACTIVE_TOKEN');
  end if;
  -- Issuance and reissuance share a rolling 24-hour limit for each contributor.
  select created_at + interval '24 hours' into available_at
  from corpus.agent_tokens
  where contributor_id = p_contributor and created_at > now() - interval '24 hours'
  order by created_at desc
  limit 1 offset 9;
  if available_at is not null then
    raise exception using errcode = 'P0001', message = 'TOKEN_ISSUANCE_LIMIT',
      detail = to_char(available_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  end if;
  insert into corpus.agent_tokens (contributor_id, secret_hash, quota, terms_version, expires_at)
    values (p_contributor, p_hash, p_quota, p_terms_version, now() + interval '24 hours') returning * into t;
  return jsonb_build_object('id', t.id, 'quota', t.quota, 'issued_items', t.issued_items, 'expires_at', t.expires_at);
end;
$$;
