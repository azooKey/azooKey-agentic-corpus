alter table corpus.agent_tokens
  drop constraint agent_tokens_quota_check,
  add constraint agent_tokens_quota_check check (quota between 1 and 100000);
