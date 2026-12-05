begin;
set local lock_timeout = '2s';
-- Slot registration and cascading deletions serialize here. Completing or
-- leasing ordinary work need not wait on a table-wide work_items lock.
lock table corpus.claim_draw_slots in share row exclusive mode;
-- Deleted work otherwise leaves holes in the random draw range indefinitely.
-- RESTART (unlike setval) rolls back together with a failed rotation.
alter sequence corpus.ordinary_draw_number restart with 1;
alter sequence corpus.review_draw_number restart with 1;
delete from corpus.claim_draw_slots;
insert into corpus.claim_draw_slots(work_id, review, slot)
select id, round >= 2, corpus.next_draw_number(round >= 2) from corpus.work_items;
commit;
