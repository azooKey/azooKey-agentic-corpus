import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { taskDefinition } from '../shared/tasks'
import { parseReadingGuide, verdictLabels } from '../web/src/reading-guide'

test('the human reading guide includes the verdicts and examples from the agent guide', async () => {
  const task = taskDefinition('reading_review', 1)!
  const source = await readFile('web/public' + task.guidelines, 'utf8')
  const sections = parseReadingGuide(source)
  assert.equal(new Set(sections.map(section => section.id)).size, sections.length)
  for (const id of ['input', 'sources', 'notation']) {
    const section = sections.find(section => section.id === id)
    assert.ok(section?.type === 'rules' && section.rules.length > 0)
  }
  const verdicts = sections.find(section => section.type === 'verdicts')!
  assert.deepEqual(verdicts.verdicts.map(verdict => verdict.code), Object.keys(verdictLabels))
  assert.ok(verdicts.verdicts.every(verdict => verdict.rules.length > 0))
  const examples = sections.find(section => section.type === 'examples')!
  const expected = source.split('\n').map(line => line.trim()).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.ok(expected.length > 0)
  assert.deepEqual(examples.examples.flatMap(example => example.result ? [example.result] : []), expected)
  for (const example of expected) task.parseResult(example)
})
