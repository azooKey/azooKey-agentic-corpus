import assert from 'node:assert/strict'
import test from 'node:test'
import worker from '../worker/index'
import { hashToken, newAgentToken, rpcClient, type Env } from '../worker/database'
import { normalizeReading, taskDefinition } from '../shared/tasks'
import { issueRequest } from '../shared/protocol'
import { errorResponse } from '../worker/http'

const env: Env = {
  ASSETS: { fetch: async () => new Response('static') },
  API_RATE_LIMIT: { limit: async () => ({ success: true }) },
}

test('retired dataset export routes return 404 without contacting the database', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 500 }))
  for (const suffix of ['corrections', 'corrections?shard=a', 'readings?part=0']) {
    const request = new Request('https://corpus.example.test/api/v1/datasets/jawiki/revision/' + suffix)
    const response = await worker.fetch(request, { ...env, SUPABASE_URL: 'https://db.example', SUPABASE_SECRET_KEY: 'test' })
    assert.equal(response.status, 404)
  }
  assert.equal(upstream.mock.callCount(), 0)
})

test('versioned schemas, data normalization, and unconfigured portal', async () => {
  const result = await worker.fetch(new Request('http://localhost/api/v1/task-definitions'), env)
  assert.equal(result.status, 200)
  const definitions = await result.json() as Record<string, unknown>[]
  assert.deepEqual(definitions.map(value => [value.task_type, value.version]),
    [['reading_review', 1], ['reading_adjudication', 1]])
  for (const definition of definitions) {
    assert.ok(definition.input_schema)
    assert.ok(definition.result_schema)
  }
  assert.equal(normalizeReading('にっぽん ﾊﾞｼ'), 'ニッポンバシ')
  assert.equal(normalizeReading(' とうきょう Tokyo　 Medical Association ヲ ヨム '),
    'トウキョウTokyo Medical Associationヲヨム')
  assert.equal(normalizeReading('U.S. Army'), 'U.S. Army')
  assert.deepEqual(taskDefinition('reading_review', 1)?.parseResult({
    verdict: 'incorrect', corrected_reading: 'とおく Tokyo Medical Association ヘ',
  }), { verdict: 'incorrect', corrected_reading: 'トオクTokyo Medical Associationヘ' })
  assert.deepEqual(taskDefinition('reading_review', 1)?.parseResult({ verdict: 'incorrect', corrected_reading: 'にっぽんばし' }),
    { verdict: 'incorrect', corrected_reading: 'ニッポンバシ' })
  assert.throws(() => taskDefinition('reading_review', 1)?.parseResult({ verdict: 'invalid' }))
  const review = taskDefinition('reading_adjudication', 1)
  assert.deepEqual(review?.parseResult({
    decision: 'propose', proposal: { verdict: 'incorrect', corrected_reading: 'にっぽんばし' }, reason: '大阪の地名',
  }), { decision: 'propose', proposal: { verdict: 'incorrect', corrected_reading: 'ニッポンバシ' }, reason: '大阪の地名' })
  assert.throws(() => review?.parseResult({ decision: 'accept', choices: ['A', 'A'], reason: '重複' }))
  assert.throws(() => review?.parseResult({ decision: 'undecided', reason: ' ' }))
  const portal = await worker.fetch(new Request('http://localhost/api/v1/portal/config'), env)
  assert.deepEqual(await portal.json(), { configured: false, terms: null })
  const statics = await worker.fetch(new Request('http://localhost/join.txt'), env)
  assert.equal(await statics.text(), 'static')
})

test('the API requires a scoped bearer token and returns machine-readable rate errors', async () => {
  const token = newAgentToken()
  assert.match(token, /^aac_[\w-]{43}$/)
  assert.notEqual(token, newAgentToken())
  assert.match(await hashToken(token), /^[\da-f]{64}$/)
  const request = new Request('http://localhost/api/v1/tasks/claim', { method: 'POST' })
  const rejected = await worker.fetch(request, env)
  assert.equal(rejected.status, 401)
  assert.deepEqual(await rejected.json(), { error: { code: 'INVALID_TOKEN', retryable: false } })
  const limited = await worker.fetch(request, {
    ...env, API_RATE_LIMIT: { limit: async () => ({ success: false }) },
  })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('Retry-After'), '60')
})

