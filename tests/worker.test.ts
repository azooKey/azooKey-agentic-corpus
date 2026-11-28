import assert from 'node:assert/strict'
import test from 'node:test'
import worker from '../worker/index'
import { hashToken, newAgentToken, type Env } from '../worker/database'
import { normalizeReading, taskDefinition } from '../shared/tasks'

const env: Env = {
  ASSETS: { fetch: async () => new Response('static') },
  API_RATE_LIMIT: { limit: async () => ({ success: true }) },
}
const context = { waitUntil() {} }

test('versioned schemas, data normalization, and unconfigured portal', async () => {
  const result = await worker.fetch(new Request('http://localhost/api/v1/task-definitions'), env, context)
  assert.equal(result.status, 200)
  const definitions = await result.json() as Record<string, unknown>[]
  assert.deepEqual(definitions.map(value => [value.task_type, value.version]), [['reading_review', 1]])
  assert.ok(definitions[0].input_schema)
  assert.ok(definitions[0].result_schema)
  assert.equal(normalizeReading('にっぽん ﾊﾞｼ'), 'ニッポンバシ')
  assert.deepEqual(taskDefinition('reading_review', 1)?.parseResult({ verdict: 'incorrect', corrected_reading: 'にっぽんばし' }),
    { verdict: 'incorrect', corrected_reading: 'ニッポンバシ' })
  assert.throws(() => taskDefinition('reading_review', 1)?.parseResult({ verdict: 'invalid' }))
  const portal = await worker.fetch(new Request('http://localhost/api/v1/portal/config'), env, context)
  assert.deepEqual(await portal.json(), { configured: false, terms: null })
  const statics = await worker.fetch(new Request('http://localhost/join.txt'), env, context)
  assert.equal(await statics.text(), 'static')
})

test('the API requires a scoped bearer token and returns machine-readable rate errors', async () => {
  const token = newAgentToken()
  assert.match(token, /^aac_[\w-]{43}$/)
  assert.notEqual(token, newAgentToken())
  assert.match(await hashToken(token), /^[\da-f]{64}$/)
  const request = new Request('http://localhost/api/v1/tasks/claim', { method: 'POST' })
  const rejected = await worker.fetch(request, env, context)
  assert.equal(rejected.status, 401)
  assert.deepEqual(await rejected.json(), { error: { code: 'INVALID_TOKEN', retryable: false } })
  const limited = await worker.fetch(request, {
    ...env, API_RATE_LIMIT: { limit: async () => ({ success: false }) },
  }, context)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('Retry-After'), '60')
})

test('GitHub login and callback use a server-side PKCE cookie; portal mutations require same origin', async t => {
  const production = 'https://corpus.example.test'
  const auth = 'https://auth.example.test'
  const configured = { ...env, APP_ORIGIN: production, SUPABASE_URL: auth,
    SUPABASE_PUBLISHABLE_KEY: 'test-publishable-key', SUPABASE_SECRET_KEY: 'test-server-key' }
  const originHeaders = { Origin: production }
  const rejected = await worker.fetch(new Request(production + '/auth/login', {
    method: 'POST', headers: { Origin: 'https://cross-site.example.test' },
  }), configured, context)
  assert.equal(rejected.status, 403)

  const login = await worker.fetch(new Request(production + '/auth/login', {
    method: 'POST', headers: originHeaders,
  }), configured, context)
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
  const result = await worker.fetch(new Request(callback, { headers: { Cookie: header } }), configured, context)
  assert.equal(result.headers.get('Location'), '/#participate')
  assert.equal(mock.mock.callCount(), 1)
  assert.ok(result.headers.getSetCookie().some(cookie => cookie.startsWith('azc-session=')))
  assert.equal(result.headers.get('Cache-Control'), 'no-store')
})
