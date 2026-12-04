import type { ZodType } from 'zod'

export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryable = false,
    readonly detail?: unknown,
    readonly retryAt?: Date,
  ) {
    super(code)
  }
}

const maxBodyBytes = 192 * 1024

export async function readJson<T>(request: Request, schema: ZodType<T>): Promise<T> {
  if (request.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json') {
    throw new ApiError('JSON_REQUIRED', 415)
  }
  if (Number(request.headers.get('Content-Length')) > maxBodyBytes) {
    throw new ApiError('PAYLOAD_TOO_LARGE', 413)
  }
  const reader = request.body?.getReader()
  if (!reader) throw new ApiError('INVALID_JSON', 400)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let body = ''
  let parsed: unknown
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.length
      if (bytes > maxBodyBytes) {
        await reader.cancel()
        throw new ApiError('PAYLOAD_TOO_LARGE', 413)
      }
      body += decoder.decode(value, { stream: true })
    }
    parsed = JSON.parse(body + decoder.decode())
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError('INVALID_JSON', 400)
  } finally {
    reader.releaseLock()
  }
  const validated = schema.safeParse(parsed)
  if (!validated.success) {
    throw new ApiError('INVALID_INPUT', 400, false, validated.error.issues.map(issue => ({
      path: issue.path,
      message: issue.message,
    })))
  }
  return validated.data
}

export function json(value: unknown, status = 200, cache = 'no-store') {
  const response = Response.json(value, { status, headers: { 'Cache-Control': cache } })
  response.headers.set('X-Content-Type-Options', 'nosniff')
  return response
}

export function errorResponse(error: unknown) {
  const failure = error instanceof ApiError ? error : new ApiError('INTERNAL_ERROR', 500, true)
  const response = json({
    error: { code: failure.code, retryable: failure.retryable, detail: failure.detail },
  }, failure.status)
  if (failure.status === 429) {
    const seconds = failure.retryAt ? Math.max(1, Math.ceil((failure.retryAt.getTime() - Date.now()) / 1_000)) : 60
    response.headers.set('Retry-After', String(seconds))
  }
  if (failure.code === 'TASKS_BUSY') response.headers.set('Retry-After', '30')
  return response
}

export function redirect(location: string) {
  return new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } })
}
