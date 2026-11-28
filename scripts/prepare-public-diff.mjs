import { createHash } from 'node:crypto'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [sourceUrl, repo, output] = process.argv.slice(2)
if (!sourceUrl || !repo || !output) {
  throw new Error('Usage: node scripts/prepare-public-diff.mjs <corrections-api> <owner/dataset> <output-directory>')
}

const requestOptions = { signal: AbortSignal.timeout(30_000) }
const source = await fetch(sourceUrl, requestOptions)
if (!source.ok) throw new Error(`Reading the correction snapshot failed (HTTP ${source.status})`)
const { items, dataset, name, source_revision, source_url, license, attribution, format_version } = await source.json()
const metadata = [dataset, name, source_revision, source_url, license, attribution]
if (format_version !== 1 || !Array.isArray(items) || metadata.some(value => typeof value !== 'string')) {
  throw new Error('Unexpected correction snapshot format')
}

const lines = items.map(({ source_sample_id, source_group_id, task_version, reading, quality_control_version }) => {
  if (typeof source_sample_id !== 'string' || typeof reading !== 'string' || !reading || !Number.isInteger(task_version)) {
    throw new Error('Unexpected correction row format')
  }
  return JSON.stringify({ source_sample_id, source_group_id, task_version, reading, quality_control_version })
})
const jsonl = lines.map(line => `${line}\n`).join('')
const manifest = JSON.stringify({
  dataset, name, source_revision, source_url, license, attribution, format_version,
  rows: lines.length, sha256: createHash('sha256').update(jsonl).digest('hex'),
}, null, 2) + '\n'

const previous = await fetch(`https://huggingface.co/datasets/${repo}/resolve/main/manifest.json`, {
  signal: AbortSignal.timeout(30_000), headers: { 'Cache-Control': 'no-cache' },
})
if (!previous.ok && previous.status !== 404) {
  throw new Error(`Reading the published manifest failed (HTTP ${previous.status})`)
}
const changed = previous.ok ? await previous.text() !== manifest : lines.length > 0
if (changed) {
  await mkdir(output, { recursive: true })
  await Promise.all([writeFile(join(output, 'data.jsonl'), jsonl), writeFile(join(output, 'manifest.json'), manifest)])
}
console.log(`${lines.length} verified corrections; ${changed ? 'upload needed' : 'no upload needed'}.`)
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`)
