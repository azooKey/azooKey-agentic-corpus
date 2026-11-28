create or replace function public.corpus_token_create(p_contributor uuid, p_hash text, p_quota integer, p_terms_version text)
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
    values (p_contributor, p_hash, p_quota, p_terms_version, now() + interval '24 hours') returning * into t;
  return jsonb_build_object('id', t.id, 'quota', t.quota, 'issued_items', t.issued_items, 'expires_at', t.expires_at);
end;
$$;
