import { z } from 'zod'
import { capability, taskDefinition } from '../shared/tasks'

const text = (length: number) => z.string().trim().min(1).max(length)
export const taskSample = z.strictObject({
  source_id: text(250),
  source_group_id: text(250).optional(),
  task_type: capability.shape.task_type,
  task_version: capability.shape.version,
  pool: z.enum(['priority', 'random', 'gold', 'holdout']).default('priority'),
  priority: z.number().int().min(-10000).max(10000).default(0),
  input: z.unknown(),
  gold_results: z.array(z.unknown()).min(1).max(10).optional(),
})

export function requireTask(taskType: string, version: number) {
  const task = taskDefinition(taskType, version)
  if (!task) throw new Error(`Unknown task: ${taskType}/${version}`)
  return task
}

export function normalizeSample(input: unknown) {
  const sample = taskSample.parse(input)
  const task = requireTask(sample.task_type, sample.task_version)
  if (['gold', 'holdout'].includes(sample.pool) !== Boolean(sample.gold_results)) {
    throw new Error('gold_results is required for gold and holdout only.')
  }
  return {
    ...sample,
    input: task.parseInput(sample.input),
    gold_results: sample.gold_results?.map(task.parseResult),
  }
}
