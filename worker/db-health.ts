import type { Env } from './database'

const sampleIntervalMs = 5 * 60_000
const sampleRetentionSeconds = 14 * 24 * 60 * 60
const missingUserId = '00000000-0000-4000-8000-000000000000'
const trackedMetrics = new Set([
  'node_boot_time_seconds', 'node_load1', 'node_load5', 'node_cpu_seconds_total',
  'node_vmstat_pswpin', 'node_vmstat_pswpout', 'node_vmstat_pgmajfault', 'node_vmstat_oom_kill',
  'node_pressure_memory_waiting_seconds_total', 'node_pressure_memory_stalled_seconds_total',
  'node_pressure_io_waiting_seconds_total', 'node_pressure_io_stalled_seconds_total',
  'node_memory_MemAvailable_bytes', 'node_memory_MemTotal_bytes',
  'node_memory_SwapFree_bytes', 'node_memory_SwapTotal_bytes',
  'node_disk_reads_completed_total', 'node_disk_writes_completed_total',
  'node_disk_read_bytes_total', 'node_disk_written_bytes_total',
  'node_disk_io_time_seconds_total',
  'pg_stat_database_numbackends', 'pg_stat_database_temp_bytes',
  'pg_stat_database_temp_bytes_total', 'pg_stat_database_temp_files',
  'pg_stat_database_temp_files_total', 'pg_stat_wal_wal_bytes',
  'pg_stat_wal_wal_bytes_total',
])

type DataApiMeasurement = {
  elapsed_ms: number
  outcome: 'ok' | 'unavailable' | 'empty'
  stats_as_of?: string
}

export function shouldRecordHealth(scheduledTime: number | undefined, env: Env) {
  return scheduledTime !== undefined && Number.isFinite(scheduledTime)
    && Math.floor(scheduledTime / 60_000) % 5 === 0 && Boolean(env.PUBLIC_STATS_FALLBACK)
}

function summarizeMetrics(body: string) {
  const metrics: Record<string, number> = {}
  for (const line of body.split('\n')) {
    const match = /^([a-zA-Z0-9_]+)(?:\{([^}]*)\})?\s+([^\s]+)/.exec(line)
    if (!match || !trackedMetrics.has(match[1])) continue
    const [, name, labels = '', sample] = match
    const value = Number(sample)
    if (!Number.isFinite(value) || value < 0) continue
    if (name.startsWith('pg_stat_database_') && !/(?:^|,)datname="postgres"(?:,|$)/.test(labels)) continue

    let key = name
    if (name === 'node_cpu_seconds_total') {
      const mode = /(?:^|,)mode="([a-z_]+)"(?:,|$)/.exec(labels)?.[1]
      if (!mode) continue
      key += '.' + mode
    }
    if (name.startsWith('node_disk_')) {
      const device = /(?:^|,)device="([a-zA-Z0-9_.-]{1,32})"(?:,|$)/.exec(labels)?.[1]
      if (!device) continue
      key += '.' + device
    }
    metrics[key] = (metrics[key] ?? 0) + value
  }
  return metrics
}

async function measure<T>(url: URL, headers: HeadersInit, timeoutMs: number,
  decode: (response: Response) => Promise<T | null>) {
  const start = Date.now()
  let status: number | null = null
  try {
    const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    status = response.status
    const data = await decode(response)
    return { status, elapsed_ms: Date.now() - start, data }
  } catch (error) {
    return { status, elapsed_ms: Date.now() - start, data: null,
      error: error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'request_failed' }
  }
}

export async function recordDatabaseHealth(env: Env, scheduledTime: number, dataApi: Promise<DataApiMeasurement>) {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY, PUBLIC_STATS_FALLBACK } = env
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !PUBLIC_STATS_FALLBACK) return
  const origin = new URL(SUPABASE_URL)
  if (origin.protocol !== 'https:' || !/^[a-z0-9]{20}\.supabase\.co$/.test(origin.host)
    || origin.username || origin.password) return

  const [data_api, auth, metrics] = await Promise.all([
    dataApi,
    measure(new URL('/auth/v1/admin/users/' + missingUserId, origin), {
      apikey: SUPABASE_SECRET_KEY, Authorization: 'Bearer ' + SUPABASE_SECRET_KEY,
    }, 40_000, async response => {
      if (response.status !== 404) {
        await response.body?.cancel()
        return null
      }
      const problem = await response.json() as { code?: string; error_code?: string } | null
      return { db_lookup_ok: problem?.code === 'user_not_found' || problem?.error_code === 'user_not_found' }
    }),
    measure(new URL('/customer/v1/privileged/metrics', origin), {
      Authorization: 'Basic ' + btoa('service_role:' + SUPABASE_SECRET_KEY),
    }, 22_000, async response => {
      if (response.ok) return summarizeMetrics(await response.text())
      await response.body?.cancel()
      return null
    }),
  ])
  const sampled_at = new Date(Math.floor(scheduledTime / sampleIntervalMs) * sampleIntervalMs).toISOString()
  await PUBLIC_STATS_FALLBACK.put('db-health/v1/' + sampled_at, JSON.stringify({ sampled_at, data_api, auth, metrics }),
    { expirationTtl: sampleRetentionSeconds })
}
