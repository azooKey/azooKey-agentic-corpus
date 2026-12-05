import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile, appendFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { capability, sampleId } from '../shared/tasks'
import { normalizeSample, requireTask, taskSample } from './sample'

const text = (length: number) => z.string().trim().min(1).max(length)
const httpsUrl = z.url({ protocol: /^https$/ })
const revision = z.string().regex(/^[\w.-]{1,80}$/)
const datasetShape = z.strictObject({
  slug: z.string().regex(/^[a-z][a-z0-9-]{0,70}$/),
  name: text(200), revision, source_url: httpsUrl,
  license: text(300), attribution: text(1000), policy_note: text(3000),
})
const policyShape = z.strictObject({
  approved: z.boolean(), paused: z.boolean(), allow_agent_input: z.boolean(),
  allow_raw_export: z.boolean(), allow_result_export: z.boolean(),
  allow_training: z.boolean(), policy_note: text(3000),
})
const taskSettings = z.strictObject({
  max_batch_size: z.number().int().min(1).max(50).optional(),
  lease_minutes: z.number().int().min(1).max(120).optional(),
  max_lease_minutes: z.number().int().min(1).max(240).optional(),
  random_verify_percent: z.number().int().min(0).max(100).optional(),
  new_gold_percent: z.number().int().min(0).max(100).optional(),
  regular_gold_percent: z.number().int().min(0).max(100).optional(),
  trusted_gold_percent: z.number().int().min(0).max(100).optional(),
})
const reviewShape = z.strictObject({
  sample_id: sampleId, task_type: capability.shape.task_type, task_version: capability.shape.version,
  reviewer: text(120), adjudicate: z.boolean().default(false), result: z.unknown(),
})

const usage = `Usage: npm run ops -- <command>
  datasets
  register <dataset.json>
  policy <dataset-uuid> <policy.json>
  import <dataset-uuid> <samples.jsonl> [window-directory]
  import-window <bundle-directory>
  queue <dataset-uuid> [after-sample-uuid]
  task-settings <task-type> <version> <settings.json>
  inspect <sample-uuid>
  review <review.json>
  reputation <contributor-uuid>
  disable <contributor-uuid> <reason>
  holdout-inputs <dataset-uuid>
  evaluate <dataset-uuid> <predictions.jsonl>
  release <dataset-uuid> <version> <corpus|diff|training> <output-directory> [window-directory]
  publish-link <dataset-uuid> <version> <https://huggingface.co/datasets/...>

Set SUPABASE_URL and SUPABASE_SECRET_KEY in the operator environment.
`

function operatorRpc() {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY } = process.env
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY.')
  const db = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })
  return async <T = unknown>(name: string, parameters?: Record<string, unknown>): Promise<T> => {
    const { data, error } = await db.rpc(`corpus_${name}`, parameters)
    if (error) throw new Error(`${error.code}: ${error.message}`)
    return data as T
  }
}

type Rpc = ReturnType<typeof operatorRpc>

async function load(path: string) {
  return JSON.parse(await readFile(path, 'utf8')) as unknown
}

