import { z } from 'zod'
import {
  claimRequest, issueRequest, leaseRequest, profileRequest, revokeRequest, sessionRequest,
  submissionRequest, type PersonalStats, type PublicStats, type TokenSummary,
} from '../shared/protocol'
import { taskDefinition, taskDefinitions } from '../shared/tasks'
import { authAction, checkOrigin, contributor } from './auth'
import { hashToken, newAgentToken, rpcClient, type Env } from './database'
import { ApiError, errorResponse, json, readJson } from './http'
import { recordDatabaseHealth, shouldRecordHealth } from './db-health'

async function rateLimit(env: Env, key: string) {
  const { success } = await env.API_RATE_LIMIT.limit({ key })
  if (!success) throw new ApiError('RATE_LIMITED', 429, true)
}

function participationTerms(env: Env) {
  if (!env.TERMS_VERSION || !env.TERMS_URL) return null
  const isLocalPath = env.TERMS_URL.startsWith('/') && !env.TERMS_URL.startsWith('//')
  if (!isLocalPath && !env.TERMS_URL.startsWith('https://')) return null
  return { version: env.TERMS_VERSION, url: env.TERMS_URL }
}

async function agentRoute(request: Request, env: Env, path: string) {
  if (request.method !== 'POST') throw new ApiError('METHOD_NOT_ALLOWED', 405)
  const secret = request.headers.get('Authorization')?.match(/^Bearer (aac_[\w-]{43})$/i)?.[1]
  if (!secret) throw new ApiError('INVALID_TOKEN', 401)
  const hash = await hashToken(secret)
  await rateLimit(env, `agent:${hash}`)
  const rpc = rpcClient(env)
  if (path === '/api/v1/sessions') {
    const input = await readJson(request, sessionRequest)
    const supported = input.capabilities.filter(item => taskDefinition(item.task_type, item.version))
    const unique = [...new Map(supported.map(item => [`${item.task_type}/${item.version}`, item])).values()]
      .sort((left, right) => left.task_type.localeCompare(right.task_type) || left.version - right.version)
    if (!unique.length) throw new ApiError('UNSUPPORTED_TASK', 400)
    return json(await rpc('create_session', { p_hash: hash, p_request: input.request_id,
      p_harness: input.harness, p_model: input.model, p_model_version: input.model_version, p_capabilities: unique }))
  }
  if (path === '/api/v1/tasks/claim') {
    const input = await readJson(request, claimRequest)
    const result = await rpc<{ status?: string }>('claim', { p_hash: hash, p_session: input.session_id,
      p_request: input.request_id, p_max_items: input.max_items })
    if (result.status === 'busy') throw new ApiError('TASKS_BUSY', 503, true)
    return json(result)
  }
  if (path === '/api/v1/tasks/submit') {
    const input = await readJson(request, submissionRequest)
    const task = taskDefinition(input.task_type, input.task_version)
    if (!task) throw new ApiError('UNSUPPORTED_TASK', 400)
    const annotations = input.annotations.map((annotation, index) => {
      try {
        return { sample_id: annotation.sample_id, result: task.parseResult(annotation.result) }
      } catch (error) {
        if (!(error instanceof z.ZodError)) throw error
        throw new ApiError('INVALID_RESULT', 400, false, error.issues.map(issue => ({
          path: ['annotations', index, 'result', ...issue.path],
          message: issue.message,
        })))
      }
    }).sort((left, right) => left.sample_id.localeCompare(right.sample_id))
    if (new Set(annotations.map(item => item.sample_id)).size !== annotations.length) {
      throw new ApiError('INVALID_RESULTS', 400)
    }
    return json(await rpc('submit', { p_hash: hash, p_lease: input.lease_id,
      p_submission: input.submission_id, p_results: annotations,
      p_task_type: input.task_type, p_task_version: input.task_version }))
  }
  if (path === '/api/v1/tasks/heartbeat' || path === '/api/v1/tasks/release') {
    const input = await readJson(request, leaseRequest)
    return json(await rpc(path.endsWith('/heartbeat') ? 'heartbeat' : 'release', {
      p_hash: hash, p_lease: input.lease_id,
    }))
  }
  throw new ApiError('NOT_FOUND', 404)
}

