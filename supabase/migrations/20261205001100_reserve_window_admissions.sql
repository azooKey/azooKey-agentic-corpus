alter table corpus.window_head add column reserved_admissions integer not null default 0
  check (reserved_admissions between 0 and remaining);

create or replace function public.corpus_window_import(p_digest text,p_dataset uuid,p_samples jsonb) returns jsonb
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
  update corpus.window_head set remaining = remaining - n, reserved_admissions = greatest(0, reserved_admissions - n) where singleton;
  return imported;
end;
$$;
