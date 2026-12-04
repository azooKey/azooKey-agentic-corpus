import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

test('both source folders publish checked and verified rows and drain the manifest during fetch', async t => {
  const out = await mkdtemp(join(tmpdir(), 'azc-publish-'))
  t.after(() => rm(out, { recursive: true, force: true }))
  const preload = `
    const drained = new Set()
    globalThis.fetch = async (input) => {
      const url = new URL(input)
      if (url.hostname === 'huggingface.co') {
        const dataset = url.pathname.split('/').at(-2)
        return { ok: true, status: 200, text: async () => { drained.add(dataset); return '{}' } }
      }
      const [, , , , dataset, revision] = url.pathname.split('/')
      const shard = url.searchParams.get('shard')
      if (shard !== '0' && !drained.has(dataset)) throw new Error('Manifest body was left pending')
      const row = { source_sample_id: shard, source_group_id: 'https://example.org/text',
        text: '橋', reading: 'ハシ', task_version: 1, quality_control_version: 'qc' }
      return Response.json({ dataset, source_revision: revision, shard, format_version: 1,
        name: dataset, source_url: row.source_group_id, license: 'CC0', attribution: 'fixture',
        items: shard === '0' ? [row] : [],
        pending_items: shard === 'f' ? [{ ...row, status: 'under_review' }] : [] })
    }
  `
  await promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    'scripts/prepare-public-diff.mjs', 'https://corpus.example', 'owner/dataset', out])
  for (const slug of ['jawiki', 'real-persona-chat']) {
    const raw = await readFile(join(out, slug, 'data.jsonl'), 'utf8')
    const rows = raw.trimEnd().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(rows.map(row => [row.source_sample_id, row.status]), [['0', 'verified'], ['f', 'checked']])
    const manifest = JSON.parse(await readFile(join(out, slug, 'manifest.json'), 'utf8'))
    assert.equal(manifest.rows, rows.length)
    assert.deepEqual(manifest.status_counts, { verified: 1, checked: 1 })
    assert.equal(manifest.sha256, createHash('sha256').update(raw).digest('hex'))
  }
})
