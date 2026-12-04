import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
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
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000), headers })
      if (!retryableStatuses.has(response.status) || attempt === retryDelays.length) {
        return { ok: response.ok, status: response.status, text: await response.text() }
      }
      await response.body?.cancel()
      console.warn(`HTTP ${response.status} while reading ${url}; retrying.`)
    } catch (error) {
      if (attempt === retryDelays.length) throw new Error(`Failed to read ${url}`, { cause: error })
      console.warn(`Failed to read ${url}; retrying.`)
    }
    await wait(retryDelays[attempt])
  }
}

async function readSource(dataset, revision) {
  const url = new URL(`/api/v1/datasets/${dataset}/${revision}/readings`, origin)
  const items = []
  const seen = new Set()
  const counts = { checked: 0, verified: 0 }
  let metadata
  for (let part = 0; part < 64; part++) {
    url.searchParams.set('part', String(part))
    const response = await fetchForPublication(url)
    if (!response.ok) throw new Error(`${dataset}/${part}: reading corrections failed (HTTP ${response.status})`)
    const page = JSON.parse(response.text)
    if (page.part !== part || page.format_version !== 1 || page.dataset !== dataset || page.source_revision !== revision
      || !Array.isArray(page.items)) {
      throw new Error(`${dataset}/${part}: unexpected correction snapshot format`)
    }
    const { name, source_url, license, attribution } = page
    const current = { name, source_url, license, attribution }
    if (Object.values(current).some(value => typeof value !== 'string')
      || (metadata && Object.keys(current).some(key => current[key] !== metadata[key]))) {
      throw new Error(`${dataset}/${part}: inconsistent correction snapshot metadata`)
    }
    metadata = current
    for (const item of page.items) {
      const line = encodeRow(item)
      const key = JSON.stringify([item.source_sample_id, item.task_version])
      if (seen.has(key)) throw new Error(`${dataset}: duplicate sample ${key}`)
      seen.add(key)
      counts[item.status]++
      items.push(line)
    }
  }
  return { ...metadata, jsonl: items.join(''), counts }
}

async function prepareSnapshot({ dataset, revision }) {
  const manifestPath = `${dataset}/manifest.json`
  const [snapshot, previous] = await Promise.all([
    readSource(dataset, revision),
    fetchForPublication(`https://huggingface.co/datasets/${repo}/resolve/main/${manifestPath}`, { 'Cache-Control': 'no-cache' }),
  ])
  if (!previous.ok && previous.status !== 404) {
    throw new Error(`${dataset}: reading the published manifest failed (HTTP ${previous.status})`)
  }
  const { jsonl, counts, name, source_url, license, attribution } = snapshot
  const manifest = JSON.stringify({
    dataset, name, source_revision: revision, source_url, license, attribution, format_version: 5,
    readme_sha256: cardDigest,
    rows: counts.checked + counts.verified, status_counts: counts,
    sha256: createHash('sha256').update(jsonl).digest('hex'),
  }, null, 2) + '\n'
  const changed = !previous.ok || previous.text !== manifest
  console.log(`${dataset}: ${counts.checked} checked and ${counts.verified} verified samples; ${changed ? 'upload needed' : 'no upload needed'}.`)
  return { dataset, jsonl, manifest, changed }
}

// Validate every source before writing any files for the Hugging Face commit.
const changedSnapshots = []
for (const source of sources) {
  const snapshot = await prepareSnapshot(source)
  if (snapshot.changed) changedSnapshots.push(snapshot)
}
if (changedSnapshots.length) {
  await Promise.all(changedSnapshots.map(async ({ dataset, jsonl, manifest }) => {
    const destination = join(output, dataset)
    await mkdir(destination, { recursive: true })
    await Promise.all([
      writeFile(join(destination, 'data.jsonl'), jsonl),
      writeFile(join(destination, 'manifest.json'), manifest),
    ])
  }))
  await writeFile(join(output, 'README.md'), card)
}
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changedSnapshots.length > 0}\n`)
