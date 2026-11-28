import { z } from 'zod'

export const sampleId = z.uuid()
const reading = z.string().max(800).refine(value => {
  const canonical = normalizeReading(value)
  return /[\p{Script=Katakana}\p{Script=Latin}\p{Number}\p{P}\p{S}ー]/u.test(canonical) && /^[\p{Script=Katakana}\p{Script=Latin}\p{Number}\p{P}\p{S}\p{Mark}\u200dー ]+$/u.test(canonical)
}, 'カタカナに正規化できる読みを指定してください。')
const reason = z.string().trim().min(1).max(500)
const sourceText = z.string().max(400).refine(value => value.trim().length > 0)

const readingInput = z.strictObject({
  text: sourceText,
  reading,
  context: z.array(z.strictObject({
    speaker: z.string().trim().min(1).max(32).optional(),
    text: sourceText,
  })).max(4).optional(),
})

const readingResult = z.discriminatedUnion('verdict', [
  z.strictObject({ verdict: z.literal('correct'), reason: reason.optional() }),
  z.strictObject({ verdict: z.literal('incorrect'), corrected_reading: reading, reason: reason.optional() }),
  z.strictObject({ verdict: z.literal('ambiguous'), alternative_readings: z.array(reading).min(1).max(5).optional(), reason: reason.optional() }),
  z.strictObject({ verdict: z.literal('invalid'), reason }),
])

export function normalizeReading(value: string): string {
  return value.normalize('NFKC')
    .replace(/[ぁ-ゖゝゞ]/gu, character => String.fromCodePoint(character.codePointAt(0)! + 0x60))
    .replace(/(\p{Script=Latin}[.'’]*)\s+(?=\p{Script=Latin})|\s+/gu, (_match, letter: string | undefined) => letter ? letter + ' ' : '')
}

function parseReadingResult(value: unknown) {
  const parsed = readingResult.parse(value)
  if (parsed.verdict === 'incorrect') {
    return { ...parsed, corrected_reading: normalizeReading(parsed.corrected_reading) }
  }
  if (parsed.verdict === 'ambiguous' && parsed.alternative_readings) {
    return { ...parsed, alternative_readings: [...new Set(parsed.alternative_readings.map(normalizeReading))] }
  }
  return parsed
}

const readingReview = {
  task_type: 'reading_review',
  version: 1,
  title: 'かな漢字変換向けの読みチェック',
  guidelines: '/guidelines/reading_review/1.txt',
  input: readingInput,
  result: readingResult,
  parseInput(value: unknown) {
    const parsed = readingInput.parse(value)
    return { ...parsed, reading: normalizeReading(parsed.reading) }
  },
  parseResult(value: unknown) {
    return parseReadingResult(value)
  },
}

const candidateKeys = z.enum(['A', 'B', 'C'])
const readingCandidate = z.union([
  z.strictObject({ verdict: z.enum(['correct', 'ambiguous', 'invalid']) }),
  z.strictObject({ verdict: z.literal('incorrect'), corrected_reading: reading }),
])
const adjudicationInput = readingInput.extend({
  candidates: z.strictObject({ A: readingCandidate, B: readingCandidate, C: readingCandidate.optional() }),
})
const adjudicationResult = z.discriminatedUnion('decision', [
  z.strictObject({
    decision: z.literal('accept'),
    choices: z.array(candidateKeys).min(1).max(3).refine(choices => new Set(choices).size === choices.length),
    reason,
  }),
  z.strictObject({ decision: z.literal('propose'), proposal: readingResult, reason }),
  z.strictObject({ decision: z.literal('undecided'), reason }),
])

const readingAdjudication = {
  task_type: 'reading_adjudication',
  version: 1,
  title: '読みの判定が割れたときのレビュー',
  guidelines: '/guidelines/reading_adjudication/1.txt',
  input: adjudicationInput,
  result: adjudicationResult,
  parseInput(value: unknown) {
    return adjudicationInput.parse(value)
  },
  parseResult(value: unknown) {
    const result = adjudicationResult.parse(value)
    if (result.decision === 'propose') return { ...result, proposal: parseReadingResult(result.proposal) }
    if (result.decision === 'accept') return { ...result, choices: result.choices.sort() }
    return result
  },
}

type TaskDefinition = {
  task_type: string
  version: number
  title: string
  guidelines: string
  input: z.ZodType
  result: z.ZodType
  parseInput(value: unknown): unknown
  parseResult(value: unknown): unknown
}

export const taskDefinitions: readonly TaskDefinition[] = [readingReview, readingAdjudication]

export const capability = z.strictObject({
  task_type: z.string().max(64).regex(/^[a-z][a-z0-9_]*$/),
  version: z.number().int().min(1).max(10000),
})

export function taskDefinition(taskType: string, version: number) {
  return taskDefinitions.find(task => task.task_type === taskType && task.version === version)
}
