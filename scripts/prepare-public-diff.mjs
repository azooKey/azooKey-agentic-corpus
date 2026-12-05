import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const [origin, command, output, archive] = process.argv.slice(2)
if (!origin || !command || !output) {
  throw new Error('Usage: node scripts/prepare-public-diff.mjs <corpus-origin> <source> <output-directory>')
}

const sources = [
  { dataset: 'jawiki', revision: 'local-2025-02-04-v1' },
  { dataset: 'real-persona-chat', revision: 'v1.0.0-28d0b6b-readings-v1' },
]
function sourceBySlug(slug) {
  const source = sources.find(source => source.dataset === slug)
  if (!source) throw new Error('Unknown publication source')
  return source
}

const card = await readFile(new URL('../docs/huggingface-dataset-card.md', import.meta.url), 'utf8')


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

async function readArchiveGeneration() {
  if (!archive) return null
  const input = createReadStream(archive, 'utf8')
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      const { generation } = JSON.parse(line)
      if (typeof generation === 'string' && /^[a-f0-9]{64}$/.test(generation)) return generation
      break
    }
    throw new Error('Missing archive generation')
  } finally {
    input.destroy()
  }
}

const protocol = process.env.CORPUS_PUBLICATION_PROTOCOL ?? 'window-v1'
if (!['legacy', 'window-v1'].includes(protocol) || (protocol === 'legacy' && archive)) {
  throw new Error('Invalid publication protocol or archive configuration')
}

function stateOf(page) {
  if (protocol === 'legacy' && !('generation' in page) && !('evidence_epoch' in page)) {
    return { generation: null, epoch: null }
  }
  if (!(page.generation === null || (typeof page.generation === 'string' && /^[a-f0-9]{64}$/.test(page.generation)))
      || !Number.isSafeInteger(page.evidence_epoch) || page.evidence_epoch < 0) {
    throw new Error('Publication generation or evidence epoch mismatch')
  }
  return { generation: page.generation, epoch: page.evidence_epoch }
}

function policyUrl({ dataset, revision }) {
  return new URL('/api/v1/datasets/' + dataset + '/' + revision + '/reading-export?publication=1', origin)
}

function confirmsWithdrawal(page, dataset, revision) {
  return page.status === 'withdrawn' && page.dataset === dataset && page.source_revision === revision
    && stateOf(page).epoch !== null
}

if (command === '--policy') {
  const { dataset, revision } = sourceBySlug(output)
  const response = await fetchForPublication(policyUrl({ dataset, revision }))
  if (![200, 410].includes(response.status)) throw new Error(dataset + ': HTTP ' + response.status)
  const page = JSON.parse(response.text)
  const withdrawn = response.status === 410
  if (page.dataset !== dataset || page.source_revision !== revision
      || (withdrawn && !confirmsWithdrawal(page, dataset, revision))
      || (!withdrawn && !Array.isArray(page.items))) throw new Error('Invalid publication decision')
  const { generation, epoch } = stateOf(page)
  console.log(JSON.stringify({ source: dataset, generation, evidenceEpoch: epoch, withdrawn }))
  process.exit(0)
}

if (command === '--card') {
  const available = JSON.parse(output)
  process.stdout.write(availableCard(sources.map(s => s.dataset).filter(slug => !available.includes(slug))))
  process.exit(0)
}

const generation = await readArchiveGeneration()
let evidenceEpoch
function checkGeneration(page) {
  const state = stateOf(page)
  if (state.generation !== generation || (evidenceEpoch !== undefined && evidenceEpoch !== state.epoch)) {
    throw new Error('Publication generation or evidence epoch mismatch')
  }
  evidenceEpoch = state.epoch
}

async function* archivedFacts(dataset, revision, covered, revoked) {
  const input = createReadStream(archive, 'utf8')
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      const record = JSON.parse(line)
      if (record.dataset !== dataset || record.revision !== revision) continue
      if (!Array.isArray(record.owners) || !record.owners.length ||
          record.owners.some(hash => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) {
        throw new Error('Invalid archive evidence')
      }
      if (record.owners.some(hash => revoked.has(hash))) continue
      const row = record.fact
      if (row.state !== 'verified' && !(row.state === 'provisional' && row.verdict === 'correct')) {
        throw new Error('Unexpected archived reading state')
      }
      const key = createHash('sha256').update(row.task_version + ':' + row.source_sample_id).digest('hex')
      if (!covered.has(key)) yield assembleRow(row)
    }
  } finally {
    input.destroy()
  }
}