async function* jsonLines(path: string) {
  const stream = createReadStream(path, 'utf8')
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  let lineNumber = 0
  try {
    for await (const line of lines) {
      lineNumber++
      if (!line.trim()) continue
      try {
        yield { lineNumber, value: JSON.parse(line) as unknown }
      } catch (error) {
        throw new Error(`${path}:${lineNumber}: ${String(error)}`)
      }
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}

async function importSamples(rpc: Rpc, dataset: string, path: string, window?: {
  digest: string; revisions: Map<string, string>
}) {
  let inserted = 0
  let unchanged = 0
  let batch: unknown[] = []
  async function flush() {
    if (!batch.length) return
    const result = await rpc<{ inserted: number; unchanged: number }>(window ? 'window_import' : 'import', {
      ...(window ? { p_digest: window.digest } : {}),
      p_dataset: dataset, p_samples: batch,
    })
    inserted += result.inserted
    unchanged += result.unchanged
    batch = []
  }
  for await (const { value, lineNumber } of jsonLines(path)) {
    try {
      let input = value
      if (window) {
        const row = z.object({ dataset: z.string(), revision: z.string(), sample: taskSample }).parse(value)
        const id = window.revisions.get(JSON.stringify([row.dataset, row.revision]))
        if (!id) throw new Error('Unknown dataset revision')
        if (batch.length && id !== dataset) await flush()
        dataset = id
        input = row.sample
      }
      batch.push(normalizeSample(input))
    } catch (error) {
      throw new Error(`${path}:${lineNumber}: ${String(error)}`)
    }
    if (batch.length === 100) await flush()
  }
  await flush()
  return { inserted, unchanged }
}

// Evaluation imports are occasional. Compare only their requested keys locally
// instead of retaining a permanent index of every retired sample in Supabase.
async function importEvaluation(rpc: Rpc, dataset: string, path: string, directory: string) {
  const manifest = await readFile(join(directory, 'manifest.json'))
  const sections = JSON.parse(manifest.toString('utf8'))
  const digest = createHash('sha256').update(manifest).digest('hex')
  const samples = []
  const key = (id: string, task: string, version: number) => JSON.stringify([id, task, version])
  const requested = new Set<string>()
  const datasetId = dataset.toLowerCase()
  for await (const { value } of jsonLines(path)) {
    const sample = normalizeSample(value)
    if (!['gold', 'holdout'].includes(sample.pool)) throw new Error('Use import-window for ordinary samples')
    requested.add(key(sample.source_id, sample.task_type, sample.task_version))
    samples.push(sample)
  }
  // Both bundle files identify sources by slug and revision; admit rows have no DB UUID yet.
  const datasets = await rpc<{ id: string; slug: string; revision: string }[]>('dataset_list')
  const revision = datasets.find(entry => entry.id === datasetId)
  if (!revision) throw new Error('Unknown dataset revision: ' + dataset)
  for (const section of ['archive', 'admit']) {
    const expectedHash = z.string().regex(/^[a-f0-9]{64}$/).parse(sections[section].sha256)
    const stream = createReadStream(join(directory, section + '.jsonl'))
    const hash = createHash('sha256')
    stream.on('data', chunk => hash.update(chunk))
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        const row = JSON.parse(line)
        if (row.dataset !== revision.slug || row.revision !== revision.revision) continue
        const { sample } = row
        if (requested.has(key(sample.source_id, sample.task_type, sample.task_version))) {
          throw new Error('IMPORT_CONFLICT: ' + sample.source_id)
        }
      }
    } finally {
      stream.destroy()
    }
    if (hash.digest('hex') !== expectedHash) throw new Error(section + ' checksum mismatch')
  }
  const totals = { inserted: 0, unchanged: 0 }
  for (let i = 0; i < samples.length; i += 100) {
    const batch = await rpc<typeof totals>('import', {
      p_dataset: dataset, p_window: digest, p_samples: samples.slice(i, i + 100),
    })
    totals.inserted += batch.inserted
    totals.unchanged += batch.unchanged
  }
  return totals
}

async function importWindow(rpc: Rpc, directory: string) {
  const manifestFile = await readFile(join(directory, 'manifest.json'))
  const manifest = z.object({ version: z.literal([1, 2]), admit: z.object({
    sha256: z.string().regex(/^[0-9a-f]{64}$/), rows: z.number().int().min(0).max(100_000),
  }) }).parse(JSON.parse(manifestFile.toString('utf8')))
  const digest = createHash('sha256').update(manifestFile).digest('hex')
  const path = join(directory, 'admit.jsonl')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  if (hash.digest('hex') !== manifest.admit.sha256) throw new Error('Window admission file checksum mismatch')
  const datasets = await rpc<{ slug: string; revision: string; id: string }[]>('dataset_list')
  const revisions = new Map(datasets.map(d => [JSON.stringify([d.slug, d.revision]), d.id]))
  return importSamples(rpc, '', path, { digest, revisions })
}

