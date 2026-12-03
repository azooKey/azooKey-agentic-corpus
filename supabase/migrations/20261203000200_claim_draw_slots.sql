-- Separate storage avoids rewriting or renumbering the live work queue.
create sequence corpus.ordinary_draw_number;
create sequence corpus.review_draw_number;
create table corpus.claim_draw_slots (
  work_id uuid primary key references corpus.work_items(id) on delete cascade,
  review boolean not null,
  slot bigint not null,
  unique (review, slot)
);

create function corpus.next_draw_number(review boolean) returns bigint
language sql volatile set search_path = pg_catalog as $$
  select nextval(case when review then 'corpus.review_draw_number'::regclass
                      else 'corpus.ordinary_draw_number'::regclass end)
$$;

create function corpus.register_claim_slot() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  insert into corpus.claim_draw_slots (work_id, review, slot)
  values (new.id, new.round >= 2, corpus.next_draw_number(new.round >= 2))
  on conflict (work_id) do update set review = excluded.review, slot = excluded.slot;
  return new;
end;
$$;
create trigger register_claim_slot after insert on corpus.work_items
  for each row execute function corpus.register_claim_slot();
create trigger change_claim_slot after update of round on corpus.work_items
  for each row when ((old.round >= 2) <> (new.round >= 2)) execute function corpus.register_claim_slot();