async function prepareSnapshot({ dataset, revision }) {
  const url = new URL(`/api/v1/datasets/${dataset}/${revision}/reading-export`, origin)
  url.searchParams.set('publication', '1')
  const covered = new Set()
  let revoked
  if (archive) url.searchParams.set('coverage', '1')
  const counts = { checked: 0, verified: 0 }
  const digest = createHash('sha256')
  const file = await open(join(output, 'data.jsonl'), 'wx')
  let metadata
  let after = ''
  let pages = 0
  try {
    do {
      if (after) url.searchParams.set('after', after)
      const response = await fetchForPublication(url)
      if (!response.ok) throw new Error(`${dataset}: export page returned HTTP ${response.status}`)
      const page = JSON.parse(response.text)
      checkGeneration(page)
      if (archive && after === '') {
        if (!Array.isArray(page.revoked) || page.revoked.some(key => !/^[a-f0-9]{64}$/.test(key))) {
          throw new Error('Missing revocation information')
        }
        revoked = new Set(page.revoked)
      }
      const current = { name: page.name, source_url: page.source_url, license: page.license, attribution: page.attribution }
      if (page.dataset !== dataset || page.source_revision !== revision || !Array.isArray(page.items)
          || Object.values(current).some(value => typeof value !== 'string')
          || (metadata && JSON.stringify(metadata) !== JSON.stringify(current))) throw new Error('Unexpected export page')
      metadata = current
      if (archive) {
        if (!Array.isArray(page.coverage) || page.coverage.length > 512
            || page.coverage.some(key => typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key))) {
          throw new Error('Missing live sample coverage')
        }
        for (const key of page.coverage) covered.add(key)
      }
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
    if (archive) {
      let chunk = ''
      for await (const row of archivedFacts(dataset, revision, covered, revoked)) {
        chunk += encodeRow(row)
        counts[row.status]++
        if (chunk.length >= 65536) {
          digest.update(chunk)
          await file.writeFile(chunk)
          chunk = ''
        }
      }
      digest.update(chunk)
      await file.writeFile(chunk)
    }
  } finally {
    await file.close()
  }
  const manifest = {
    dataset, name: metadata.name, source_revision: revision, source_url: metadata.source_url,
    license: metadata.license, attribution: metadata.attribution, format_version: 6,
    ...(archive ? { includes_archive: true, archive_generation: generation, evidence_epoch: evidenceEpoch } : {}),
    rows: counts.checked + counts.verified, status_counts: counts, sha256: digest.digest('hex'),
  }
  console.error(dataset + ': ' + pages + ' pages, ' + manifest.rows + ' rows')
  await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
}

function availableCard(withdrawn) {
  if (!withdrawn.length) return card
  const available = sources.filter(source => !withdrawn.includes(source.dataset))
  if (!available.length) return '# azooKey Agentic Corpus\n\n現在、公開中のデータセットはありません。\n'
  const configs = available.map(({ dataset }, index) => '- config_name: ' + dataset +
    (index === 0 ? '\n  default: true' : '') + '\n  data_files: ' + dataset + '/data.jsonl').join('\n')
  return card.replace(/configs:[\s\S]*?\n---/, 'configs:\n' + configs + '\n---')
    .split('\n').filter(line => !withdrawn.some(slug => line.startsWith('|') && line.includes('](' + slug + '/')))
    .join('\n').replace('日本語 Wikipedia と RealPersonaChat v1.0.0 の文', '公開中の出典の文')
}

const source = sourceBySlug(command)
await mkdir(output, { recursive: true })
await prepareSnapshot(source)
console.log(JSON.stringify({ source: source.dataset, generation, evidenceEpoch, withdrawn: false }))