async function release(rpc: Rpc, dataset: string, tag: string, mode: string, destination: string, bundle?: string) {
  const path = resolve(destination)
  const parent = dirname(path)
  const existing = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (existing) throw new Error(`Output already exists: ${path}`)
  await mkdir(parent, { recursive: true })
  const staging = await mkdtemp(join(parent, '.corpus-export-'))
  try {
    if (bundle) {
      const script = join(staging, 'stage-release.sql')
      const generator = fileURLToPath(new URL('./batches/window.py', import.meta.url))
      await promisify(execFile)('python3', [generator, 'release-sql', bundle, dataset, mode, script])
      await promisify(execFile)('psql', ['-Xq', '-v', 'dataset=' + dataset, '-v', 'version=' + tag,
        '-v', 'mode=' + mode, '-f', script])
      await rm(script)
    }
    const meta = await rpc<{ rows: number }>('release_create', { p_dataset: dataset, p_version: tag, p_mode: mode })
    const dataPath = join(staging, 'data.jsonl')
    await writeFile(dataPath, '', { flag: 'wx' })
    let after = 0
    let count = 0
    while (count < meta.rows) {
      const page = await rpc<{ ordinal: number; row_data: unknown }[]>('release_page', {
        p_dataset: dataset, p_version: tag, p_after: after,
      })
      if (!page.length) throw new Error('Release row count changed.')
      await appendFile(dataPath, page.map(item => JSON.stringify(item.row_data) + '\n').join(''))
      after = page[page.length - 1].ordinal
      count += page.length
    }
    if (count !== meta.rows) throw new Error('Release row count changed.')
    await writeFile(join(staging, 'manifest.json'), JSON.stringify(meta, null, 2) + '\n', { flag: 'wx' })
    await rename(staging, path)
    return { path, ...meta }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

const evalResult = z.strictObject({ sample_id: sampleId, result: z.unknown() })
type ReadingResult = { verdict: string; corrected_reading?: string }

async function evaluate(rpc: Rpc, dataset: string, predictionsFile: string) {
  const holdout = await rpc<{
    sample_id: string; task_type: string; task_version: number;
    input: { reading: string }; accepted_results: ReadingResult[];
  }[]>('holdout', { p_dataset: dataset, p_answers: true })
  const byId = new Map(holdout.map(item => [item.sample_id, item]))
  const predictions = new Map<string, ReadingResult>()
  for await (const { value } of jsonLines(predictionsFile)) {
    const { sample_id, result } = evalResult.parse(value)
    const item = byId.get(sample_id)
    if (!item || predictions.has(sample_id)) throw new Error(`Unexpected or duplicate holdout sample: ${sample_id}`)
    if (item.task_type !== 'reading_review' || item.task_version !== 1) throw new Error('Evaluation supports reading_review/1.')
    predictions.set(sample_id, requireTask(item.task_type, item.task_version).parseResult(result) as ReadingResult)
  }
  let beforeCorrect = 0
  let afterCorrect = 0
  let measured = 0
  let truePositive = 0
  let falsePositive = 0
  let falseNegative = 0
  for (const item of holdout) {
    const prediction = predictions.get(item.sample_id)
    if (!prediction) continue
    const expected = item.accepted_results
    if (!expected.every(answer => ['correct', 'incorrect'].includes(answer.verdict))) continue
    const expectedReadings = new Set(expected.map(answer => answer.verdict === 'correct' ? item.input.reading : answer.corrected_reading))
    const actualReading = prediction.verdict === 'correct' ? item.input.reading
      : prediction.verdict === 'incorrect' ? prediction.corrected_reading : undefined
    const initialCorrect = expectedReadings.has(item.input.reading)
    if (initialCorrect) beforeCorrect++
    if (actualReading !== undefined && expectedReadings.has(actualReading)) afterCorrect++
    if (prediction.verdict === 'incorrect' && !initialCorrect) truePositive++
    if (prediction.verdict === 'incorrect' && initialCorrect) falsePositive++
    if (prediction.verdict !== 'incorrect' && !initialCorrect) falseNegative++
    measured++
  }
  const ratio = (n: number, d: number) => d ? n / d : null
  return {
    total_holdout: holdout.length, submitted: predictions.size, scored: measured,
    before_exact_match: ratio(beforeCorrect, measured), after_exact_match: ratio(afterCorrect, measured),
    detection_precision: ratio(truePositive, truePositive + falsePositive),
    detection_recall: ratio(truePositive, truePositive + falseNegative),
    detection_f1: ratio(2 * truePositive, 2 * truePositive + falsePositive + falseNegative),
  }
}

async function main(args: string[]) {
  const [command, first, second, third, fourth] = args
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    console.log(usage)
    return
  }
  const argumentCounts: Record<string, number> = {
    datasets: 0, register: 1, policy: 2, import: 2, 'import-window': 1, queue: 1, inspect: 1, review: 1,
    reputation: 1, disable: 2, 'task-settings': 3, 'holdout-inputs': 1, evaluate: 2, release: 4, 'publish-link': 3,
  }
  const withArchive = (command === 'release' && args.length === 6) || (command === 'import' && args.length === 4)
  const validQueueCursor = command === 'queue' && args.length === 3
  if (!Object.hasOwn(argumentCounts, command) || (!validQueueCursor && !withArchive && args.length !== argumentCounts[command] + 1)) {
    throw new Error(usage)
  }
  const rpc = operatorRpc()
  const id = () => sampleId.parse(first)
  switch (command) {
    case 'datasets': return rpc('dataset_list')
    case 'register': return rpc('dataset_register', { p_dataset: datasetShape.parse(await load(first)) })
    case 'policy': return rpc('dataset_policy', { p_dataset: id(), p_policy: policyShape.parse(await load(second)) })
    case 'import-window': return importWindow(rpc, first)
    case 'import': return third ? importEvaluation(rpc, id(), second, third) : importSamples(rpc, id(), second)
    case 'queue': return rpc('review_queue', { p_dataset: id(), p_limit: 100,
      p_after: second ? sampleId.parse(second) : null })
    case 'task-settings': return rpc('task_settings', { p_type: capability.shape.task_type.parse(first),
      p_version: capability.shape.version.parse(Number(second)), p_settings: taskSettings.parse(await load(third)) })
    case 'inspect': return rpc('inspect', { p_sample: id() })
    case 'review': {
      const input = reviewShape.parse(await load(first))
      const result = requireTask(input.task_type, input.task_version).parseResult(input.result)
      return rpc('operator_review', { p_sample: input.sample_id, p_task_type: input.task_type,
        p_task_version: input.task_version, p_result: result, p_reviewer: input.reviewer, p_adjudicate: input.adjudicate })
    }
    case 'reputation': return rpc('reputation', { p_contributor: id() })
    case 'disable': return rpc('disable_contributor', { p_contributor: id(), p_reason: text(500).parse(second) })
    case 'holdout-inputs': return rpc('holdout', { p_dataset: id(), p_answers: false })
    case 'evaluate': return evaluate(rpc, id(), second)
    case 'release': return release(rpc, id(), revision.parse(second), z.enum(['corpus', 'diff', 'training']).parse(third), fourth, args[5])
    case 'publish-link': {
      const url = httpsUrl.parse(third)
      const parsed = new URL(url)
      if (parsed.hostname !== 'huggingface.co' || !parsed.pathname.startsWith('/datasets/')) {
        throw new Error('Specify the Hugging Face dataset URL.')
      }
      return rpc('release_publish', { p_dataset: id(), p_version: revision.parse(second), p_url: url })
    }
  }
}

try {
  const output = await main(process.argv.slice(2))
  if (output !== undefined) console.log(JSON.stringify(output, null, 2))
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
