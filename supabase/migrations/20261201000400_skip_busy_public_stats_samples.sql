create or replace function corpus.apply_public_stats_batch(p_limit integer) returns integer
language sql set search_path = pg_catalog as $$
  with picked as materialized (
    select sample_id, generation from corpus.public_stats_dirty order by generation limit p_limit
  ), current_rows as materialized (
    select s.id as sample_id, s.dataset_revision_id as dataset_id,
      case when s.pool in ('priority', 'random') and cardinality(r.annotation_ids) > 0 then 1 else 0 end as checked,
      case when s.pool in ('priority', 'random') and r.state = 'verified' then 1 else 0 end as verified,
      case when s.pool in ('priority', 'random') and r.state = 'verified'
        and r.result->>'verdict' = 'incorrect' then 1 else 0 end as corrections,
      array(
        select row(contributor_id, sum(participated), sum(unchanged), sum(proposals), sum(verified), sum(corrections))
          ::corpus.public_contribution_counts
        from (
          select a.contributor_id, count(*) as participated,
            count(*) filter (where a.work_item_id is not null and a.result->>'verdict' = 'correct') as unchanged,
            count(*) filter (where a.work_item_id is not null and corpus.reading_opinion(a.result)->>'verdict' = 'incorrect') as proposals,
            0 as verified, 0 as corrections
          from corpus.annotations a where a.sample_id = s.id and a.invalidated_at is null
          group by a.contributor_id
          union all
          select a.contributor_id, 0, 0, 0, count(*),
            count(a.id) filter (where r.result->>'verdict' = 'incorrect')
          from corpus.annotations a
          where a.id = any(r.annotation_ids) and a.sample_id = s.id
            and case when r.state = 'verified' then corpus.accepted_opinion(r, s, a.result) else false end
          group by a.contributor_id
        ) credits group by contributor_id order by contributor_id
      ) as contributors,
      array(
        select row(date_trunc('minute', a.created_at), count(*))::corpus.public_activity_counts
        from corpus.annotations a where a.sample_id = s.id and a.invalidated_at is null and a.work_item_id is not null
          and a.created_at >= date_trunc('minute', now() - interval '3 days')
        group by date_trunc('minute', a.created_at) order by 1
      ) as activity
    from picked p
    cross join lateral (select * from corpus.samples where id = p.sample_id limit 1) s
    left join lateral (select * from corpus.resolutions where sample_id = s.id limit 1) r on true
  ), new_facts as materialized (
    select * from current_rows where checked <> 0 or verified <> 0
      or cardinality(contributors) <> 0 or cardinality(activity) <> 0
  ), changes as materialized (
    select old.dataset_id, old.checked, old.verified, old.corrections, old.contributors, old.activity, -1 as sign
    from picked p join corpus.public_stats_projected old using (sample_id)
    union all
    select dataset_id, checked, verified, corrections, contributors, activity, 1 from new_facts
  ), apply_datasets as (
    insert into corpus.public_stats_dataset as totals (dataset_id, checked, verified, corrections)
    select dataset_id, sum(sign * checked), sum(sign * verified), sum(sign * corrections)
    from changes group by dataset_id
    having sum(sign * checked) <> 0 or sum(sign * verified) <> 0 or sum(sign * corrections) <> 0
    on conflict (dataset_id) do update set checked = totals.checked + excluded.checked,
      verified = totals.verified + excluded.verified, corrections = totals.corrections + excluded.corrections
  ), apply_contributors as (
    insert into corpus.public_stats_contributor as totals
      (contributor_id, dataset_id, participated, unchanged, proposals, verified, corrections)
    select c.contributor_id, d.dataset_id, sum(d.sign * c.participated), sum(d.sign * c.unchanged),
      sum(d.sign * c.proposals), sum(d.sign * c.verified), sum(d.sign * c.corrections)
    from changes d cross join lateral unnest(d.contributors) c group by c.contributor_id, d.dataset_id
    having sum(d.sign * c.participated) <> 0 or sum(d.sign * c.unchanged) <> 0 or sum(d.sign * c.proposals) <> 0
      or sum(d.sign * c.verified) <> 0 or sum(d.sign * c.corrections) <> 0
    on conflict (contributor_id, dataset_id) do update set participated = totals.participated + excluded.participated,
      unchanged = totals.unchanged + excluded.unchanged, proposals = totals.proposals + excluded.proposals,
      verified = totals.verified + excluded.verified, corrections = totals.corrections + excluded.corrections
  ), apply_activity as (
    insert into corpus.public_stats_activity as totals (minute, dataset_id, submitted)
    select a.minute, d.dataset_id, sum(d.sign * a.submitted)
    from changes d cross join lateral unnest(d.activity) a
    where a.minute >= date_trunc('minute', now() - interval '3 days')
    group by a.minute, d.dataset_id having sum(d.sign * a.submitted) <> 0
    on conflict (minute, dataset_id) do update set submitted = totals.submitted + excluded.submitted
  ), save_facts as (
    insert into corpus.public_stats_projected as old
      (sample_id, dataset_id, checked, verified, corrections, contributors, activity)
    select * from new_facts
    on conflict (sample_id) do update set dataset_id = excluded.dataset_id, checked = excluded.checked,
      verified = excluded.verified, corrections = excluded.corrections,
      contributors = excluded.contributors, activity = excluded.activity
    where (old.dataset_id, old.checked, old.verified, old.corrections, old.contributors, old.activity)
      is distinct from (excluded.dataset_id, excluded.checked, excluded.verified, excluded.corrections,
        excluded.contributors, excluded.activity)
  ), remove_facts as (
    delete from corpus.public_stats_projected old using picked p
    where old.sample_id = p.sample_id and not exists (select 1 from new_facts n where n.sample_id = p.sample_id)
  ), unchanged as materialized (
    -- A writer may have locked or replaced a dirty generation while we read
    -- its source rows. Leave it queued without waiting for its transaction.
    select current.sample_id from corpus.public_stats_dirty current join picked p
      on current.sample_id = p.sample_id and current.generation = p.generation
    for update of current skip locked
  ), acknowledge as (
    delete from corpus.public_stats_dirty current using unchanged
    where current.sample_id = unchanged.sample_id
  )
  select count(*)::integer from picked
$$;
