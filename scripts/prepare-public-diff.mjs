import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [origin, repo, output] = process.argv.slice(2)
if (!origin || !repo || !output) {
  throw new Error('Usage: node scripts/prepare-public-diff.mjs <corpus-origin> <owner/dataset> <output-directory>')
}

const sources = [
  { dataset: 'jawiki', revision: 'local-2025-02-04-v1', directory: '' },
  { dataset: 'real-persona-chat', revision: 'v1.0.0-28d0b6b-readings-v1', directory: 'real-persona-chat' },
]
const card = await readFile(new URL('../docs/huggingface-dataset-card.md', import.meta.url), 'utf8')
const cardDigest = createHash('sha256').update(card).digest('hex')

function encodeRows(rows, pending) {
  const jsonl = rows.map(({ source_sample_id, source_group_id, task_version, text, reading, quality_control_version, status }) => {
    if (typeof source_sample_id !== 'string' || typeof text !== 'string' || !text.trim()
      || typeof source_group_id !== 'string' || !source_group_id.startsWith('https://')
      || typeof reading !== 'string' || !reading || !Number.isInteger(task_version)
      || (pending && !['pending_verification', 'under_review'].includes(status))) {
      throw new Error('Unexpected correction row format')
    }
    return JSON.stringify({ source_sample_id, source_group_id, task_version, text, reading, quality_control_version,
      status: pending ? status : 'accepted' }) + '\n'
  }).join('')
  return { jsonl, digest: createHash('sha256').update(jsonl).digest('hex') }
}


async function prepareSnapshot({ dataset, revision, directory }) {
  const manifestPath = directory ? `${directory}/manifest.json` : 'manifest.json'
  const sourceUrl = new URL(`/api/v1/datasets/${dataset}/${revision}/corrections`, origin)
  const [source, previous] = await Promise.all([
    fetch(sourceUrl, { signal: AbortSignal.timeout(30_000) }),
    fetch(`https://huggingface.co/datasets/${repo}/resolve/main/${manifestPath}`, {
      signal: AbortSignal.timeout(30_000), headers: { 'Cache-Control': 'no-cache' },
    }),
  ])
  if (!source.ok) throw new Error(`${dataset}: reading the correction snapshot failed (HTTP ${source.status})`)
  if (!previous.ok && previous.status !== 404) {
    throw new Error(`${dataset}: reading the published manifest failed (HTTP ${previous.status})`)
  }

  const snapshot = await source.json()
  const { items, pending_items, name, source_url, license, attribution, format_version } = snapshot
  if (format_version !== 1 || snapshot.dataset !== dataset || snapshot.source_revision !== revision
    || !Array.isArray(items) || !Array.isArray(pending_items)
    || [name, source_url, license, attribution].some(value => typeof value !== 'string')) {
    throw new Error(`${dataset}: unexpected correction snapshot format`)
  }

  const accepted = encodeRows(items, false)
  const pending = encodeRows(pending_items, true)
  const manifest = JSON.stringify({
    dataset, name, source_revision: revision, source_url, license, attribution, format_version: 3,
    readme_sha256: cardDigest,
    rows: items.length, sha256: accepted.digest, pending_rows: pending_items.length, pending_sha256: pending.digest,
  }, null, 2) + '\n'
  const changed = !previous.ok || await previous.text() !== manifest
  console.log(`${dataset}: ${items.length} accepted corrections, ${pending_items.length} pending proposals; ${changed ? 'upload needed' : 'no upload needed'}.`)
  return { directory, accepted, pending, manifest, changed }
}

// Validate every source before writing any files for the Hugging Face commit.
const changedSnapshots = (await Promise.all(sources.map(prepareSnapshot))).filter(snapshot => snapshot.changed)
if (changedSnapshots.length) {
  await Promise.all(changedSnapshots.map(async ({ directory, accepted, pending, manifest }) => {
    const destination = join(output, directory)
    await mkdir(destination, { recursive: true })
    await Promise.all([
      writeFile(join(destination, 'data.jsonl'), accepted.jsonl),
      writeFile(join(destination, 'pending.jsonl'), pending.jsonl),
      writeFile(join(destination, 'manifest.json'), manifest),
    ])
  }))
  await writeFile(join(output, 'README.md'), card)
}
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changedSnapshots.length > 0}\n`)
