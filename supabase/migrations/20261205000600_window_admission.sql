alter function public.corpus_import(uuid,jsonb) set schema corpus;
revoke all on function corpus.corpus_import(uuid,jsonb) from service_role;

create function public.corpus_import(p_dataset uuid, p_samples jsonb, p_window text default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
begin
  lock table corpus.window_head in share mode;
  if exists(select from corpus.window_head) and exists (
    select from jsonb_array_elements(p_samples) item where coalesce(item->>'pool','') not in ('gold','holdout')
  ) then perform corpus.fail('WINDOW_REQUIRED'); end if;
  -- The operator checks evaluation keys against this immutable archive offline.
  -- Holding the head lock ensures a new retirement cannot invalidate that check.
  if (select digest from corpus.window_head where singleton) is distinct from p_window then
    perform corpus.fail('IMPORT_ARCHIVE_REQUIRED');
  end if;
  return corpus.corpus_import(p_dataset,p_samples);
end;
$$;

create function public.corpus_window_import(p_digest text,p_dataset uuid,p_samples jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  head corpus.window_head;
  was_paused boolean;
  imported jsonb;
  n integer;
begin
  select * into head from corpus.window_head where singleton for update;
  if not found or p_digest is distinct from head.digest then perform corpus.fail('STALE_WINDOW'); end if;
  if exists(select from jsonb_array_elements(p_samples) item
      where item->>'pool' not in ('random','priority')) then perform corpus.fail('INVALID_POOL'); end if;
  select paused into strict was_paused from corpus.dataset_revisions where id = p_dataset for update;
  -- The existing importer requires a pause. Both writes are in this transaction.
  -- Claims see the original policy before and after the dataset lock is held.
  if not was_paused then update corpus.dataset_revisions set paused = true where id = p_dataset; end if;
  imported := corpus.corpus_import(p_dataset,p_samples);
  n := (imported->>'inserted')::integer;
  if n > head.remaining then perform corpus.fail('WINDOW_FULL'); end if;
  if not was_paused then update corpus.dataset_revisions set paused = false where id = p_dataset; end if;
  update corpus.window_head set remaining = remaining - n where singleton;
  return imported;
end;
$$;
revoke all on function public.corpus_import(uuid,jsonb,text), public.corpus_window_import(text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.corpus_import(uuid,jsonb,text), public.corpus_window_import(text,uuid,jsonb) to service_role;
