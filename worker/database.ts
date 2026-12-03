import { createClient, type PostgrestError } from '@supabase/supabase-js'
import { ApiError } from './http'

export interface Env {
  ASSETS: { fetch(input: Request): Promise<Response> }
  API_RATE_LIMIT: { limit(input: { key: string }): Promise<{ success: boolean }> }
  SUPABASE_URL?: string
  SUPABASE_PUBLISHABLE_KEY?: string
  SUPABASE_SECRET_KEY?: string
  APP_ORIGIN?: string
  TERMS_VERSION?: string
  TERMS_URL?: string
  PILOT_GITHUB_IDS?: string
  PUBLIC_DIFF_DATASET?: string
  PUBLIC_DIFF_REPO?: string
  PUBLIC_STATS_FALLBACK?: {
    get(key: string, type: 'json'): Promise<unknown>
    put(key: string, value: string, options?: { expirationTtl: number }): Promise<void>
  }
}

const errors: Record<string, number> = {
  INVALID_TOKEN: 401,
  CONTRIBUTOR_DISABLED: 403,
  SESSION_NOT_FOUND: 404,
  SESSION_QUOTA_EXHAUSTED: 409,
  SESSION_TOKEN_LIMIT: 429,
  SESSION_CONTRIBUTOR_LIMIT: 429,
  LEASE_NOT_FOUND: 404,
  TOKEN_NOT_FOUND: 404,
  TOKEN_QUOTA_REMAINING: 409,
  REQUEST_CONFLICT: 409,
  ACTIVE_LEASE: 409,
  ACTIVE_TOKEN: 409,
  LEASE_INACTIVE: 409,
  DATASET_UNAVAILABLE: 409,
  TASK_VERSION_MISMATCH: 409,
  UNSUPPORTED_TASK: 400,
  SAMPLE_NOT_IN_LEASE: 400,
  INVALID_RESULTS: 400,
  TOKEN_ISSUANCE_LIMIT: 429,
}

function databaseError(error: PostgrestError) {
  if (error.code === 'P0001' && Object.hasOwn(errors, error.message)) {
    if (error.message === 'TOKEN_ISSUANCE_LIMIT' && error.details) {
      const retryAt = new Date(error.details)
      if (Number.isFinite(retryAt.getTime())) {
        return new ApiError(error.message, errors[error.message], false, { retry_at: retryAt.toISOString() }, retryAt)
      }
    }
    return new ApiError(error.message, errors[error.message])
  }
  console.error('Supabase RPC failure', error.code || 'network')
  return new ApiError('DATABASE_UNAVAILABLE', 503, true)
}

export function rpcClient(env: Env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    throw new ApiError('SERVICE_NOT_CONFIGURED', 503)
  }
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  return async <T = unknown>(name: string, parameters?: Record<string, unknown>,
    options?: { signal?: AbortSignal; readOnly?: boolean }): Promise<T> => {
    const request = client.rpc(`corpus_${name}`, parameters, { get: options?.readOnly })
    if (options?.signal) request.abortSignal(options.signal).retry(false)
    const { data, error } = await request
    if (error) throw databaseError(error)
    return data as T
  }
}

export async function hashToken(secret: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('')
}

export function newAgentToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return `aac_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')}`
}
