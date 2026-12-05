create or replace function public.corpus_submit(p_hash text, p_lease uuid, p_submission uuid, p_results jsonb,
  p_task_type text, p_task_version integer) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  t corpus.agent_tokens := corpus.assert_token(p_hash);
  l corpus.leases;
  sent corpus.submissions;
  li corpus.lease_items;
  sample corpus.samples;
  item jsonb;
  is_gold_correct boolean;
  response jsonb;
begin
  -- An accepted submission and its response survive retirement. Authorize the
  -- replay against its immutable lease identity without locking that lease.
  select sub.* into sent from corpus.submissions sub
    join corpus.leases leased on leased.id = sub.lease_id
    join corpus.sessions sess on sess.id = leased.session_id
    where sub.id = p_submission and leased.id = p_lease and sess.token_id = t.id;
  if found then
    select * into strict l from corpus.leases where id = sent.lease_id;
    if (l.task_type, l.task_version) is distinct from (p_task_type, p_task_version) then
      perform corpus.fail('TASK_VERSION_MISMATCH');
    end if;
    if sent.payload is distinct from p_results then perform corpus.fail('REQUEST_CONFLICT'); end if;
    return sent.response;
  end if;
  -- A concurrent first submission can have committed while we waited here.
  l := corpus.assert_lease(t.id, p_lease);
  if l.task_type <> p_task_type or l.task_version <> p_task_version then
    perform corpus.fail('TASK_VERSION_MISMATCH');
  end if;
  select * into sent from corpus.submissions where id = p_submission;
  if found then
    if sent.lease_id <> l.id or sent.payload is distinct from p_results then perform corpus.fail('REQUEST_CONFLICT'); end if;
    return sent.response;
  end if;
  if l.state <> 'active' or l.expires_at <= clock_timestamp() then perform corpus.fail('LEASE_INACTIVE'); end if;
  perform corpus.assert_lease_policy(l.id);
  if jsonb_array_length(p_results) not between 1 and 50 or exists (
    select 1 from jsonb_array_elements(p_results) j group by j->>'sample_id' having count(*) > 1
  ) then perform corpus.fail('INVALID_RESULTS'); end if;

  response := jsonb_build_object('accepted', jsonb_array_length(p_results), 'rejected', 0,
    'remaining_quota', t.quota - t.issued_items, 'status', 'pending_verification');
  insert into corpus.submissions (id, lease_id, payload, response)
    values (p_submission, l.id, p_results, response) on conflict (id) do nothing;
  if not found then perform corpus.fail('REQUEST_CONFLICT'); end if;
  for item in select value from jsonb_array_elements(p_results) order by value->>'sample_id' loop
    select * into li from corpus.lease_items
      where lease_id = l.id and sample_id = (item->>'sample_id')::uuid;
    if not found then perform corpus.fail('SAMPLE_NOT_IN_LEASE'); end if;
    select * into sample from corpus.samples where id = li.sample_id;
    is_gold_correct := null;
    if li.work_item_id is null then
      select exists (
        select 1 from corpus.gold_answers g, jsonb_array_elements(g.accepted_results) answer
        where g.sample_id = sample.id
          and corpus.result_key(l.task_type, l.task_version, answer)
            = corpus.result_key(l.task_type, l.task_version, item->'result')
      ) into is_gold_correct;
    else
      update corpus.work_items set completed_by = t.contributor_id
        where id = li.work_item_id and lease_id = l.id and completed_by is null;
      if not found then perform corpus.fail('LEASE_INACTIVE'); end if;
    end if;
    insert into corpus.annotations (submission_id, sample_id, work_item_id, contributor_id, result, gold_correct)
      values (p_submission, sample.id, li.work_item_id, t.contributor_id, item->'result', is_gold_correct);
    if li.work_item_id is not null then
      perform corpus.process_annotation(sample, li.work_item_id, item->'result');
    end if;
  end loop;
  update corpus.leases set state = 'submitted' where id = l.id;
  return response;
end;
$$;
