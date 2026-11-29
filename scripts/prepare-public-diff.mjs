import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [sourceUrl, repo, output] = process.argv.slice(2)
if (!sourceUrl || !repo || !output) {
  throw new Error('Usage: node scripts/prepare-public-diff.mjs <corrections-api> <owner/dataset> <output-directory>')
}

const source = await fetch(sourceUrl, { signal: AbortSignal.timeout(30_000) })
if (!source.ok) throw new Error(`Reading the correction snapshot failed (HTTP ${source.status})`)
const { items, pending_items, dataset, name, source_revision, source_url, license, attribution, format_version } = await source.json()
const metadata = [dataset, name, source_revision, source_url, license, attribution]
if (format_version !== 1 || !Array.isArray(items) || !Array.isArray(pending_items)
  || metadata.some(value => typeof value !== 'string')) {
  throw new Error('Unexpected correction snapshot format')
}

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

const accepted = encodeRows(items, false)
const pending = encodeRows(pending_items, true)
const card = await readFile(new URL('../docs/huggingface-dataset-card.md', import.meta.url), 'utf8')
const manifest = JSON.stringify({
  dataset, name, source_revision, source_url, license, attribution, format_version: 3,
  readme_sha256: createHash('sha256').update(card).digest('hex'),
  rows: items.length, sha256: accepted.digest, pending_rows: pending_items.length, pending_sha256: pending.digest,
}, null, 2) + '\n'

const previous = await fetch(`https://huggingface.co/datasets/${repo}/resolve/main/manifest.json`, {
  signal: AbortSignal.timeout(30_000), headers: { 'Cache-Control': 'no-cache' },
})
if (!previous.ok && previous.status !== 404) {
  throw new Error(`Reading the published manifest failed (HTTP ${previous.status})`)
}
const changed = previous.ok ? await previous.text() !== manifest : items.length + pending_items.length > 0
if (changed) {
  await mkdir(output, { recursive: true })
  await Promise.all([
    writeFile(join(output, 'data.jsonl'), accepted.jsonl),
    writeFile(join(output, 'pending.jsonl'), pending.jsonl),
    writeFile(join(output, 'manifest.json'), manifest),
    writeFile(join(output, 'README.md'), card),
  ])
}
console.log(`${items.length} accepted corrections, ${pending_items.length} pending proposals; ${changed ? 'upload needed' : 'no upload needed'}.`)
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`)
