import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const [origin, repo, output] = process.argv.slice(2)
if (!origin || !repo || !output) {
  throw new Error('Usage: node scripts/prepare-public-diff.mjs <corpus-origin> <owner/dataset> <output-directory>')
}

const sources = [
  { dataset: 'jawiki', revision: 'local-2025-02-04-v1' },
  { dataset: 'real-persona-chat', revision: 'v1.0.0-28d0b6b-readings-v1' },
]
const card = await readFile(new URL('../docs/huggingface-dataset-card.md', import.meta.url), 'utf8')
const cardDigest = createHash('sha256').update(card).digest('hex')

function assembleRow(row) {
  if (!['pending', 'provisional', 'verified', 'disputed'].includes(row.state)
      || !Array.isArray(row.proposals) || row.proposals.some(value => typeof value !== 'string' || !value)) {
    throw new Error('Unexpected publication facts')
  }
  const proposed_readings = [...new Set(row.proposals)].sort()
  const pending = row.state === 'pending' && proposed_readings.length === 1
  const verdict = row.verdict ?? (pending ? 'incorrect' : null)
  let reading = null
  if (verdict === 'correct') reading = row.initial_reading
  else if (row.state === 'verified' && verdict === 'incorrect') reading = row.verified_reading
  else if (pending) reading = proposed_readings[0]
  return { ...row, proposed_readings, verdict, reading, status: row.state === 'verified' ? 'verified' : 'checked' }
}

function encodeRow(row) {
  const { source_sample_id, source_group_id, task_version, text, initial_reading, reading,
    proposed_readings, verdict, quality_control_version, status } = row
  if (typeof source_sample_id !== 'string' || !source_sample_id || typeof text !== 'string' || !text.trim()
    || typeof source_group_id !== 'string' || !source_group_id.startsWith('https://')
    || !Number.isInteger(task_version) || typeof initial_reading !== 'string' || !initial_reading
    || !['checked', 'verified'].includes(status) || !['correct', 'incorrect', 'ambiguous', 'invalid', null].includes(verdict)
    || (verdict === 'correct' && reading !== initial_reading)
    || (['correct', 'incorrect'].includes(verdict) ? typeof reading !== 'string' || !reading : reading !== null)
    || !Array.isArray(proposed_readings) || proposed_readings.some(value => typeof value !== 'string' || !value)) {
    throw new Error('Unexpected reading row format')
  }
  return JSON.stringify({ source_sample_id, source_group_id, task_version, text, initial_reading, reading,
    proposed_readings, verdict, quality_control_version, status }) + '\n'
}

async function fetchForPublication(url, headers) {
  const retryableStatuses = new Set([408, 429, 500, 502, 503, 504])
  const retryDelays = [2_000, 5_000, 10_000]
  for (let attempt = 0; ; attempt++) {
    let delay = retryDelays[attempt]
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000), headers })
      if (!retryableStatuses.has(response.status) || attempt === retryDelays.length) {
        return { ok: response.ok, status: response.status, text: await response.text() }
      }
      const seconds = Number(response.headers.get('Retry-After'))
      if (Number.isFinite(seconds)) delay = Math.max(delay, Math.min(120_000, seconds * 1000))
      await response.body?.cancel()
      console.warn(`HTTP ${response.status} while reading ${url}; retrying.`)
    } catch (error) {
      if (attempt === retryDelays.length) throw new Error(`Failed to read ${url}`, { cause: error })
      console.warn(`Failed to read ${url}; retrying.`)
    }
    await wait(delay)
  }
}

async function prepareSnapshot({ dataset, revision }) {
  const destination = join(output, dataset)
  const previous = await fetchForPublication(`https://huggingface.co/datasets/${repo}/resolve/main/${dataset}/manifest.json`,
    { 'Cache-Control': 'no-cache' })
  if (!previous.ok && previous.status !== 404) throw new Error(`${dataset}: manifest returned HTTP ${previous.status}`)

  const url = new URL(`/api/v1/datasets/${dataset}/${revision}/reading-export`, origin)
  const counts = { checked: 0, verified: 0 }
  const digest = createHash('sha256')
  const file = await open(join(staging, dataset), 'wx')
  let metadata
  let after = ''
  let pages = 0
  try {
    do {
      if (after) url.searchParams.set('after', after)
      const response = await fetchForPublication(url)
      if (!response.ok) throw new Error(`${dataset}: export page returned HTTP ${response.status}`)
      const page = JSON.parse(response.text)
      const current = { name: page.name, source_url: page.source_url, license: page.license, attribution: page.attribution }
      if (page.dataset !== dataset || page.source_revision !== revision || !Array.isArray(page.items)
          || Object.values(current).some(value => typeof value !== 'string')
          || (metadata && JSON.stringify(metadata) !== JSON.stringify(current))) throw new Error('Unexpected export page')
      metadata = current
      let last = after
      const lines = []
      for (const fact of page.items) {
        if (typeof fact.id !== 'string' || fact.id <= last) throw new Error('Unordered export page')
        last = fact.id
        const row = assembleRow(fact)
        lines.push(encodeRow(row))
        counts[row.status]++
      }
      const chunk = lines.join('')
      digest.update(chunk)
      await file.writeFile(chunk)
      const next = page.next_cursor
      if (next !== null && (typeof next !== 'string' || next <= after || next < last)) throw new Error('Invalid export cursor')
      after = next
      pages++
    } while (after)
  } finally {
    await file.close()
  }
  const manifest = JSON.stringify({
    dataset, name: metadata.name, source_revision: revision, source_url: metadata.source_url,
    license: metadata.license, attribution: metadata.attribution, format_version: 5, readme_sha256: cardDigest,
    rows: counts.checked + counts.verified, status_counts: counts, sha256: digest.digest('hex'),
  }, null, 2) + '\n'
  const changed = !previous.ok || previous.text !== manifest
  if (changed) {
    await mkdir(destination, { recursive: true })
    await rename(join(staging, dataset), join(destination, 'data.jsonl'))
    await writeFile(join(destination, 'manifest.json'), manifest)
  }
  console.log(`${dataset}: ${pages} pages, ${counts.checked} checked, ${counts.verified} verified, changed=${changed}`)
  return changed
}

let changed = false
await mkdir(output, { recursive: true })
const staging = await mkdtemp(join(output, '.staging-'))
try {
  for (const source of sources) {
    if (await prepareSnapshot(source)) changed = true
  }
} finally {
  await rm(staging, { recursive: true, force: true })
}
if (changed) await writeFile(join(output, 'README.md'), card)
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`)