test('a bounded claim miss returns a retry delay', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'busy' }))
  const response = await worker.fetch(new Request('http://localhost/api/v1/tasks/claim', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + newAgentToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: crypto.randomUUID(), request_id: crypto.randomUUID(), max_items: 20 }),
  }), { ...env, SUPABASE_URL: 'https://db.example.test', SUPABASE_SECRET_KEY: 'test' })
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('Retry-After'), '30')
  assert.deepEqual(await response.json(), { error: { code: 'TASKS_BUSY', retryable: true } })
})

test('token issuance errors expose the next eligibility time', async t => {
  const retryAt = new Date(Date.now() + 7_200_000).toISOString()
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 'P0001', message: 'TOKEN_ISSUANCE_LIMIT', details: retryAt,
  }, { status: 400 }))
  const rpc = rpcClient({ ...env, SUPABASE_URL: 'https://db.example.test', SUPABASE_SECRET_KEY: 'test-server-key' })
  const response = await rpc<Response>('token_create').catch(errorResponse)
  assert.equal(response.status, 429)
  assert.ok(Math.abs(Number(response.headers.get('Retry-After')) - 7_200) <= 1)
  assert.deepEqual(await response.json(), {
    error: { code: 'TOKEN_ISSUANCE_LIMIT', retryable: false, detail: { retry_at: retryAt } },
  })
})

test('GitHub login and callback use a server-side PKCE cookie; portal mutations require same origin', async t => {
  const production = 'https://corpus.example.test'
  const auth = 'https://auth.example.test'
  const configured = { ...env, APP_ORIGIN: production, SUPABASE_URL: auth,
    SUPABASE_PUBLISHABLE_KEY: 'test-publishable-key', SUPABASE_SECRET_KEY: 'test-server-key' }
  const originHeaders = { Origin: production }
  const rejected = await worker.fetch(new Request(production + '/auth/login', {
    method: 'POST', headers: { Origin: 'https://cross-site.example.test' },
  }), configured)
  assert.equal(rejected.status, 403)

  const login = await worker.fetch(new Request(production + '/auth/login', {
    method: 'POST', headers: originHeaders,
  }), configured)
  assert.equal(login.status, 303)
  const authorize = new URL(login.headers.get('Location')!)
  assert.equal(authorize.origin, auth)
  assert.equal(authorize.pathname, '/auth/v1/authorize')
  assert.equal(authorize.searchParams.get('provider'), 'github')
  assert.equal(authorize.searchParams.get('code_challenge_method'), 's256')
  const cookies = login.headers.getSetCookie()
  assert.ok(cookies.length)
  assert.ok(cookies.every(cookie => /HttpOnly/i.test(cookie) && /Secure/i.test(cookie) && /SameSite=Lax/i.test(cookie)))
  const header = cookies.map(value => value.split(';')[0]).join('; ')
  const callback = new URL(authorize.searchParams.get('redirect_to')!)
  assert.equal(callback.origin, production)
  assert.equal(callback.pathname, '/auth/callback')
  callback.searchParams.set('code', 'test-auth-code')
  const mock = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    assert.equal(url.origin, auth)
    assert.equal(url.pathname, '/auth/v1/token')
    assert.equal(url.searchParams.get('grant_type'), 'pkce')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.auth_code, 'test-auth-code')
    assert.ok(body.code_verifier.length >= 43)
    return Response.json({
      access_token: 'test-access-token', refresh_token: 'test-refresh-token', token_type: 'bearer', expires_in: 3600,
      user: { id: 'e2ca4d2c-597a-4db4-b9d5-4b4535fb2473', aud: 'authenticated' },
    })
  })
  const result = await worker.fetch(new Request(callback, { headers: { Cookie: header } }), configured)
  assert.equal(result.headers.get('Location'), '/#participate')
  assert.equal(mock.mock.callCount(), 1)
  assert.ok(result.headers.getSetCookie().some(cookie => cookie.startsWith('azc-session=')))
  assert.equal(result.headers.get('Cache-Control'), 'no-store')
})

