do $$
declare
  d corpus.dataset_revisions;
begin
  select * into d from corpus.dataset_revisions
  where slug = 'real-persona-chat' and revision = 'v1.0.0-28d0b6b-readings-v1'
  for update;
  if not found then return; end if;
  if d.approved_at is null or d.license <> 'CC-BY-SA-4.0'
    or d.source_url is distinct from 'https://github.com/nu-dialogue/real-persona-chat/tree/28d0b6b3865b29cabc26c230a2db37cdf315e937' then
    raise exception 'RealPersonaChat correction publication requires the approved CC BY-SA 4.0 source revision';
  end if;

  perform public.corpus_dataset_policy(d.id, jsonb_build_object(
    'approved', true, 'paused', d.paused, 'allow_agent_input', d.allow_agent_input,
    'allow_raw_export', true, 'allow_result_export', true, 'allow_training', d.allow_training,
    'policy_note', d.policy_note
  ));

  -- The public terms disclose pre-verification publication under CC BY-SA 4.0.
  insert into corpus.pending_correction_publication (dataset_revision_id, terms_versions)
  values (d.id, array['public-2026-11-28-pending-wikipedia'])
  on conflict (dataset_revision_id) do nothing;
end;
$$;
