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

function encodeRows(rows, status) {
  return rows.map(({ source_sample_id, source_group_id, task_version, text, reading, quality_control_version, status: sourceStatus }) => {
    if (typeof source_sample_id !== 'string' || typeof text !== 'string' || !text.trim()
      || typeof source_group_id !== 'string' || !source_group_id.startsWith('https://')
      || typeof reading !== 'string' || !reading || !Number.isInteger(task_version)
      || (status === 'checked' && !['pending_verification', 'under_review'].includes(sourceStatus))) {
      throw new Error('Unexpected correction row format')
    }
    return JSON.stringify({ source_sample_id, source_group_id, task_version, text, reading, quality_control_version, status }) + '\n'
  }).join('')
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
  const url = new URL(`/api/v1/datasets/${dataset}/${revision}/corrections`, origin)
  const items = []
  const pending_items = []
  let metadata
  for (const shard of '0123456789abcdef') {
    url.searchParams.set('shard', shard)
    const response = await fetchForPublication(url)
    if (!response.ok) throw new Error(`${dataset}/${shard}: reading corrections failed (HTTP ${response.status})`)
    const page = JSON.parse(response.text)
    if (page.shard !== shard || page.format_version !== 1 || page.dataset !== dataset || page.source_revision !== revision
      || !Array.isArray(page.items) || !Array.isArray(page.pending_items)) {
      throw new Error(`${dataset}/${shard}: unexpected correction snapshot format`)
    }
    const { name, source_url, license, attribution } = page
    const current = { name, source_url, license, attribution }
    if (Object.values(current).some(value => typeof value !== 'string')
      || (metadata && Object.keys(current).some(key => current[key] !== metadata[key]))) {
      throw new Error(`${dataset}/${shard}: inconsistent correction snapshot metadata`)
    }
    metadata = current
    for (const item of page.items) items.push(item)
    for (const item of page.pending_items) pending_items.push(item)
  }
  return { ...metadata, items, pending_items }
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
  const { items, pending_items, name, source_url, license, attribution } = snapshot
  const jsonl = encodeRows(items, 'verified') + encodeRows(pending_items, 'checked')
  const manifest = JSON.stringify({
    dataset, name, source_revision: revision, source_url, license, attribution, format_version: 4,
    readme_sha256: cardDigest,
    rows: items.length + pending_items.length, status_counts: { checked: pending_items.length, verified: items.length },
    sha256: createHash('sha256').update(jsonl).digest('hex'),
  }, null, 2) + '\n'
  const changed = !previous.ok || previous.text !== manifest
  console.log(`${dataset}: ${items.length} accepted corrections, ${pending_items.length} pending proposals; ${changed ? 'upload needed' : 'no upload needed'}.`)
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