async function portalRoute(request: Request, env: Env, headers: Headers, path: string) {
  const rpc = rpcClient(env)
  if (request.method === 'GET' && ['/api/v1/stats/me', '/api/v1/corrections/me'].includes(path)) {
    const id = await contributor(request, env, headers)
    if (path === '/api/v1/stats/me') {
      return json(await rpc<PersonalStats>('stats_me', { p_contributor: id }))
    }
    if (path === '/api/v1/corrections/me') {
      const offset = new URL(request.url).searchParams.get('offset') ?? '0'
      if (!/^(0|[1-9]\d{0,4})$/.test(offset) || Number(offset) > 10000) {
        throw new ApiError('INVALID_INPUT', 400)
      }
      return json(await rpc('corrections_me', { p_contributor: id, p_offset: Number(offset) }))
    }
  }
  if (request.method !== 'POST') throw new ApiError('METHOD_NOT_ALLOWED', 405)
  checkOrigin(request, env)
  const id = await contributor(request, env, headers)
  await rateLimit(env, `portal:${id}`)
  if (path === '/api/v1/portal/tokens') {
    const terms = participationTerms(env)
    if (!terms) throw new ApiError('PARTICIPATION_CLOSED', 503)
    const input = await readJson(request, issueRequest)
    if (input.terms_version !== terms.version) throw new ApiError('TERMS_CHANGED', 409)
    const token = newAgentToken()
    const parameters = { p_contributor: id, p_hash: await hashToken(token),
      p_quota: input.quota, p_terms_version: terms.version }
    const summary = input.replace_token_id
      ? await rpc<TokenSummary>('token_reissue', { ...parameters, p_previous: input.replace_token_id })
      : await rpc<TokenSummary>('token_create', parameters)
    return json({ token, summary }, 201)
  }
  if (path === '/api/v1/portal/tokens/revoke') {
    const input = await readJson(request, revokeRequest)
    return json(await rpc('token_revoke', { p_contributor: id, p_token: input.token_id }))
  }
  if (path === '/api/v1/portal/profile') {
    const input = await readJson(request, profileRequest)
    return json(await rpc('update_profile', { p_contributor: id, p_visible: input.show_on_leaderboard }))
  }
  throw new ApiError('NOT_FOUND', 404)
}

type WorkerContext = { waitUntil(task: Promise<unknown>): void }
type StatsSnapshot = { stats: PublicStats; expires_at: string }

const staleStatsCacheSeconds = 15
const statsFallbackKey = 'public-stats'
const statsFallbackInterval = 5 * 60 * 1_000

function statsAge(snapshot: StatsSnapshot) {
  return Date.parse(snapshot.expires_at) - Date.now()
}

function statsCacheControl(snapshot: StatsSnapshot) {
  return `public, max-age=${Math.max(0, Math.floor(statsAge(snapshot) / 1000))}`
}

async function saveStatsFallback(env: Env, snapshot: StatsSnapshot) {
  const storage = env.PUBLIC_STATS_FALLBACK
  if (!storage) return

  const previous = await storage.get(statsFallbackKey, 'json') as StatsSnapshot | null
  if (previous && Date.parse(snapshot.expires_at) - Date.parse(previous.expires_at) < statsFallbackInterval) return
  const stats = { ...snapshot.stats, leaderboard: [], active_agents: 0 }
  await storage.put(statsFallbackKey, JSON.stringify({ stats, expires_at: snapshot.expires_at }))
}

