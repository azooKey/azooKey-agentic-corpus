import { z } from 'zod'
import {
  claimRequest, issueRequest, leaseRequest, profileRequest, revokeRequest, sessionRequest,
  submissionRequest, type PersonalStats, type TokenSummary,
} from '../shared/protocol'
import { taskDefinition, taskDefinitions } from '../shared/tasks'
import { authAction, checkOrigin, contributor } from './auth'
import { hashToken, newAgentToken, rpcClient, type Env } from './database'
import { ApiError, errorResponse, json, readJson } from './http'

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
  if (request.method === 'GET' && path === '/api/v1/stats/me') {
    const id = await contributor(request, env, headers)
    return json(await rpc<PersonalStats>('stats_me', { p_contributor: id }))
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
    const summary = await rpc<TokenSummary>('token_create', { p_contributor: id,
      p_hash: await hashToken(token), p_quota: input.quota, p_terms_version: terms.version })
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

type Context = { waitUntil(promise: Promise<unknown>): void }

async function publicStats(request: Request, env: Env, context: Context, datasetsOnly: boolean) {
  const cache = (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default
  const cacheKey = new Request(new URL('/api/v1/stats/public', request.url))
  const cached = await cache?.match(cacheKey)
  const stats = cached ? await cached.json() : await rpcClient(env)('stats_public')
  if (!cached && cache) {
    context.waitUntil(cache.put(cacheKey, json(stats, 200, 'public, max-age=60')).catch(() => {}))
  }
  return json(datasetsOnly ? (stats as { datasets: unknown }).datasets : stats, 200, 'public, max-age=60')
}

async function route(request: Request, env: Env, context: Context, headers: Headers) {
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
  if (['/api/v1/stats/public', '/api/v1/datasets'].includes(pathname) && request.method === 'GET') {
    return publicStats(request, env, context, pathname.endsWith('/datasets'))
  }
  if (pathname === '/api/v1/stats/me' || pathname.startsWith('/api/v1/portal/')) {
    return portalRoute(request, env, headers, pathname)
  }
  if (pathname === '/api/v1/sessions' || pathname.startsWith('/api/v1/tasks/')) return agentRoute(request, env, pathname)
  throw new ApiError('NOT_FOUND', 404)
}

export default {
  async fetch(request: Request, env: Env, context: Context): Promise<Response> {
    const headers = new Headers()
    let response: Response
    try {
      response = await route(request, env, context, headers)
    } catch (error) {
      if (!(error instanceof ApiError)) console.error('Unexpected request error', error instanceof Error ? error.name : 'unknown')
      response = errorResponse(error)
    }
    const cookies = headers.getSetCookie()
    if (!cookies.length) return response
    const next = new Response(response.body, response)
    for (const cookie of cookies) next.headers.append('Set-Cookie', cookie)
    next.headers.set('Cache-Control', 'no-store')
    return next
  },
}
