import { createServerClient } from '@supabase/ssr'
import { parseCookie, stringifySetCookie } from 'cookie'
import { ApiError, redirect } from './http'
import { rpcClient, type Env } from './database'

export function authClient(request: Request, env: Env, outgoing: Headers) {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    throw new ApiError('SERVICE_NOT_CONFIGURED', 503)
  }
  const cookies = parseCookie(request.headers.get('Cookie') ?? '')
  const requestUrl = new URL(request.url)
  const secure = requestUrl.protocol === 'https:'
  if (!secure && !['localhost', '127.0.0.1', '[::1]'].includes(requestUrl.hostname)) {
    throw new ApiError('HTTPS_REQUIRED', 400)
  }
  return createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    cookieOptions: { name: 'azc-session' },
    cookies: {
      getAll: () => Object.entries(cookies)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .map(([name, value]) => ({ name, value })),
      setAll: next => {
        for (const { name, value, options } of next) {
          cookies[name] = value
          outgoing.append('Set-Cookie', stringifySetCookie({ name, value, ...options,
            secure, httpOnly: true, sameSite: 'lax', path: '/' }))
        }
      },
    },
  })
}

export function checkOrigin(request: Request, env: Env) {
  const origin = new URL(request.url).origin
  if (request.headers.get('Origin') !== origin || (env.APP_ORIGIN && env.APP_ORIGIN !== origin)) {
    throw new ApiError('INVALID_ORIGIN', 403)
  }
}

export async function authAction(request: Request, env: Env, outgoing: Headers, path: string) {
  const origin = new URL(request.url).origin
  if (env.APP_ORIGIN && env.APP_ORIGIN !== origin) throw new ApiError('INVALID_ORIGIN', 403)
  const client = authClient(request, env, outgoing)
  if (path === '/auth/callback') {
    const parameters = new URL(request.url).searchParams
    const code = parameters.get('code')
    const flowId = parameters.get('sb_flow_id')
    if (code) {
      const { error } = await client.auth.exchangeCodeForSession(code, flowId ? { flowId } : undefined)
      if (!error) return redirect('/#participate')
    }
    return redirect('/?auth_error=callback#participate')
  }
  checkOrigin(request, env)
  if (path === '/auth/logout') {
    const { error } = await client.auth.signOut({ scope: 'local' })
    if (error && error.name !== 'AuthSessionMissingError') throw new ApiError('AUTH_UNAVAILABLE', 503, true)
    return redirect('/#participate')
  }
  const { data, error } = await client.auth.signInWithOAuth({
    provider: 'github',
    options: { redirectTo: `${origin}/auth/callback`, skipBrowserRedirect: true },
  })
  return !error && data.url ? redirect(data.url) : redirect('/?auth_error=login#participate')
}

export async function contributor(request: Request, env: Env, outgoing: Headers) {
  const client = authClient(request, env, outgoing)
  const { data, error } = await client.auth.getUser()
  if (error && !['AuthSessionMissingError', 'AuthApiError'].includes(error.name)) {
    throw new ApiError('AUTH_UNAVAILABLE', 503, true)
  }
  if (error?.status && error.status >= 500) throw new ApiError('AUTH_UNAVAILABLE', 503, true)
  if (!data.user) throw new ApiError('SIGN_IN_REQUIRED', 401)
  const githubIdentities = data.user.identities?.filter(identity => identity.provider === 'github') ?? []
  if (!githubIdentities.length) throw new ApiError('GITHUB_SIGN_IN_REQUIRED', 403)
  if (env.PILOT_GITHUB_IDS !== undefined) {
    const allowed = env.PILOT_GITHUB_IDS.split(',').map(id => id.trim()).filter(Boolean)
    const eligible = githubIdentities.some(identity => allowed.includes(identity.id))
    if (!eligible) throw new ApiError('PILOT_INVITE_REQUIRED', 403)
  }
  const metadata = data.user.user_metadata
  const username = [metadata.user_name, metadata.preferred_username]
    .find(value => typeof value === 'string' && /^[a-z\d-]{1,39}$/i.test(value))
  const fallback = `参加者 ${data.user.id.slice(0, 8)}`
  const rpc = rpcClient(env)
  return rpc<string>('ensure_contributor', { p_auth_user: data.user.id, p_display_name: username ?? fallback })
}