async function publicStats(request: Request, env: Env, datasetsOnly: boolean, ctx?: WorkerContext) {
  const cache = (globalThis.caches as CacheStorage & { default?: Cache } | undefined)?.default
  const cacheKey = new Request(new URL('/api/_cache/public-stats-v1', request.url))
  const cached: StatsSnapshot | undefined = await cache?.match(cacheKey)
    .then(response => response?.json()).catch(() => undefined)
  let snapshot = cached
  if (!snapshot) {
    const rpc = rpcClient(env)
    try {
      snapshot = await rpc<StatsSnapshot | null>('stats_public_cached', undefined, { readOnly: true, signal: AbortSignal.timeout(5_000) }) ?? undefined
      if (!snapshot) throw new ApiError('DATABASE_UNAVAILABLE', 503, true)
    } catch (error) {
      const previous = await env.PUBLIC_STATS_FALLBACK?.get(statsFallbackKey, 'json').catch(() => null) as StatsSnapshot | null
      if (!previous) throw error
      snapshot = { stats: previous.stats, expires_at: new Date().toISOString() }
    }

    if (ctx) {
      const cacheControl = statsAge(snapshot) > 0
        ? statsCacheControl(snapshot)
        : `public, max-age=${staleStatsCacheSeconds}`
      ctx.waitUntil(cache?.put(cacheKey, json(snapshot, 200, cacheControl)).catch(() => {}) ?? Promise.resolve())
    }
  }
  const stale = statsAge(snapshot) <= 0
  const stats = stale ? { ...snapshot.stats, stale: true, leaderboard: [], active_agents: 0 } : snapshot.stats
  if (env.PUBLIC_DIFF_DATASET && env.PUBLIC_DIFF_REPO && /^[\w.-]+\/[\w.-]+$/.test(env.PUBLIC_DIFF_REPO)) {
    const publishedDatasets = new Set(env.PUBLIC_DIFF_DATASET.split(',').map(entry => entry.trim()))
    for (const dataset of stats.datasets) {
      if (publishedDatasets.has(`${dataset.slug}/${dataset.revision}`)) {
        dataset.corrections_url = `https://huggingface.co/datasets/${env.PUBLIC_DIFF_REPO}`
      }
    }
  }
  const response = json(datasetsOnly ? stats.datasets : stats, 200, statsCacheControl(snapshot))
  if (stale) response.headers.set('X-Corpus-Stats-Stale', '1')
  return response
}

async function route(request: Request, env: Env, headers: Headers, ctx?: WorkerContext) {
  const { pathname } = new URL(request.url)
  if (pathname.startsWith('/auth/')) {
    if (pathname === '/auth/callback' && request.method === 'GET') return authAction(request, env, headers, pathname)
    if (['/auth/login', '/auth/logout'].includes(pathname) && request.method === 'POST') {
      await rateLimit(env, `auth:${request.headers.get('CF-Connecting-IP') ?? 'local'}`)
      return authAction(request, env, headers, pathname)
    }
    throw new ApiError('NOT_FOUND', 404)
  }
  if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
  await rateLimit(env, `ip:${request.headers.get('CF-Connecting-IP') ?? 'local'}`)
  if (pathname === '/api/v1/task-definitions' && request.method === 'GET') {
    return json(taskDefinitions.map(task => ({
      task_type: task.task_type, version: task.version, title: task.title, guidelines: task.guidelines,
      input_schema: z.toJSONSchema(task.input, { io: 'input' }),
      result_schema: z.toJSONSchema(task.result, { io: 'input' }),
    })), 200, 'public, max-age=300')
  }
  if (pathname === '/api/v1/portal/config' && request.method === 'GET') {
    return json({ configured: Boolean(env.SUPABASE_URL && env.SUPABASE_PUBLISHABLE_KEY && env.SUPABASE_SECRET_KEY),
      terms: participationTerms(env) })
  }
  const exportPage = pathname.match(/^\/api\/v1\/datasets\/([a-z0-9-]{1,64})\/([a-zA-Z0-9._-]{1,80})\/reading-export$/)
  if (exportPage && request.method === 'GET') {
    const after = new URL(request.url).searchParams.get('after')
    if (after !== null && !z.uuid().safeParse(after).success) throw new ApiError('INVALID_INPUT', 400)
    const page = await rpcClient(env)('reading_export_page', {
      p_slug: exportPage[1], p_revision: exportPage[2], p_after: after,
    })
    if (!page) throw new ApiError('NOT_FOUND', 404)
    return json(page)
  }
  const readings = pathname.match(/^\/api\/v1\/datasets\/([a-z0-9-]{1,64})\/([a-zA-Z0-9._-]{1,80})\/readings$/)
  if (readings && request.method === 'GET') {
    const part = new URL(request.url).searchParams.get('part')
    if (!part || !/^\d{1,2}$/.test(part) || Number(part) >= 64) throw new ApiError('INVALID_INPUT', 400)
    const page = await rpcClient(env)('public_readings', { p_slug: readings[1], p_revision: readings[2], p_part: Number(part) })
    if (!page) throw new ApiError('NOT_FOUND', 404)
    return json(page)
  }
  const diff = pathname.match(/^\/api\/v1\/datasets\/([a-z0-9-]{1,64})\/([a-zA-Z0-9._-]{1,80})\/corrections$/)
  if (diff && request.method === 'GET') {
    const shard = new URL(request.url).searchParams.get('shard')
    if (shard !== null && !/^[0-9a-f]$/.test(shard)) throw new ApiError('INVALID_INPUT', 400)
    const params = { p_slug: diff[1], p_revision: diff[2] }
    const rpc = rpcClient(env)
    const snapshot = shard === null ? await rpc('public_diff', params)
      : await rpc('public_diff_shard', { ...params, p_shard: shard })
    if (!snapshot) throw new ApiError('NOT_FOUND', 404)
    return json(snapshot)
  }
  if (['/api/v1/stats/public', '/api/v1/datasets'].includes(pathname) && request.method === 'GET') {
    return publicStats(request, env, pathname.endsWith('/datasets'), ctx)
  }
  if (['/api/v1/stats/me', '/api/v1/corrections/me'].includes(pathname) || pathname.startsWith('/api/v1/portal/')) {
    return portalRoute(request, env, headers, pathname)
  }
  if (pathname === '/api/v1/sessions' || pathname.startsWith('/api/v1/tasks/')) return agentRoute(request, env, pathname)
  throw new ApiError('NOT_FOUND', 404)
}