test('public participation requires a GitHub identity; optional invitations use the verified GitHub ID', async t => {
  const { contributor } = await import('../worker/auth')
  const userId = 'e2ca4d2c-597a-4db4-b9d5-4b4535fb2473'
  const origin = 'https://corpus.example.test'
  const service = 'https://auth.example.test'
  const invited = { ...env, APP_ORIGIN: origin, SUPABASE_URL: service,
    SUPABASE_PUBLISHABLE_KEY: 'test-public-key', SUPABASE_SECRET_KEY: 'test-secret-key',
    PILOT_GITHUB_IDS: '10, 42' }
  const encodedSession = Buffer.from(JSON.stringify({
    access_token: 'test-access-token', refresh_token: 'test-refresh-token',
    expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: userId },
  })).toString('base64url')
  const request = new Request(origin + '/api/v1/stats/me', { headers: { Cookie: 'azc-session=base64-' + encodedSession } })
  let githubIdentity: string | undefined
  let rpcCalls = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.pathname === '/auth/v1/user') {
      return Response.json({ id: userId, user_metadata: { provider_id: '42', user_name: 'trial-user' },
        identities: githubIdentity ? [{ provider: 'github', id: githubIdentity }] : [] })
    }
    assert.equal(url.pathname, '/rest/v1/rpc/corpus_ensure_contributor')
    rpcCalls++
    return Response.json(userId)
  })
  const { PILOT_GITHUB_IDS: _, ...open } = invited
  await assert.rejects(contributor(request, open, new Headers()), /GITHUB_SIGN_IN_REQUIRED/)
  githubIdentity = '41'
  await assert.rejects(contributor(request, invited, new Headers()), /PILOT_INVITE_REQUIRED/)
  assert.equal(rpcCalls, 0)
  assert.equal(await contributor(request, open, new Headers()), userId)
  githubIdentity = '42'
  assert.equal(await contributor(request, invited, new Headers()), userId)
  assert.equal(rpcCalls, 2)
})

test('correction history requires a signed-in contributor', async () => {
  const configured = { ...env, SUPABASE_URL: 'https://auth.example.test',
    SUPABASE_PUBLISHABLE_KEY: 'test-publishable-key', SUPABASE_SECRET_KEY: 'test-server-key' }
  const result = await worker.fetch(new Request('https://corpus.example.test/api/v1/corrections/me'), configured)
  assert.equal(result.status, 401)
  assert.equal(result.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await result.json(), { error: { code: 'SIGN_IN_REQUIRED', retryable: false } })
})

test('only HTTPS reaches the production site or agent router', async () => {
  const http = 'http://corpus.example.test'
  const page = await worker.fetch(new Request(http + '/guide?lang=ja'), env)
  assert.equal(page.status, 308)
  assert.equal(page.headers.get('Location'), 'https://corpus.example.test/guide?lang=ja')
  assert.equal(await page.text(), '')
  const agent = await worker.fetch(new Request(http + '/api/v1/sessions', { method: 'POST' }), env)
  assert.equal(agent.status, 403)
  assert.deepEqual(await agent.json(), { error: { code: 'HTTPS_REQUIRED', retryable: false } })
  const api = await worker.fetch(new Request(http + '/api/v1/stats/public'), env)
  assert.equal(api.headers.get('Location'), 'https://corpus.example.test/api/v1/stats/public')
  const staticFile = await worker.fetch(new Request('https://corpus.example.test/'), env)
  assert.equal(await staticFile.text(), 'static')
  assert.equal(staticFile.headers.get('Strict-Transport-Security'), 'max-age=31536000')
  const local = await worker.fetch(new Request('http://127.0.0.1:8787/'), env)
  assert.equal(local.status, 200)
  assert.equal(local.headers.get('Strict-Transport-Security'), null)
})

test('public stats requests reuse a canonical edge snapshot across query strings', async t => {
  const origin = 'https://corpus.example.test'
  const stats = { total: 4, datasets: [{ slug: 'test' }] }
  const expiry = new Date(Date.now() + 40_000).toISOString()
  const cached = new Map<string, Response>()
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    match: async (key: Request) => cached.get(key.url)?.clone(),
    put: async (key: Request, value: Response) => { cached.set(key.url, value.clone()) },
  } } })
  t.after(() => Reflect.deleteProperty(globalThis, 'caches'))
  let rpcCalls = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit) => {
    assert.match(String(input), /\/rpc\/corpus_stats_public_cached$/)
    assert.equal(init.method, 'GET')
    rpcCalls++
    return Response.json({ stats, expires_at: expiry })
  })
  const configured = { ...env, SUPABASE_URL: 'https://db.example.test', SUPABASE_SECRET_KEY: 'test-secret' }
  const storage: Promise<unknown>[] = []
  const ctx = { waitUntil: (task: Promise<unknown>) => storage.push(task) }
  const publicStats = await worker.fetch(new Request(origin + '/api/v1/stats/public?ignored=true'), configured, ctx)
  assert.deepEqual(await publicStats.json(), stats)
  assert.match(publicStats.headers.get('Cache-Control') ?? '', /^public, max-age=(39|40)$/)
  await Promise.all(storage)
  const repeated = await worker.fetch(new Request(origin + '/api/v1/stats/public?also=ignored'), configured, ctx)
  assert.deepEqual(await repeated.json(), stats)
  const retired = await worker.fetch(new Request(origin + '/api/v1/datasets'), configured, ctx)
  assert.equal(retired.status, 404)
  assert.equal(rpcCalls, 1)
})


