import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'

const supported = [{ task_type: 'reading_review', version: 1 }]
const approved = {
  approved: true, paused: false, allow_agent_input: true, allow_raw_export: true,
  allow_result_export: true, allow_training: true, policy_note: 'fixture',
}

type Database = Awaited<ReturnType<typeof database>>
type Lease = {
  status?: string; lease_id: string; task_type: string; task_version: number;
  items: { sample_id: string; input: { text: string; candidates?: Record<string, { verdict: string; corrected_reading?: string }> }; source: { dataset: string; reference?: string; license: string } }[]; remaining_quota: number;
}
type Person = Awaited<ReturnType<typeof participant>>

async function database(beforeMigration?: string) {
  const pg = new PGlite()
  await pg.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create table auth.users (id uuid primary key);
    create table auth.identities (id uuid primary key, user_id uuid not null, provider text not null,
      provider_id text not null, identity_data jsonb not null, last_sign_in_at timestamptz);
  `)
  for (const filename of (await readdir('supabase/migrations')).sort()) {
    if (filename === beforeMigration) break
    await pg.exec(await readFile(`supabase/migrations/${filename}`, 'utf8'))
  }
  async function rpc<T>(name: string, ...args: unknown[]) {
    const variables = args.map((_, index) => '$' + (index + 1)).join(', ')
    // Node's PostgREST client sends JSON arrays as JSON, not PostgreSQL array literals.
    const parameters = args.map(arg => Array.isArray(arg) ? JSON.stringify(arg) : arg)
    return (await pg.query<{ result: T }>(`select public.corpus_${name}(${variables}) as result`, parameters)).rows[0].result
  }
  const dataset = await rpc<{ id: string }>('dataset_register', JSON.parse(await readFile('fixtures/dataset.json', 'utf8')))
  return { pg, rpc, dataset: dataset.id }
}

async function participant(db: Database, name: string, quota: number, definition = supported) {
  const authId = randomUUID()
  await db.pg.query('insert into auth.users values ($1)', [authId])
  const id = await db.rpc<string>('ensure_contributor', authId, name)
  const hash = (name[0].charCodeAt(0) % 16).toString(16).repeat(64)
  const token = await db.rpc<{ id: string }>('token_create', id, hash, quota, 'test')
  await db.pg.query('update corpus.agent_tokens set gold_offset = 0 where id = $1', [token.id])
  const request = randomUUID()
  const session = await db.rpc<{ session_id: string }>('create_session', hash, request, 'test-harness', '', '', definition)
  return { id, authId, hash, token: token.id, session: session.session_id, request }
}

async function claim(db: Database, person: Person, maxItems = 1, request = randomUUID()) {
  return db.rpc<Lease>('claim', person.hash, person.session, request, maxItems)
}

function resultsFor(lease: Lease, result: unknown) {
  return lease.items.map(item => ({ sample_id: item.sample_id, result }))
}

function submit(db: Database, person: Person, lease: Lease, id: string, results: unknown) {
  return db.rpc<{ accepted: number }>('submit', person.hash, lease.lease_id, id,
    results, lease.task_type, lease.task_version)
}

async function fixtureRows() {
  return (await readFile('fixtures/samples.jsonl', 'utf8')).trim().split('\n')
    .map(line => ({ priority: 0, pool: 'priority', ...JSON.parse(line) }))
}

async function refreshPublicStats<T>(db: Database) {
  await db.pg.query('select corpus.refresh_public_stats_projection(100, 100)')
  return (await db.rpc<{ stats: T }>('stats_public_cached')).stats
}

test('license gate, independent verification, idempotency, releases and invalidation', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  await pg.exec('set role anon')
  await assert.rejects(rpc('stats_public_cached'), /permission denied/)
  await assert.rejects(rpc('reading_export_page', 'synthetic-dialogue', 'local-v1', null), /permission denied/)
  await assert.rejects(rpc('corrections_me', randomUUID(), 0), /permission denied/)
  await assert.rejects(pg.query('select * from corpus.samples'), /permission denied/)
  await pg.exec('reset role; set role service_role')
  const snapshot = await rpc<{ stats: { activity: unknown[]; activity_as_of: string } }>('stats_public_cached')
  const { activity_as_of, ...empty } = snapshot.stats
  assert.ok(Date.parse(activity_as_of))
  assert.deepEqual({ ...empty, activity: empty.activity.length }, {
    total: 0, checked: 0, datasets: [], verified: 0, corrections: 0, leaderboard: [],
    active_agents: 0, submitted_last_24h: 0, activity: 13,
  })
  await pg.exec('reset role')
  const rows = await fixtureRows()
  const [target, ...remaining] = rows
  assert.deepEqual(await rpc('import', dataset, [target]), { inserted: 1, unchanged: 0 })
  assert.deepEqual(await rpc('import', dataset, [target]), { inserted: 0, unchanged: 1 })
  await assert.rejects(rpc('import', dataset, [{ ...rows[0], priority: 1 }]), /IMPORT_CONFLICT/)

  const first = await participant(db, 'alice', 2)
  const independent = await participant(db, 'bob', 10)
  await assert.rejects(rpc('token_create', first.id, 'f'.repeat(64), 1, 'test'), /ACTIVE_TOKEN/)
  assert.equal(await rpc('ensure_contributor', (await pg.query<{ auth_user_id: string }>(
    'select auth_user_id from corpus.contributors where id = $1', [first.id])).rows[0].auth_user_id, 'alice'), first.id)
  assert.equal((await claim(db, first)).status, 'no_tasks')
  await assert.rejects(rpc('release_create', dataset, 'unapproved', 'diff'), /EXPORT_NOT_ALLOWED/)
  await rpc('dataset_policy', dataset, { ...approved, allow_raw_export: false })
  await assert.rejects(rpc('import', dataset, rows), /PAUSE_REQUIRED/)
  const request = randomUUID()
  const lease = await claim(db, first, 1, request)
  assert.equal(lease.items[0].input.text, 'じゃあ日本橋にしよっか')
  assert.equal(lease.items[0].source.reference, 'dialogue-a')
  assert.equal(lease.items[0].source.license, 'CC0-1.0')
  assert.equal(lease.task_type, 'reading_review')
  assert.equal(lease.task_version, 1)
  assert.equal(lease.remaining_quota, 1)
  assert.equal((await refreshPublicStats<{ active_agents: number }>(db)).active_agents, 1)
  assert.deepEqual(await claim(db, first, 1, request), lease)
  await assert.rejects(claim(db, first), /ACTIVE_LEASE/)
  await assert.rejects(submit(db, independent, lease, randomUUID(), []), /LEASE_NOT_FOUND/)
  const uniqueId = randomUUID()
  await assert.rejects(
    submit(db, first, lease, uniqueId, [{ sample_id: randomUUID(), result: { verdict: 'correct' } }]),
    /SAMPLE_NOT_IN_LEASE/,
  )
  await assert.rejects(rpc('submit', first.hash, lease.lease_id, uniqueId, [], 'reading_review', 2), /TASK_VERSION_MISMATCH/)

  const correction = { verdict: 'incorrect', corrected_reading: 'ジャアニッポンバシニシヨッカ' }
  const accepted = resultsFor(lease, correction)
  assert.equal((await submit(db, first, lease, uniqueId, accepted)).accepted, 1)
  type CorrectionList = { items: { status: string; before_reading: string; after_reading: string }[]; has_more: boolean }
  assert.deepEqual(await rpc<CorrectionList>('corrections_me', independent.id, 0), { items: [], has_more: false })
  const listed = await rpc<CorrectionList>('corrections_me', first.id, 0)
  assert.equal(listed.items[0].status, 'pending')
  assert.equal(listed.items[0].before_reading, 'ジャアニホンバシニシヨッカ')
  assert.equal(listed.items[0].after_reading, correction.corrected_reading)
  await rpc('update_profile', first.id, true)
  type PublicActivity = { active_agents: number; submitted_last_24h: number;
    leaderboard: { display_name: string; unchanged: number; proposals: number; verified: number; corrections: number }[];
    activity: { submitted: number }[] }
  const publicActivity = await refreshPublicStats<PublicActivity>(db)
  assert.equal(publicActivity.active_agents, 0)
  assert.equal(publicActivity.submitted_last_24h, 1)
  assert.equal(publicActivity.activity.reduce((sum, bucket) => sum + bucket.submitted, 0), 1)
  assert.deepEqual(publicActivity.leaderboard, [{ display_name: 'alice', unchanged: 0, proposals: 1, verified: 0, corrections: 0 }])
  await rpc('update_profile', first.id, false)
  assert.deepEqual((await refreshPublicStats<PublicActivity>(db)).leaderboard, [])
  assert.deepEqual(await submit(db, first, lease, uniqueId, accepted),
    { accepted: 1, rejected: 0, remaining_quota: 1, status: 'pending_verification' })
  await assert.rejects(submit(db, first, lease, uniqueId, resultsFor(lease, { verdict: 'correct' })), /REQUEST_CONFLICT/)
  await assert.rejects(submit(db, independent, lease, uniqueId, accepted), /LEASE_NOT_FOUND/)
  await assert.rejects(rpc('submit', first.hash, lease.lease_id, uniqueId, accepted, 'reading_review', 2), /TASK_VERSION_MISMATCH/)
  const verification = await claim(db, independent)
  assert.equal(verification.items[0].sample_id, lease.items[0].sample_id)
  await submit(db, independent, verification, randomUUID(), resultsFor(verification, correction))

  await rpc('dataset_policy', dataset, { ...approved, paused: true, allow_raw_export: false })
  assert.deepEqual(await rpc('import', dataset, remaining), { inserted: 6, unchanged: 0 })
  await rpc('dataset_policy', dataset, { ...approved, allow_raw_export: false })
  const next = await claim(db, first)
  assert.notEqual(next.items[0].sample_id, lease.items[0].sample_id)
  await rpc('release', first.hash, next.lease_id)
  assert.equal((await claim(db, first)).status, 'quota_exhausted')

  assert.equal((await refreshPublicStats<{ verified: number }>(db)).verified, 1)
  assert.deepEqual(await rpc('review_queue', dataset, 100), [])
  assert.deepEqual((await rpc<{ reviews: unknown[] }>('inspect', lease.items[0].sample_id)).reviews, [])
  await rpc('update_profile', first.id, true)
  const stats = await refreshPublicStats<PublicActivity & { total: number; verified: number; corrections: number }>(db)
  assert.deepEqual([stats.total, stats.verified, stats.corrections], [5, 1, 1])
  assert.deepEqual(stats.leaderboard[0], { display_name: 'alice', unchanged: 0, proposals: 1, verified: 1, corrections: 1 })
  await pg.query(
    "insert into auth.identities values (gen_random_uuid(), $1, 'github', '1432', $2, now())",
    [first.authId, { preferred_username: 'alice-github' }],
  )
  const linked = await refreshPublicStats<PublicActivity>(db)
  assert.deepEqual(linked.leaderboard[0], { display_name: 'alice-github', github_login: 'alice-github',
    github_id: '1432', unchanged: 0, proposals: 1, verified: 1, corrections: 1 })
  assert.equal((await rpc<{ verified: number }>('stats_me', first.id)).verified, 1)
  assert.equal((await rpc<CorrectionList>('corrections_me', first.id, 0)).items[0].status, 'accepted')

  await assert.rejects(rpc('release_create', dataset, 'no-raw', 'corpus'), /EXPORT_NOT_ALLOWED/)
  const manifest = await rpc<{ rows: number }>('release_create', dataset, 'v1', 'diff')
  assert.equal(manifest.rows, 1)
  const output = await rpc<{ row_data: Record<string, unknown> }[]>('release_page', dataset, 'v1', 0)
  assert.equal(output[0].row_data.reading, correction.corrected_reading)
  assert.equal(output[0].row_data.text, undefined)
  await rpc('release_publish', dataset, 'v1', 'https://huggingface.co/datasets/example/corpus')
  const published = await refreshPublicStats<{ datasets: { releases: { version: string }[] }[] }>(db)
  assert.equal(published.datasets[0].releases[0].version, 'v1')

  assert.deepEqual(await rpc('disable_contributor', first.id, 'test rollback'), { invalidated: 1, recomputed: 1 })
  assert.equal((await refreshPublicStats<{ verified: number }>(db)).verified, 0)
  assert.equal((await rpc<{ rows: number }>('release_create', dataset, 'v2', 'diff')).rows, 0)
  assert.deepEqual(await rpc('release_create', dataset, 'v1', 'diff'), manifest)
  assert.deepEqual(await rpc('release_page', dataset, 'v1', 0), output)
  await assert.rejects(claim(db, first), /CONTRIBUTOR_DISABLED/)
})

test('heartbeat, return, expiry, hidden gold and independent holdout', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  await rpc('import', dataset, await fixtureRows())
  await rpc('dataset_policy', dataset, approved)
  const first = await participant(db, 'charlie', 20)
  const second = await participant(db, 'diego', 20)
  const batch = await claim(db, first, 10)
  assert.equal(batch.items.length, 6)
  assert.ok(batch.items.some(item => item.input.text === '明日も晴れるといいね'))
  assert.ok(batch.items.every(item => !item.input.text.includes('生八つ橋')))
  assert.ok(batch.items.every(item => !('gold_results' in item) && !('gold_results' in item.input)))
  const later = await rpc<{ expires_at: string }>('heartbeat', first.hash, batch.lease_id)
  assert.ok(Date.parse(later.expires_at) > Date.now())
  const gold = batch.items.find(item => item.input.text === '明日も晴れるといいね')!
  await submit(db, first, batch, randomUUID(), [{ sample_id: gold.sample_id, result: { verdict: 'correct' } }])
  const score = await rpc<{ gold_seen: number; gold_correct: number }[]>('reputation', first.id)
  assert.deepEqual([score[0].gold_seen, score[0].gold_correct], [1, 1])
  assert.equal((await refreshPublicStats<{ checked: number }>(db)).checked, 0)
  const holdout = await rpc<{ accepted_results?: unknown }[]>('holdout', dataset, false)
  assert.equal(holdout.length, 1)
  assert.equal(holdout[0].accepted_results, undefined)

  await rpc('update_profile', first.id, true)
  type Listed = { display_name: string; unchanged: number; proposals: number; verified: number; corrections: number }
  assert.deepEqual((await refreshPublicStats<{ leaderboard: Listed[] }>(db)).leaderboard, [
    { display_name: 'charlie', unchanged: 0, proposals: 0, verified: 0, corrections: 0 },
  ])
  const checked = await claim(db, first)
  await submit(db, first, checked, randomUUID(), resultsFor(checked, { verdict: 'correct' }))
  const submitted = await refreshPublicStats<{ leaderboard: Listed[]; checked: number }>(db)
  assert.equal(submitted.checked, 1)
  assert.deepEqual(submitted.leaderboard, [
    { display_name: 'charlie', unchanged: 1, proposals: 0, verified: 0, corrections: 0 },
  ])

  const abandoned = await claim(db, first)
  assert.ok(batch.items.some(item => item.sample_id === abandoned.items[0].sample_id))
  await pg.query("update corpus.leases set expires_at = now() - interval '1 minute' where id = $1", [abandoned.lease_id])
  await assert.rejects(rpc('heartbeat', first.hash, abandoned.lease_id), /LEASE_INACTIVE/)
  const returned = await claim(db, second, 20)
  assert.ok(returned.items.some(item => item.sample_id === abandoned.items[0].sample_id))
  await assert.rejects(submit(db, first, abandoned, randomUUID(), resultsFor(abandoned, { verdict: 'correct' })), /LEASE_INACTIVE/)
  await rpc('dataset_policy', dataset, { ...approved, paused: true })
  await assert.rejects(submit(db, second, returned, randomUUID(), resultsFor(returned, { verdict: 'correct' })), /DATASET_UNAVAILABLE/)
  await rpc('token_revoke', second.id, second.token)
  await assert.rejects(claim(db, second), /INVALID_TOKEN/)
})

test('an ordinary lease draws across datasets and checks every dataset policy', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { rpc, dataset } = db
  const { id: additional } = await rpc<{ id: string }>('dataset_register', {
    ...JSON.parse(await readFile('fixtures/dataset.json', 'utf8')), slug: 'other-dialogue',
    name: 'Other dialogue', license: 'CC-BY-SA-4.0',
  })
  const [first, second, third] = await fixtureRows()
  await rpc('import', dataset, [{ ...first, priority: 100 }])
  await rpc('import', additional, [second, third])
  await rpc('dataset_policy', dataset, approved)
  await rpc('dataset_policy', additional, approved)
  const person = await participant(db, 'alice', 10)
  const request = randomUUID()
  const lease = await claim(db, person, 3, request)
  assert.deepEqual(lease.items.map(item => item.source.license).sort(), ['CC-BY-SA-4.0', 'CC-BY-SA-4.0', 'CC0-1.0'])
  assert.deepEqual(await claim(db, person, 3, request), lease)

  // Pause the dataset absent from the lease's first item.
  const firstIsFixture = lease.items[0].source.license === 'CC0-1.0'
  await rpc('dataset_policy', firstIsFixture ? additional : dataset, { ...approved, paused: true })
  await assert.rejects(claim(db, person, 3, request), /DATASET_UNAVAILABLE/)
  await assert.rejects(submit(db, person, lease, randomUUID(), resultsFor(lease, { verdict: 'correct' })), /DATASET_UNAVAILABLE/)
  await rpc('release', person.hash, lease.lease_id)
  const remaining = await claim(db, person, 3)
  assert.deepEqual(remaining.items.map(item => item.source.license),
    firstIsFixture ? ['CC0-1.0'] : ['CC-BY-SA-4.0', 'CC-BY-SA-4.0'])
})

test('numbered draws cover old and new work and find the final item across gaps', async t => {
  const setup = '20261203000200_claim_draw_slots.sql'
  const activate = '20261203000300_sample_claim_slots.sql'
  const db = await database(setup)
  t.after(() => db.pg.close())
  const { pg, dataset, rpc } = db
  const [template] = await fixtureRows()
  const rows = Array.from({ length: 180 }, (_, i) => ({ ...template, source_id: String(i) }))
  await rpc('import', dataset, rows.slice(0, 90))
  await pg.exec(await readFile('supabase/migrations/' + setup, 'utf8'))
  await rpc('import', dataset, rows.slice(90, 170))
  await pg.exec(await readFile('supabase/migrations/' + activate, 'utf8'))
  await rpc('import', dataset, rows.slice(170))
  await rpc('dataset_policy', dataset, approved)
  assert.equal((await pg.query<{ n: number }>('select count(*)::int as n from corpus.claim_draw_slots')).rows[0].n, 180)
  const person = await participant(db, 'alex', 100)
  const lease = await claim(db, person, 20)
  assert.equal(new Set(lease.items.map(item => item.sample_id)).size, 20)
  await rpc('release', person.hash, lease.lease_id)

  // Make the sole remaining candidate impossible to find with this seeded draw.
  const last = (await pg.query<{ id: string; sample_id: string }>(
    'select id, sample_id from corpus.work_items order by id limit 1')).rows[0]
  await pg.query('update corpus.work_items set completed_by = $1 where id <> $2', [person.id, last.id])
  await pg.query('update corpus.claim_draw_slots set slot = 1000000000 where work_id = $1', [last.id])
  await pg.query('select setseed(0.125)')
  const sparse = await claim(db, person, 20)
  assert.deepEqual(sparse.items.map(item => item.sample_id), [last.sample_id])
  const other = await participant(db, 'ben', 50)
  assert.equal((await claim(db, other, 20)).status, 'no_tasks')
})

test('bounded claims return partial work, retry on an inconclusive miss, and stop on proven exhaustion', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const [template] = await fixtureRows()
  const rows = Array.from({ length: 180 }, (_, i) => ({ ...template, source_id: String(i) }))
  await rpc('import', dataset, rows.slice(0, 90))
  await rpc('import', dataset, rows.slice(90))
  await rpc('dataset_policy', dataset, approved)
  const person = await participant(db, 'alice', 100)
  await pg.exec("insert into corpus.task_definitions (task_type, version) values ('future_task', 1)")
  const incompatible = await participant(db, 'bob', 100, [{ task_type: 'future_task', version: 1 }])
  // Force the historical slot draw to miss. The open-work index supplies
  // at most a bounded window even when every item is ineligible for this user.
  await pg.exec(`create or replace function corpus.draw_claim_ids(review boolean, high_slot bigint, draws integer)
    returns uuid[] language sql volatile as $$ select '{}'::uuid[] $$`)
  assert.equal((await claim(db, incompatible, 20)).status, 'busy')
  const request = randomUUID()
  await pg.query(`update corpus.work_items set completed_by = $1 where id not in
    (select id from corpus.work_items order by id limit 3)`, [incompatible.id])
  const partial = await claim(db, person, 20, request)
  assert.equal(partial.items.length, 3)
  assert.equal(partial.remaining_quota, 97)
  assert.deepEqual(await claim(db, person, 20, request), partial)
  assert.equal((await claim(db, incompatible, 20)).status, 'no_tasks')
  assert.equal((await pg.query<{ n: number }>(
    'select issued_items as n from corpus.agent_tokens where id = $1', [incompatible.token])).rows[0].n, 0)
})

test('claim can distribute a new version and non-reading input without a lease schema change', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  await db.pg.exec("insert into corpus.task_definitions (task_type, version) values ('reading_review', 2), ('future_task', 1)")
  await db.rpc('import', db.dataset, [
    { source_id: 'reading', task_type: 'reading_review', task_version: 2, pool: 'priority', priority: 0,
      input: { passage: '仕様の異なる版' } },
    { source_id: 'recipe', task_type: 'future_task', task_version: 1, pool: 'priority', priority: 0,
      input: { style: '短い会話', constraints: { turns: 4 } } },
  ])
  await db.rpc('dataset_policy', db.dataset, approved)
  const current = await participant(db, 'emily', 3)
  assert.equal((await claim(db, current)).status, 'no_tasks')
  const revised = await participant(db, 'finn', 3, [{ task_type: 'reading_review', version: 2 }])
  const lease = await claim(db, revised)
  assert.equal(lease.task_version, 2)
  assert.deepEqual(lease.items[0].input, { passage: '仕様の異なる版' })
  const future = await participant(db, 'george', 3, [{ task_type: 'future_task', version: 1 }])
  const fresh = await claim(db, future)
  assert.equal(fresh.task_type, 'future_task')
  assert.deepEqual(fresh.items[0].input, { style: '短い会話', constraints: { turns: 4 } })
})

test('invalidating the initial annotation requeues it before its pending verification', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  await rpc('import', dataset, await fixtureRows())
  await rpc('dataset_policy', dataset, approved)
  const initial = await participant(db, 'hannah', 2)
  const lease = await claim(db, initial)
  const sampleId = lease.items[0].sample_id
  const result = { verdict: 'incorrect', corrected_reading: 'ジャアニッポンバシニシヨッカ' }
  await submit(db, initial, lease, randomUUID(), resultsFor(lease, result))
  await rpc('disable_contributor', initial.id, 'invalidate before verification')

  const replacement = await participant(db, 'ines', 200)
  const request = randomUUID()
  const batch = await claim(db, replacement, 20, request)
  assert.equal(batch.items.length, 6)
  assert.equal(new Set(batch.items.map(item => item.sample_id)).size, batch.items.length)
  assert.deepEqual(await claim(db, replacement, 20, request), batch)
  assert.equal(batch.remaining_quota, 194)

  const items = await pg.query<{ round: number }>(`
    select work.round from corpus.lease_items item
    join corpus.work_items work on work.id = item.work_item_id
    where item.lease_id = $1 and item.sample_id = $2
  `, [batch.lease_id, sampleId])
  assert.deepEqual(items.rows, [{ round: 0 }])
  await submit(db, replacement, batch, randomUUID(), [{ sample_id: sampleId, result }])

  const verifier = await participant(db, 'jules', 20)
  const verification = await claim(db, verifier, 20)
  assert.ok(verification.items.some(item => item.sample_id === sampleId))
  const round = await pg.query<{ round: number }>(`
    select work.round from corpus.lease_items item
    join corpus.work_items work on work.id = item.work_item_id
    where item.lease_id = $1 and item.sample_id = $2
  `, [verification.lease_id, sampleId])
  assert.deepEqual(round.rows, [{ round: 1 }])
})


test('new agent tokens expire exactly 24 hours after issuance', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const person = await participant(db, 'kelly', 20)
  const issued = await db.pg.query<{ lifetime_seconds: number }>(`
    select extract(epoch from expires_at - created_at)::int as lifetime_seconds
    from corpus.agent_tokens where id = $1
  `, [person.token])
  assert.equal(issued.rows[0].lifetime_seconds, 86400)
})

test('reissuing an exhausted token preserves the final lease and the issuance limit', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  await rpc('import', dataset, await fixtureRows())
  await rpc('dataset_policy', dataset, approved)
  const first = await participant(db, 'inez', 1)
  const other = await participant(db, 'jack', 1)
  const nextHash = 'f'.repeat(64)
  const nextTerms = 'updated-terms'
  const reissue = (quota = 100_000) => rpc<{ id: string; quota: number; issued_items: number }>(
    'token_reissue', first.id, first.token, nextHash, quota, nextTerms)
  const stats = () => rpc<{ tokens: { id: string; has_active_lease: boolean }[] }>('stats_me', first.id)

  await assert.rejects(rpc('token_reissue', other.id, first.token, nextHash, 500, nextTerms), /TOKEN_NOT_FOUND/)
  await assert.rejects(reissue(), /TOKEN_QUOTA_REMAINING/)
  const last = await claim(db, first)
  assert.equal(last.remaining_quota, 0)
  assert.equal((await stats()).tokens[0].has_active_lease, true)
  await assert.rejects(reissue(), /ACTIVE_LEASE/)
  assert.equal((await submit(db, first, last, randomUUID(), resultsFor(last, { verdict: 'correct' }))).accepted, 1)
  assert.equal((await stats()).tokens[0].has_active_lease, false)

  await pg.query(`insert into corpus.agent_tokens (contributor_id, secret_hash, quota, terms_version, created_at, expires_at, revoked_at)
    select $1, encode(sha256(i::text::bytea), 'hex'), 1, 'previous',
      now() - make_interval(hours => i), now(), now() from generate_series(1, 9) i`, [first.id])
  await assert.rejects(reissue(), (error: unknown) => {
    assert.ok(error instanceof Error && 'detail' in error && typeof error.detail === 'string')
    assert.equal(error.message, 'TOKEN_ISSUANCE_LIMIT')
    const hoursUntilRetry = (Date.parse(error.detail) - Date.now()) / 3_600_000
    assert.ok(hoursUntilRetry > 14.99 && hoursUntilRetry <= 15.01)
    return true
  })
  assert.equal((await stats()).tokens[0].id, first.token)
  assert.equal((await claim(db, first)).status, 'quota_exhausted')
  await pg.query(`update corpus.agent_tokens set created_at = now() - interval '25 hours'
    where contributor_id = $1 and created_at < now() - interval '3 hours 30 minutes'`, [first.id])
  await assert.rejects(reissue(100_001), /agent_tokens_quota_check/)
  assert.equal((await stats()).tokens[0].id, first.token)
  const next = await reissue()
  assert.deepEqual({ quota: next.quota, issued_items: next.issued_items }, { quota: 100_000, issued_items: 0 })
  assert.equal((await stats()).tokens[0].id, next.id)
  await assert.rejects(reissue(), /TOKEN_NOT_FOUND/)
  await assert.rejects(claim(db, first), /INVALID_TOKEN/)
  const session = await rpc<{ session_id: string }>('create_session', nextHash, randomUUID(), 'test', '', '', supported)
  const continued = await rpc<Lease>('claim', nextHash, session.session_id, randomUUID(), 1)
  assert.notEqual(continued.items[0].sample_id, last.items[0].sample_id)
})

test('session limits apply to new work while retries and final submissions still work', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  await rpc('import', dataset, await fixtureRows())
  await rpc('dataset_policy', dataset, approved)
  const first = await participant(db, 'karin', 1)
  const create = (hash: string, request = randomUUID(), harness = 'test-harness') => rpc<{ session_id: string; remaining_quota: number }>(
    'create_session', hash, request, harness, '', '', supported)
  const final = await claim(db, first)
  assert.equal(final.remaining_quota, 0)
  await assert.rejects(create(first.hash, randomUUID(), 'second-harness'), /SESSION_QUOTA_EXHAUSTED/)
  assert.equal((await create(first.hash, first.request)).session_id, first.session)
  await assert.rejects(create(first.hash, first.request, 'wrong-harness'), /REQUEST_CONFLICT/)
  assert.equal((await submit(db, first, final, randomUUID(), resultsFor(final, { verdict: 'correct' }))).accepted, 1)
  assert.equal((await pg.query('select 1 from corpus.agents where contributor_id = $1', [first.id])).rows.length, 1)

  const second = await participant(db, 'lena', 1)
  for (let i = 1; i < 20; i++) await create(second.hash, randomUUID(), `harness-${i}`)
  await assert.rejects(create(second.hash), /SESSION_TOKEN_LIMIT/)
  assert.equal((await create(second.hash, second.request)).session_id, second.session)

  await rpc('token_revoke', second.id, second.token)
  const replacementHash = 'd'.repeat(64)
  const replacement = await rpc<{ id: string }>('token_create', second.id, replacementHash, 1, 'test')
  for (let i = 0; i < 20; i++) await create(replacementHash, randomUUID(), `new-harness-${i}`)
  await rpc('token_revoke', second.id, replacement.id)
  const lastHash = 'e'.repeat(64)
  await rpc('token_create', second.id, lastHash, 1, 'test')
  await assert.rejects(create(lastHash, randomUUID(), 'third-token-harness'), /SESSION_CONTRIBUTOR_LIMIT/)
  assert.equal((await pg.query('select 1 from corpus.agents where contributor_id = $1', [second.id])).rows.length, 40)
  await pg.query(`update corpus.sessions set created_at = now() - interval '25 hours' where token_id = $1`, [second.token])
  await create(lastHash)
})

test('the public stats snapshot is shared for 45 seconds and can only be loaded by the Worker', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  type Snapshot = { stats: { total: number }; expires_at: string }
  await pg.exec('set role anon')
  await assert.rejects(rpc('stats_public_cached'), /permission denied/)
  await pg.exec('reset role; set role service_role')
  await pg.exec('begin read only')
  assert.equal(await rpc('stats_public_cached'), null)
  await pg.exec('commit')
  const initial = await rpc<Snapshot>('stats_public_cached')
  assert.equal(initial.stats.total, 0)
  assert.ok(Math.abs(Date.parse(initial.expires_at) - Date.now() - 45_000) < 1000)
  await pg.exec('reset role')
  await rpc('import', dataset, await fixtureRows())
  await rpc('dataset_policy', dataset, approved)
  assert.equal((await pg.query<{ n: number }>(
    "select count(*)::int as n from corpus.samples where dataset_revision_id = $1 and pool in ('priority','random')", [dataset])).rows[0].n, 5)
  assert.deepEqual(await rpc('stats_public_cached'), initial)
  await pg.exec("update corpus.public_stats_cache set expires_at = now() - interval '1 second'")
  await pg.exec('begin read only')
  const previous = await rpc<Snapshot>('stats_public_cached')
  assert.equal(previous.stats.total, 0)
  assert.ok(Date.parse(previous.expires_at) < Date.now())
  await pg.exec('commit')
  assert.equal((await rpc<Snapshot>('stats_public_cached')).stats.total, 5)
})

test('pending publication requires consent and tracks status through adoption', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const [target, next] = await fixtureRows()
  await rpc('import', dataset, [target])
  await rpc('dataset_policy', dataset, { ...approved, allow_raw_export: false })
  const author = await participant(db, 'mako', 3)
  const reviewer = await participant(db, 'nori', 3)
  const oldTerms = await participant(db, 'osamu', 3)
  const correction = { verdict: 'incorrect', corrected_reading: 'ジャアニッポンバシニシヨッカ', reason: 'internal' }
  const claimFirst = await claim(db, author)
  assert.equal((await submit(db, author, claimFirst, randomUUID(), resultsFor(claimFirst, correction))).accepted, 1)
  const exportPage = () => rpc<{ status?: string; evidence_epoch: number; items: { proposals: string[]; verified_reading: string | null }[] } | null>(
    'reading_export_page', 'synthetic-dialogue', 'local-v1', null, false, true)
  assert.equal((await exportPage())?.status, 'withdrawn')
  await rpc('dataset_policy', dataset, approved)
  assert.deepEqual((await exportPage())?.items[0].proposals, [])
  assert.equal((await exportPage())?.items[0].verified_reading, null)
  await pg.query(`insert into corpus.pending_correction_publication
    (dataset_revision_id, terms_versions, legacy_contributor_id, legacy_submitted_through)
    values ($1, array['pending-terms'], $2, statement_timestamp())`, [dataset, author.id])
  await pg.query("update corpus.agent_tokens set terms_version = 'pending-terms' where id = $1", [reviewer.token])
  assert.deepEqual((await exportPage())?.items[0].proposals, [correction.corrected_reading])
  const consentEpoch = (await exportPage())!.evidence_epoch
  await pg.exec('begin; delete from corpus.pending_correction_publication')
  const withdrawn = await exportPage()
  assert.deepEqual(withdrawn!.items[0].proposals, [])
  assert.equal(withdrawn!.evidence_epoch, consentEpoch + 1)
  await pg.exec('rollback')
  assert.equal((await exportPage())!.evidence_epoch, consentEpoch)
  await pg.exec("update corpus.pending_correction_publication set terms_versions=array['pending-terms']")
  assert.equal((await exportPage())!.evidence_epoch, consentEpoch + 1)
  assert.doesNotMatch(JSON.stringify(await exportPage()), /internal/)
  const claimSecond = await claim(db, reviewer)
  assert.equal(claimSecond.items[0].sample_id, claimFirst.items[0].sample_id)
  await submit(db, reviewer, claimSecond, randomUUID(), resultsFor(claimSecond, correction))
  assert.equal((await exportPage())?.items[0].verified_reading, correction.corrected_reading)
  assert.deepEqual((await exportPage())?.items[0].proposals, [])
  await rpc('dataset_policy', dataset, { ...approved, paused: true, allow_raw_export: false })
  assert.equal((await exportPage())?.status, 'withdrawn')
  await rpc('import', dataset, [next])
  await rpc('dataset_policy', dataset, approved)
  const unconsented = await claim(db, oldTerms)
  await submit(db, oldTerms, unconsented, randomUUID(), resultsFor(unconsented, correction))
  assert.deepEqual((await exportPage())?.items.flatMap(item => item.proposals), [])
  await pg.query("update corpus.agent_tokens set terms_version = 'pending-terms' where id = $1", [oldTerms.token])
  assert.deepEqual((await exportPage())?.items.flatMap(item => item.proposals), [correction.corrected_reading])
  await rpc('disable_contributor', oldTerms.id, 'test invalidation')
  assert.deepEqual((await exportPage())?.items.flatMap(item => item.proposals), [])
})

test('existing agreements are backfilled while disagreements remain available for adjudication', async t => {
  const migration = '20261128001600_verify_matching_readings.sql'
  const db = await database(migration)
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  await rpc('import', dataset, await fixtureRows())
  await rpc('dataset_policy', dataset, approved)
  const first = await participant(db, 'paul', 5)
  const second = await participant(db, 'quinn', 5)
  const correction = { verdict: 'incorrect', corrected_reading: 'ジャアニッポンバシニシヨッカ' }
  const correct = { verdict: 'correct' }
  const invalid = { verdict: 'invalid', reason: '原文が欠落' }
  async function compare(firstResult: object, secondResult: object) {
    const initial = await claim(db, first)
    await submit(db, first, initial, randomUUID(), resultsFor(initial, firstResult))
    const verification = await claim(db, second)
    assert.equal(verification.items[0].sample_id, initial.items[0].sample_id)
    await submit(db, second, verification, randomUUID(), resultsFor(verification, secondResult))
    return initial.items[0].sample_id
  }
  const agreed = await compare(correction, correction)
  const disputed = await compare(correction, correct)
  const excluded = await compare(invalid, { ...invalid, reason: '抽出時に破損' })
  type ReviewQueue = { sample_id: string; result?: unknown }[]
  const queue = () => rpc<ReviewQueue>('review_queue', dataset, 100)
  assert.equal((await queue()).length, 3)
  await pg.exec(await readFile(`supabase/migrations/${migration}`, 'utf8'))
  const remaining = await queue()
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].sample_id, disputed)
  assert.equal(remaining[0].result, undefined)
  type Resolution = { state: string; qc_version: string; operator_review_id: string | null; result: { verdict: string } }
  const inspect = (id: string) => rpc<{ resolution: Resolution }>('inspect', id)
  for (const [id, verdict] of [[agreed, 'incorrect'], [excluded, 'invalid']]) {
    const { resolution } = await inspect(id)
    assert.equal(resolution.state, 'verified')
    assert.equal(resolution.qc_version, 'reading_review_qc/2')
    assert.equal(resolution.result.verdict, verdict)
    assert.equal(resolution.operator_review_id, null)
  }
  const resolved = await rpc<Resolution>('operator_review', disputed, 'reading_review', 1, correct, 'operator', true)
  assert.equal(resolved.state, 'verified')
  assert.equal(resolved.result.verdict, 'correct')
  assert.ok(resolved.operator_review_id)
  assert.deepEqual(await queue(), [])
  const diff = await rpc<{ items: { reading: string }[] }>('public_diff', 'synthetic-dialogue', 'local-v1')
  assert.equal(diff.items.length, 1)
  assert.equal(diff.items[0].reading, correction.corrected_reading)
})

const adjudicationMigration = '20261128001700_agent_dispute_review.sql'
const reviewCapability = [{ task_type: 'reading_adjudication', version: 1 }]
const noChange = { verdict: 'correct' }
const correctionA = { verdict: 'incorrect', corrected_reading: 'ジャアニッポンバシニシヨッカ' }
const correctionB = { verdict: 'incorrect', corrected_reading: 'ジャアニホンバシニシヨッカ' }

async function createDisagreement(db: Database, a: unknown, b: unknown) {
  const { dataset, rpc } = db
  await rpc('import', dataset, [{ ...(await fixtureRows())[0], pool: 'random' }])
  await rpc('dataset_policy', dataset, approved)
  const first = await participant(db, 'alice', 10)
  const second = await participant(db, 'bob', 10)
  const initial = await claim(db, first)
  await submit(db, first, initial, randomUUID(), resultsFor(initial, a))
  const verification = await claim(db, second)
  await submit(db, second, verification, randomUUID(), resultsFor(verification, b))
  return { first, second, sample: initial.items[0].sample_id }
}

test('existing disputes are backfilled; independent reviews can verify both variants', async t => {
  const db = await database(adjudicationMigration)
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const { first, second, sample } = await createDisagreement(db,
    { ...correctionA, reason: 'private first reason' }, { ...correctionB, reason: 'private second reason' })
  await pg.exec(await readFile('supabase/migrations/' + adjudicationMigration, 'utf8'))
  assert.equal((await claim(db, await participant(db, 'cal', 5))).status, 'no_tasks')
  const newSession = await rpc<{ session_id: string }>('create_session', first.hash, randomUUID(), 'test-harness', '', '', reviewCapability)
  assert.equal((await claim(db, { ...first, session: newSession.session_id })).status, 'no_tasks')

  const reviewer = await participant(db, 'dan', 5, [...supported, ...reviewCapability])
  const request = randomUUID()
  const lease = await claim(db, reviewer, 3, request)
  assert.equal(lease.task_type, 'reading_adjudication')
  assert.equal(lease.items[0].sample_id, sample)
  const { candidates } = lease.items[0].input
  assert.deepEqual(Object.values(candidates!).sort((a, b) => a.corrected_reading!.localeCompare(b.corrected_reading!)),
    [correctionA, correctionB].sort((a, b) => a.corrected_reading.localeCompare(b.corrected_reading)))
  assert.deepEqual(await claim(db, reviewer, 3, request), lease)

  const id = randomUUID()
  const both = resultsFor(lease, { decision: 'accept', choices: ['A', 'B'], reason: '両方が妥当' })
  assert.equal((await submit(db, reviewer, lease, id, both)).accepted, 1)
  assert.equal((await submit(db, reviewer, lease, id, both)).accepted, 1)
  assert.deepEqual(await rpc('review_queue', dataset, 100, null), [])
  const stored = (await rpc<{ resolution: { state: string; accepted_results: unknown[]; result: unknown } }>('inspect', sample)).resolution
  assert.equal(stored.state, 'verified')
  assert.equal(stored.accepted_results.length, 2)
  const diff = await rpc<{ items: { reading: string }[] }>('public_diff', 'synthetic-dialogue', 'local-v1')
  assert.equal(diff.items.length, 1)
  assert.equal(diff.items[0].reading, (stored.result as typeof correctionA).corrected_reading)
  for (const author of [first, second]) {
    const history = await rpc<{ items: { status: string }[] }>('corrections_me', author.id, 0)
    assert.equal(history.items[0].status, 'accepted')
    assert.equal((await rpc<{ verified: number }>('stats_me', author.id)).verified, 1)
  }
  assert.equal((await rpc<{ verified: number }>('stats_me', reviewer.id)).verified, 1)
  await rpc('disable_contributor', reviewer.id, 'test invalidation')
  const replacement = await participant(db, 'erik', 5, reviewCapability)
  assert.equal((await claim(db, replacement)).items[0].sample_id, sample)
})

test('a third proposal is reviewed by another participant and stays out of verified data until acceptance', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const { sample } = await createDisagreement(db, noChange, correctionA)
  const third = await participant(db, 'cal', 5, reviewCapability)
  const fourth = await participant(db, 'dan', 5, reviewCapability)
  await pg.exec("insert into corpus.pending_correction_publication (dataset_revision_id, terms_versions) select id, array['test'] from corpus.dataset_revisions")
  const lease = await claim(db, third)
  assert.deepEqual(Object.keys(lease.items[0].input.candidates!), ['A', 'B'])
  await assert.rejects(submit(db, third, lease, randomUUID(), resultsFor(lease,
    { decision: 'accept', choices: ['C'], reason: 'missing candidate' })), /INVALID_RESULTS/)
  await assert.rejects(submit(db, third, lease, randomUUID(), resultsFor(lease,
    { decision: 'propose', proposal: correctionA, reason: 'duplicate' })), /INVALID_RESULTS/)
  await submit(db, third, lease, randomUUID(), resultsFor(lease,
    { decision: 'propose', proposal: correctionB, reason: 'private third reason' }))

  assert.equal((await claim(db, third)).status, 'no_tasks')
  const page = () => rpc<{ items: { verified_reading: string | null; proposals: string[] }[] }>(
    'reading_export_page', 'synthetic-dialogue', 'local-v1', null)
  const before = await page()
  assert.equal(before.items[0].verified_reading, null)
  assert.ok(before.items[0].proposals.includes(correctionB.corrected_reading))
  assert.doesNotMatch(JSON.stringify(before), /private third reason/)

  const followup = await claim(db, fourth)
  assert.equal(followup.items[0].sample_id, sample)
  assert.deepEqual(followup.items[0].input.candidates!.C, correctionB)
  await assert.rejects(submit(db, fourth, followup, randomUUID(), resultsFor(followup,
    { decision: 'propose', proposal: correctionA, reason: 'additional proposal' })), /INVALID_RESULTS/)
  await submit(db, fourth, followup, randomUUID(), resultsFor(followup,
    { decision: 'accept', choices: ['C'], reason: '第三案の読みが妥当' }))
  assert.equal((await page()).items[0].verified_reading, correctionB.corrected_reading)
  assert.deepEqual((await page()).items[0].proposals, [])
  assert.equal((await rpc<{ items: { status: string }[] }>('corrections_me', third.id, 0)).items[0].status, 'accepted')
  assert.deepEqual(await rpc('review_queue', dataset, 100, null), [])
})

test('a review can leave a case open; replacing upstream evidence rejects stale leased candidates', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { rpc, dataset } = db
  const { first, sample } = await createDisagreement(db, noChange, correctionA)
  const reviewer = await participant(db, 'cal', 5, reviewCapability)
  const lease = await claim(db, reviewer)
  await rpc('disable_contributor', first.id, 'test replaced evidence')
  await assert.rejects(submit(db, reviewer, lease, randomUUID(), resultsFor(lease,
    { decision: 'accept', choices: ['A'], reason: 'stale review' })), /LEASE_INACTIVE/)
  await rpc('release', reviewer.hash, lease.lease_id)

  const replacement = await participant(db, 'dan', 5)
  const regular = await claim(db, replacement)
  assert.equal(regular.task_type, 'reading_review')
  await submit(db, replacement, regular, randomUUID(), resultsFor(regular, correctionB))
  const updated = await claim(db, reviewer)
  assert.equal(updated.items[0].sample_id, sample)
  assert.ok(Object.values(updated.items[0].input.candidates!).some(candidate => candidate.corrected_reading === correctionB.corrected_reading))
  await submit(db, reviewer, updated, randomUUID(), resultsFor(updated,
    { decision: 'undecided', reason: '読みを特定できない' }))
  assert.equal((await rpc<unknown[]>('review_queue', dataset, 100, null)).length, 1)
  assert.equal((await claim(db, await participant(db, 'erik', 5, reviewCapability))).status, 'no_tasks')
})

test('dual capability interleaves review and ordinary batches; accepting the original avoids a public correction', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const { sample } = await createDisagreement(db, noChange, correctionA)
  await rpc('dataset_policy', dataset, { ...approved, paused: true })
  await rpc('import', dataset, [(await fixtureRows())[1]])
  await rpc('dataset_policy', dataset, approved)
  const mixed = await participant(db, 'cal', 10, [...supported, ...reviewCapability])

  // Select a PRNG seed for each side of the 20% cutoff and reset before claim.
  const seeds = new Map<boolean, number>()
  for (const seed of [0, 0.25, 0.5, 0.75, 1, -0.25, -0.5, -0.75, -1]) {
    await pg.query('select setseed($1)', [seed])
    const { rows } = await pg.query<{ review: boolean }>('select random() < 0.2 as review')
    seeds.set(rows[0].review, seed)
    if (seeds.size === 2) break
  }
  assert.equal(seeds.size, 2)
  await pg.query('select setseed($1)', [seeds.get(false)])
  const readingLease = await claim(db, mixed, 5)
  assert.equal(readingLease.task_type, 'reading_review')
  assert.ok(readingLease.items.every(item => !item.input.candidates))
  await rpc('release', mixed.hash, readingLease.lease_id)

  await pg.query('select setseed($1)', [seeds.get(true)])
  const reviewLease = await claim(db, mixed, 5)
  assert.equal(reviewLease.task_type, 'reading_adjudication')
  assert.deepEqual(reviewLease.items.map(item => item.sample_id), [sample])
  await submit(db, mixed, reviewLease, randomUUID(),
    resultsFor(reviewLease, { decision: 'accept', choices: ['A', 'B'], reason: '初期読みも自然' }))
  const { resolution } = await rpc<{ resolution: { state: string; result: unknown } }>('inspect', sample)
  assert.deepEqual({ state: resolution.state, result: resolution.result }, { state: 'verified', result: noChange })
  const page = await rpc<{ items: { id: string; verified_reading: string | null }[] }>('reading_export_page', 'synthetic-dialogue', 'local-v1', null)
  assert.equal(page.items.find(item => item.id === sample)?.verified_reading, null)
})

test('public stats backfill is resumable and applies new submissions and invalidations exactly once', async t => {
  const migration = '20261201000300_incremental_public_stats.sql'
  const db = await database(migration)
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const [entry] = await fixtureRows()
  await rpc('import', dataset, [{ ...entry, pool: 'random' }])
  await rpc('dataset_policy', dataset, approved)
  const first = await participant(db, 'alice', 3)
  const second = await participant(db, 'bob', 3)
  await rpc('update_profile', first.id, true)
  await rpc('update_profile', second.id, true)
  const initial = await claim(db, first)
  await submit(db, first, initial, randomUUID(), resultsFor(initial, correctionA))
  const previous = await rpc('stats_public_cached')
  await pg.exec(await readFile(`supabase/migrations/${migration}`, 'utf8'))
  const refresh = async () => (await pg.query<{ status: string }>(
    "select corpus.refresh_public_stats_projection(1, 1)->>'status' as status")).rows[0].status
  assert.equal(await refresh(), 'catching_up')
  await pg.exec('begin read only')
  assert.deepEqual(await rpc('stats_public_cached'), previous)
  await pg.exec('commit')

  const followup = await claim(db, second)
  assert.equal(followup.items[0].sample_id, initial.items[0].sample_id)
  await submit(db, second, followup, randomUUID(), resultsFor(followup, correctionA))
  const stats = async () => (await rpc<{ stats: unknown }>('stats_public_cached')).stats

  async function drain() {
    for (let attempt = 0; attempt < 8; attempt++) {
      if (await refresh() === 'ready') return
    }
    assert.fail('the bounded backfill did not finish')
  }

  await drain()
  assert.deepEqual(await stats(), await rpc('stats_public'))
  const ready = await stats()
  assert.equal(await refresh(), 'ready')
  assert.deepEqual(await stats(), ready)

  await pg.exec("begin; update corpus.annotations set created_at = now() - interval '24 hours' + interval '1 second'")
  await drain()
  assert.deepEqual(await stats(), await rpc('stats_public'))
  await pg.exec('commit')
  await rpc('disable_contributor', first.id, 'test invalidation')
  await drain()
  assert.deepEqual(await stats(), await rpc('stats_public'))
})

test('personal stats include unprocessed submissions and invalidations without double counting', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const [entry] = await fixtureRows()
  await rpc('import', dataset, [entry])
  await rpc('dataset_policy', dataset, approved)
  const first = await participant(db, 'alice', 3)
  const second = await participant(db, 'bob', 3)
  const refresh = () => pg.query('select corpus.refresh_public_stats_projection(100, 100)')
  const check = async (submitted: number, verified: number) => {
    const me = await rpc<{ submitted: number; verified: number; sessions: { submitted: number }[] }>('stats_me', first.id)
    assert.deepEqual([me.submitted, me.verified], [submitted, verified])
    assert.equal(me.sessions[0].submitted, 1)
  }
  await refresh()
  const lease = await claim(db, first)
  await submit(db, first, lease, randomUUID(), resultsFor(lease, correctionA))
  await check(1, 0)
  await refresh()
  const confirmation = await claim(db, second)
  await submit(db, second, confirmation, randomUUID(), resultsFor(confirmation, correctionA))
  await check(1, 1)
  await refresh()
  await check(1, 1)
  await rpc('disable_contributor', first.id, 'fixture invalidation')
  await check(0, 0)
  await refresh()
  await check(0, 0)
})

test('personal correction history paginates visible proposals in stable newest-first order', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const { id: hidden } = await rpc<{ id: string }>('dataset_register', {
    ...JSON.parse(await readFile('fixtures/dataset.json', 'utf8')), slug: 'hidden-history',
  })
  const [template] = await fixtureRows()
  const rows = Array.from({ length: 24 }, (_, i) => ({ ...template, source_id: String(i) }))
  await rpc('import', dataset, rows.slice(0, 22))
  await rpc('import', hidden, rows.slice(22))
  for (const id of [dataset, hidden]) await rpc('dataset_policy', id, approved)
  const person = await participant(db, 'alice', 50)
  const lease = await claim(db, person, 24)
  await submit(db, person, lease, randomUUID(), resultsFor(lease, correctionA))
  await rpc('dataset_policy', hidden, { ...approved, allow_agent_input: false, paused: true })
  await pg.query(`update corpus.annotations a set created_at = now() +
    case when s.dataset_revision_id = $1 then interval '1 hour' else interval '0' end
    from corpus.samples s where s.id = a.sample_id`, [hidden])
  const expected = (await pg.query<{ id: string }>(`select a.id from corpus.annotations a
    join corpus.samples s on s.id = a.sample_id where s.dataset_revision_id = $1
    order by a.created_at desc, a.id desc`, [dataset])).rows.map(r => r.id)
  assert.equal(expected.length, 22)
  const history = (offset: number) => rpc<{ items: { id: string }[]; has_more: boolean }>('corrections_me', person.id, offset)
  const first = await history(0)
  const next = await history(20)
  assert.deepEqual(first.items.map(item => item.id), expected.slice(0, 20))
  assert.equal(first.has_more, true)
  assert.deepEqual(next.items.map(item => item.id), expected.slice(20))
  assert.equal(next.has_more, false)
})

test('the public corpus includes unchanged readings before and after verification', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { rpc, pg, dataset } = db
  const [sample] = await fixtureRows()
  await rpc('import', dataset, [sample])
  await rpc('dataset_policy', dataset, approved)
  const first = await participant(db, 'alice', 2)
  const second = await participant(db, 'bob', 2)
  const lease = await claim(db, first)
  type Page = { items: { verified_reading: string | null; initial_reading: string; state: string; verdict: string }[] }
  const page = () => rpc<Page>('reading_export_page', 'synthetic-dialogue', 'local-v1', null)
  assert.deepEqual((await page()).items, [])
  await submit(db, first, lease, randomUUID(), resultsFor(lease, { verdict: 'correct' }))
  const [item] = (await page()).items
  assert.equal(item.state, 'provisional')
  assert.equal(item.verdict, 'correct')
  assert.equal(item.initial_reading, sample.input.reading)
  assert.equal(item.verified_reading, null)
  const review = await claim(db, second)
  await submit(db, second, review, randomUUID(), resultsFor(review, { verdict: 'correct' }))
  assert.deepEqual((await page()).items, [{ ...item, state: 'verified' }])
  await rpc('dataset_policy', dataset, { ...approved, allow_raw_export: false })
  assert.equal(await page(), null)
  await pg.exec('set role anon')
  await assert.rejects(page(), /permission denied/)
})

test('batch inventory carries unfinished work and restores published readings and contributor credit in a clone', async t => {
  const db = await database()
  t.after(() => db.pg.close())
  const { pg, rpc, dataset } = db
  const [sample] = await fixtureRows()
  await rpc('import', dataset, [sample])
  await rpc('dataset_policy', dataset, approved)
  const a = await participant(db, 'alice', 5)
  const b = await participant(db, 'bob', 5)
  const sql = await readFile('scripts/batches/inventory.sql', 'utf8')
  type Inventory = { record: { finished?: boolean; inventory_version?: number; rows?: number; evidence?: unknown } }
  async function inventory() {
    const rows = ((await pg.exec(sql)).at(-1)!.rows as Inventory[]).map(r => r.record)
    assert.equal(rows.find(row => row.inventory_version)?.rows, 1)
    return rows.find(row => 'finished' in row)!
  }
  assert.equal((await inventory()).finished, false)
  const lease = await claim(db, a)
  assert.equal((await inventory()).finished, false)
  await submit(db, a, lease, randomUUID(), resultsFor(lease, correctionA))
  assert.equal((await inventory()).finished, false)
  const review = await claim(db, b)
  await submit(db, b, review, randomUUID(), resultsFor(review, correctionA))
  const refresh = () => pg.query('select corpus.refresh_public_stats_projection(100,100)')
  await refresh()
  const extended = await rpc<{ coverage: string[] }>('reading_export_page', 'synthetic-dialogue', 'local-v1', null, true, true)
  assert.equal(extended.coverage.length, 1)
  const entry = await inventory()
  assert.equal(entry.finished, true)
  const page = () => rpc('reading_export_page', 'synthetic-dialogue', 'local-v1', null)
  const me = () => rpc('stats_me', a.id)
  await refresh()
  const history = () => rpc('corrections_me', a.id, 0)
  const original = new Map<string, unknown>()
  for (const mode of ['training','corpus','diff']) {
    const version = 'before-' + mode
    await rpc('release_create', dataset, version, mode)
    original.set(mode, await rpc('release_page', dataset, version, 0))
  }
  const before = { published: await page(), me: await me(), history: await history() }
  await pg.exec('begin; create temp table restore_records (record jsonb not null) on commit drop')
  await pg.query('insert into restore_records values ($1)', [entry])
  // The in-memory clone retains shared leases, submissions, accounts and consent.
  await pg.exec("create temp table rotation as select repeat('1',64) digest,null::text parent,1 as capacity,true as full_clone")
  await pg.exec(await readFile('scripts/batches/lock.sql', 'utf8'))
  await pg.exec(await readFile('scripts/batches/lock-retiring.sql', 'utf8'))
  await pg.exec(await readFile('scripts/batches/retire.sql', 'utf8'))
  await refresh()
  assert.equal((await pg.query('select id from corpus.samples')).rows.length, 0)
  assert.deepEqual(await me(), before.me)
  assert.deepEqual(await history(), before.history)
  await pg.exec('savepoint absent_header')
  await assert.rejects(rpc('release_create', dataset, 'missing', 'training'), /RELEASE_ARCHIVE_REQUIRED/)
  await pg.exec('rollback to absent_header')
  await pg.query("create temp table release_archive_header as select repeat('1',64) digest, $1::uuid dataset,'training'::text mode", [dataset])
  await pg.exec(`create temp table release_archive_rows as select
    (record->'sample'->>'id')::uuid id,record->'sample'->>'source_id' source_id,
    record->'sample'->>'source_group_id' source_group_id, 'reading_review'::text task_type,1 task_version,
    record->'sample'->'input' input,record->'evidence'->'resolution'->'result' result,
    record->'evidence'->'resolution'->>'qc_version' qc_version,
    array(select (a->>'contributor_id')::uuid from jsonb_array_elements(record->'evidence'->'annotations') a) owners
    from restore_records`)
  for (const mode of original.keys()) {
    await pg.query('update release_archive_header set mode=$1', [mode])
    const version = 'after-' + mode
    assert.equal((await rpc<{rows: number}>('release_create', dataset, version, mode)).rows, 1)
    assert.deepEqual(await rpc('release_page', dataset, version, 0), original.get(mode))
  }
  await pg.exec('savepoint partial_restore')
  await pg.exec("update rotation set full_clone=false; update release_archive_header set mode='training'")
  await pg.exec(await readFile('scripts/batches/restore.sql', 'utf8'))
  assert.equal((await rpc<{rows: number}>('release_create', dataset, 'overlap', 'training')).rows, 1)
  const corrected = await rpc<{result: unknown; operator_review_id: string; annotation_ids: string[]}>(
    'operator_review', lease.items[0].sample_id, 'reading_review', 1, {verdict:'correct'}, 'fixture', true)
  assert.deepEqual(corrected.result, {verdict:'correct'})
  assert.ok(corrected.operator_review_id)
  assert.equal(corrected.annotation_ids.length, 2)
  assert.deepEqual((await rpc<{items: {verdict:string}[]}>('reading_export_page','synthetic-dialogue','local-v1',null)).items.map(x => x.verdict), ['correct'])
  assert.equal((await rpc<{rows:number}>('release_create',dataset,'corrected','training')).rows, 1)
  const correctedRows = await rpc('release_page',dataset,'corrected',0)
  assert.match(JSON.stringify(correctedRows), /"verdict":"correct"/)
  // Full restore reads the same cumulative archive after an individually restored
  // sample received a newer decision. Only its immutable sample row should match.
  await refresh()
  const afterCorrection = { published: await page(), credit: await me(), history: await history() }
  await pg.exec('drop table revoked_work; update rotation set full_clone=true; savepoint mismatched_sample')
  await pg.exec("update restore_records set record=jsonb_set(record,'{sample,input,text}',to_jsonb('other'::text))")
  await assert.rejects(pg.exec(await readFile('scripts/batches/restore.sql', 'utf8')), /identity mismatch/)
  await pg.exec('rollback to mismatched_sample')
  await pg.exec(await readFile('scripts/batches/restore.sql', 'utf8'))
  await refresh()
  assert.deepEqual({ published: await page(), credit: await me(), history: await history() }, afterCorrection)
  assert.deepEqual((await pg.query('select id from corpus.operator_reviews')).rows, [{id:corrected.operator_review_id}])
  await pg.exec('rollback to partial_restore')
  await pg.exec('savepoint restore_full')
  await pg.exec('update rotation set full_clone=false; update corpus.window_head set remaining=0')
  await assert.rejects(pg.exec(await readFile('scripts/batches/restore.sql','utf8')), /WINDOW_FULL/)
  await pg.exec('rollback to restore_full')
  await pg.exec('savepoint clone_full')
  await rpc('window_import', '1'.repeat(64), dataset, [{...sample,source_id:'active-new'}])
  await pg.exec(await readFile('scripts/batches/restore.sql', 'utf8'))
  assert.equal((await pg.query('select id from corpus.samples')).rows.length, 2)
  assert.equal((await pg.query('select digest from corpus.window_head')).rows.length, 0)
  await pg.exec('rollback to clone_full')
  await pg.exec('savepoint disabled_cold')
  await pg.exec("update release_archive_header set mode='training'")
  await rpc('disable_contributor', b.id, 'fixture invalidation')
  assert.equal((await rpc<{rows: number}>('release_create', dataset, 'revoked', 'training')).rows, 0)
  const revoked = await rpc<{revoked:string[]; generation: string; evidence_epoch: number}>(
    'reading_export_page','synthetic-dialogue','local-v1',null,true,true)
  assert.equal(revoked.generation, '1'.repeat(64))
  assert.deepEqual(revoked.revoked, [createHash('sha256').update('1'.repeat(64) + ':' + b.id).digest('hex')])
  assert.equal(revoked.evidence_epoch, 1)
  await pg.exec(await readFile('scripts/batches/restore.sql','utf8'))
  assert.equal((await pg.query<{state:string}>("select state from corpus.resolutions")).rows[0].state, 'pending')
  assert.equal((await pg.query<{n:number}>("select count(*)::int n from corpus.work_items where completed_by is null")).rows[0].n, 1)
  assert.equal((await pg.query<{n:number}>("select count(*)::int n from corpus.annotations where invalidated_at is not null")).rows[0].n, 1)
  await pg.exec('rollback to disabled_cold')
  await pg.exec(await readFile('scripts/batches/restore.sql', 'utf8'))
  await pg.exec('commit')
  await refresh()
  assert.deepEqual(await inventory(), entry)
  assert.deepEqual({ published: await page(), me: await me(), history: await history() }, before)
  await rpc('dataset_policy', dataset, { ...approved, allow_result_export: false })
  assert.equal(await page(), null)
  assert.deepEqual(await rpc('reading_export_page', 'synthetic-dialogue', 'local-v1', null, false, true),
    { status: 'withdrawn', dataset: 'synthetic-dialogue', source_revision: 'local-v1', generation: null, evidence_epoch: 0 })
  assert.equal(await rpc('reading_export_page', 'missing', 'local-v1', null, false, true), null)
})

test('window admission preserves live leases, reserves carryover capacity and is retryable', async t => {
  const db = await database()
  const { pg, rpc, dataset } = db
  t.after(() => pg.close())
  const [template] = await fixtureRows()
  await rpc('import', dataset, [template])
  await pg.exec('update corpus.task_definitions set random_verify_percent = 100')
  await rpc('dataset_policy', dataset, approved)
  const owner = await participant(db, 'alice', 10)
  const lease = await claim(db, owner)
  const sql = await readFile('scripts/batches/inventory.sql', 'utf8')
  const digest = 'a'.repeat(64)
  await pg.query('select corpus.refresh_public_stats_projection(100,100)')
  await pg.exec('begin')
  await pg.exec('create temp table restore_records(record jsonb)')
  await pg.query('create temp table rotation as select $1::text digest, null::text parent, 2 capacity', [digest])
  await pg.exec(await readFile('scripts/batches/lock.sql', 'utf8'))
  await pg.exec(await readFile('scripts/batches/lock-retiring.sql', 'utf8'))
  await pg.exec(await readFile('scripts/batches/retire.sql', 'utf8'))
  await pg.exec('commit')
  const sample = { ...template, source_id: 'next-window' }
  await assert.rejects(rpc('import', dataset, [sample]), /WINDOW_REQUIRED/)
  await assert.rejects(rpc('window_import', '0'.repeat(64), dataset, [sample]), /STALE_WINDOW/)
  assert.deepEqual(await rpc('window_import', digest, dataset, [sample]), { inserted: 1, unchanged: 0 })
  assert.deepEqual(await rpc('window_import', digest, dataset, [sample]), { inserted: 0, unchanged: 1 })
  await assert.rejects(rpc('window_import', digest, dataset, [{ ...sample, source_id: 'overflow' }]), /WINDOW_FULL/)
  assert.equal((await pg.query('select id from corpus.samples')).rows.length, 2)
  await submit(db, owner, lease, randomUUID(), resultsFor(lease, { verdict: 'correct' }))
  await pg.query('select corpus.refresh_public_stats_projection(100,100)')
  type Record = { record: { sample?: { id: string }; finished?: boolean } }
  const status = async () => ((await pg.exec(sql)).at(-1)!.rows as Record[]).find(row => row.record.sample?.id === lease.items[0].sample_id)!.record
  // This fixture requests a second opinion on every unchanged reading.
  assert.equal((await status()).finished, false)
  await pg.query('delete from corpus.work_items where round = 1 and completed_by is null')
  assert.equal((await status()).finished, true)
  await rpc('dataset_policy', dataset, { ...approved, paused: true })
  for (const pool of ['gold','holdout']) {
    const evaluation = [{...template, pool, source_id: pool, gold_results:[{verdict:'correct'}]}]
    await assert.rejects(rpc('import', dataset, evaluation), /IMPORT_ARCHIVE_REQUIRED/)
    assert.deepEqual(await rpc('import', dataset, evaluation, digest),
      { inserted: 1, unchanged: 0 })
  }
  const records = ((await pg.exec(sql)).at(-1)!.rows as { record: {
    inventory_version?: number; rows?: number; sample?: { pool: string; source_id: string } } }[]).map(r => r.record)
  assert.deepEqual(records.find(r => r.inventory_version), { inventory_version: 2, rows: 4 })
  assert.deepEqual(records.filter(r => r.sample && ['gold','holdout'].includes(r.sample.pool))
    .map(r => r.sample!.source_id).sort(), ['gold','holdout'])
  // An operator can register a holdout after inventory but before rotation.
  await pg.exec('begin')
  await pg.exec('create temp table planned_admissions(slug text, revision text, source_id text, task_type text, task_version integer)')
  await pg.query("insert into planned_admissions select slug,revision,'fresh','reading_review',1 from corpus.dataset_revisions where id=$1", [dataset])
  const checkAdmissions = await readFile('scripts/batches/check-admissions.sql', 'utf8')
  await pg.exec(await readFile('scripts/batches/lock.sql', 'utf8'))
  await pg.exec(checkAdmissions)
  await pg.exec("update planned_admissions set source_id='holdout'")
  await assert.rejects(pg.exec(checkAdmissions), /IMPORT_CONFLICT/)
  await pg.exec('rollback')
  assert.equal((await pg.query<{digest:string}>('select digest from corpus.window_head')).rows[0].digest, digest)
  assert.equal((await pg.query<{remaining:number}>('select remaining from corpus.window_head')).rows[0].remaining, 0)
  await pg.exec('set role anon')
  await assert.rejects(rpc('window_import', digest, dataset, [sample]), /permission denied/)
})