export default {
  async scheduled(controller: { scheduledTime: number } | undefined, env: Env) {
    const start = Date.now()
    const snapshot = Promise.resolve().then(() => rpcClient(env)<StatsSnapshot | null>('stats_public_cached', undefined,
      { readOnly: true, signal: AbortSignal.timeout(10_000) }))
    const sync = snapshot.then(async value => {
      if (value && statsAge(value) > 0) await saveStatsFallback(env, value)
    })
    if (!controller || !shouldRecordHealth(controller.scheduledTime, env)) return sync

    const dataApi = snapshot.then(value => ({
      elapsed_ms: Date.now() - start,
      outcome: value ? 'ok' as const : 'empty' as const,
      stats_as_of: value?.stats.activity_as_of,
    }), () => ({ elapsed_ms: Date.now() - start, outcome: 'unavailable' as const }))
    const [statsResult, healthResult] = await Promise.allSettled([
      sync, recordDatabaseHealth(env, controller.scheduledTime, dataApi),
    ])
    if (healthResult.status === 'rejected') console.error('Database health sample could not be saved')
    if (statsResult.status === 'rejected') throw statsResult.reason
  },

  async fetch(request: Request, env: Env, ctx?: WorkerContext): Promise<Response> {
    const url = new URL(request.url)
    const secure = url.protocol === 'https:'
    if (!secure && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      const agent = url.pathname === '/api/v1/sessions' || url.pathname.startsWith('/api/v1/tasks/')
      if (agent || request.headers.has('Authorization') || !['GET', 'HEAD'].includes(request.method)) {
        return errorResponse(new ApiError('HTTPS_REQUIRED', 403))
      }
      url.protocol = 'https:'
      url.port = ''
      return new Response(null, { status: 308, headers: { Location: url.href } })
    }
    const headers = new Headers()
    let response: Response
    try {
      response = await route(request, env, headers, ctx)
    } catch (error) {
      if (!(error instanceof ApiError)) console.error('Unexpected request error', error instanceof Error ? error.name : 'unknown')
      response = errorResponse(error)
    }
    const cookies = headers.getSetCookie()
    if (!secure && !cookies.length) return response
    const next = new Response(response.body, response)
    if (secure) next.headers.set('Strict-Transport-Security', 'max-age=31536000')
    for (const cookie of cookies) next.headers.append('Set-Cookie', cookie)
    if (cookies.length) next.headers.set('Cache-Control', 'no-store')
    return next
  },
}