test('expired stats are served without asking Postgres to recompute them', async t => {
  const origin = 'https://corpus.example.test'
  const stats = { total: 4, datasets: [{ slug: 'test' }], leaderboard: [{ display_name: 'previously visible' }] }
  const expiry = new Date(Date.now() + 40_000).toISOString()
  const expired = new Date(Date.now() - 10_000).toISOString()
  let entry: Response | undefined
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    match: async () => entry?.clone(),
    put: async (_key: Request, value: Response) => { entry = value.clone() },
  } } })
  t.after(() => Reflect.deleteProperty(globalThis, 'caches'))
  let rpcCalls = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit) => {
    assert.match(String(input), /\/rpc\/corpus_stats_public_cached$/)
    assert.equal(init.method, 'GET')
    rpcCalls++
    return Response.json({ stats, expires_at: rpcCalls === 1 ? expired : expiry })
  })
  const configured = { ...env, SUPABASE_URL: 'https://db.example.test', SUPABASE_SECRET_KEY: 'test-secret' }
  const tasks: Promise<unknown>[] = []
  const ctx = { waitUntil: (task: Promise<unknown>) => tasks.push(task) }
  const request = () => new Request(origin + '/api/v1/stats/public')

  const previous = await worker.fetch(request(), configured, ctx)
  assert.equal(previous.headers.get('X-Corpus-Stats-Stale'), '1')
  assert.equal(previous.headers.get('Cache-Control'), 'public, max-age=0')
  assert.deepEqual(await previous.json(), { ...stats, stale: true, leaderboard: [], active_agents: 0 })
  assert.equal(tasks.length, 1)
  assert.equal((await worker.fetch(request(), configured, ctx)).headers.get('X-Corpus-Stats-Stale'), '1')
  assert.equal(tasks.length, 1)

  assert.equal(rpcCalls, 1)
  await Promise.all(tasks)
  entry = undefined
  const updated = await worker.fetch(request(), configured, ctx)
  assert.equal(updated.headers.get('X-Corpus-Stats-Stale'), null)
  assert.deepEqual(await updated.json(), stats)
})

test('a cold edge can show the saved public aggregates when the database is unavailable', async t => {
  const stats = { total: 4, datasets: [{ slug: 'test' }], leaderboard: [{ display_name: 'contributor' }], active_agents: 1,
    submitted_last_24h: 2, activity_as_of: '2026-11-30T13:00:00Z',
    activity: [{ starts_at: '2026-11-30T12:00:00Z', submitted: 2 }] }
  const snapshot = { stats, expires_at: new Date(Date.now() - 120_000).toISOString() }
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: 'PGRST000', message: 'unavailable' }, { status: 502 }))
  const configured = {
    ...env, SUPABASE_URL: 'https://db.example.test', SUPABASE_SECRET_KEY: 'test-secret',
    PUBLIC_STATS_FALLBACK: {
      get: async (key: string) => {
        assert.equal(key, 'public-stats')
        return snapshot
      },
      put: async () => assert.fail('must not replace the saved snapshot when the database is unavailable'),
    },
  }
  const result = await worker.fetch(new Request('https://corpus.example.test/api/v1/stats/public'), configured)
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('X-Corpus-Stats-Stale'), '1')
  assert.deepEqual(await result.json(), { ...stats, stale: true, leaderboard: [], active_agents: 0 })
})

test('token issuance accepts presets and custom counts through 100,000', () => {
  const input = { accept_terms: true, terms_version: 'test' }
  for (const quota of [1, 10, 200, 500, 2_000, 100_000]) assert.equal(issueRequest.parse({ ...input, quota }).quota, quota)
  for (const quota of [0, 1.5, 100_001]) assert.equal(issueRequest.safeParse({ ...input, quota }).success, false)
})

test('scheduled public statistics sync reads once and saves only anonymous aggregates', async t => {
  const stats = { total: 4, checked: 3, datasets: [], active_agents: 1, submitted_last_24h: 2,
    activity: [{ starts_at: '2026-11-30T12:00:00Z', submitted: 2 }], leaderboard: [{ display_name: 'contributor' }] }
  const saved: string[] = []
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit) => {
    assert.match(String(input), /\/rpc\/corpus_stats_public_cached$/)
    assert.equal(init.method, 'GET')
    calls++
    return Response.json({ stats, expires_at: new Date(Date.now() + 40_000).toISOString() })
  })
  await worker.scheduled(undefined, {
    ...env, SUPABASE_URL: 'https://db.example.test', SUPABASE_SECRET_KEY: 'test-secret',
    PUBLIC_STATS_FALLBACK: {
      get: async () => null,
      put: async (key, value) => {
        assert.equal(key, 'public-stats')
        saved.push(value)
      },
    },
  })
  assert.equal(calls, 1)
  assert.equal(saved.length, 1)
  assert.deepEqual(JSON.parse(saved[0]).stats, { ...stats, active_agents: 0, leaderboard: [] })
})

test('the health sample survives a DB read failure and retains only selected metrics', async t => {
  const time = Date.parse('2026-12-03T00:10:00.000Z')
  const storage = new Map<string, string>()
  t.mock.method(console, 'error', () => {})
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit) => {
    const path = new URL(String(input)).pathname
    if (path === '/rest/v1/rpc/corpus_stats_public_cached') {
      assert.equal(init.method, 'GET')
      return Response.json({ code: 'PGRST000' }, { status: 504 })
    }
    assert.equal(init.redirect, 'manual')
    if (path.startsWith('/auth/v1/admin/users/')) {
      return Response.json({ error_code: 'user_not_found', internal: 'private' }, { status: 404 })
    }
    assert.equal(path, '/customer/v1/privileged/metrics')
    return new Response([
      'node_cpu_seconds_total{cpu="0",mode="iowait"} 10',
      'node_cpu_seconds_total{cpu="1",mode="iowait"} 20',
      'node_disk_read_bytes_total{device="nvme0n1"} 2048',
      'node_boot_time_seconds 1796290000',
      'node_vmstat_pswpin 942',
      'node_vmstat_pswpout 0',
      'node_pressure_memory_stalled_seconds_total 3.5',
      'pg_stat_database_temp_bytes_total{datname="postgres"} 8192',
      'pg_stat_database_temp_bytes_total{datname="private-database"} 10000',
      'pg_unused_metric{user="private"} 50',
    ].join('\n'))
  })
  await assert.rejects(worker.scheduled({ scheduledTime: time }, {
    ...env, SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co', SUPABASE_SECRET_KEY: 'test-secret',
    PUBLIC_STATS_FALLBACK: {
      get: async () => null,
      put: async (key, value, options) => {
        assert.equal(options?.expirationTtl, 14 * 24 * 60 * 60)
        storage.set(key, value)
      },
    },
  }))
  assert.equal(storage.size, 1)
  const saved = JSON.parse(storage.get('db-health/v1/2026-12-03T00:10:00.000Z')!)
  assert.equal(saved.data_api.outcome, 'unavailable')
  assert.deepEqual(saved.auth.data, { db_lookup_ok: true })
  assert.deepEqual(saved.metrics.data, {
    'node_cpu_seconds_total.iowait': 30,
    'node_disk_read_bytes_total.nvme0n1': 2048,
    node_boot_time_seconds: 1796290000,
    node_vmstat_pswpin: 942,
    node_vmstat_pswpout: 0,
    node_pressure_memory_stalled_seconds_total: 3.5,
    pg_stat_database_temp_bytes_total: 8192,
  })
})

test('the health sample records upstream 504s without keeping response bodies', async t => {
  const time = Date.parse('2026-12-03T00:15:00.000Z')
  const storage = new Map<string, string>()
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (new URL(String(input)).pathname.startsWith('/rest/')) return Response.json(null)
    return new Response('internal upstream details', { status: 504 })
  })
  await worker.scheduled({ scheduledTime: time }, {
    ...env, SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co', SUPABASE_SECRET_KEY: 'test-secret',
    PUBLIC_STATS_FALLBACK: {
      get: async () => null,
      put: async (key, value) => { storage.set(key, value) },
    },
  })
  const raw = storage.get('db-health/v1/2026-12-03T00:15:00.000Z')!
  assert.doesNotMatch(raw, /internal upstream details|test-secret/)
  const saved = JSON.parse(raw)
  assert.equal(saved.data_api.outcome, 'empty')
  assert.equal(saved.auth.status, 504)
  assert.equal(saved.metrics.status, 504)
})
