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
      const cursor = url.searchParams.get('after')
      if (!drained.has(dataset)) throw new Error('Manifest body was left pending')
      const row = { id: '1', source_sample_id: '1', source_group_id: 'https://example.org/text',
        text: '橋', initial_reading: 'ハシ', verified_reading: null, verdict: 'correct', proposals: [], task_version: 1, quality_control_version: 'qc' }
      const second = { ...row, id: '3', source_sample_id: '3', state: 'pending', verdict: null, proposals: ['バシ','バシ'] }
      return Response.json({ generation:null,evidence_epoch:0,dataset, source_revision: revision, next_cursor: cursor === null ? '1' : cursor === '1' ? '2' : null,
        name: dataset, source_url: row.source_group_id, license: 'CC0', attribution: 'fixture',
        items: cursor === null ? [{ ...row, state: 'verified' }] : cursor === '1' ? [] : [second] })
    }
  `
  await promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    'scripts/prepare-public-diff.mjs', 'https://corpus.example', 'owner/dataset', out])
  for (const slug of ['jawiki', 'real-persona-chat']) {
    const raw = await readFile(join(out, slug, 'data.jsonl'), 'utf8')
    const rows = raw.trimEnd().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(rows.map(row => [row.source_sample_id, row.status]), [['1', 'verified'], ['3', 'checked']])
    assert.deepEqual(rows.map(row => [row.verdict, row.reading, row.proposed_readings]),
      [['correct', 'ハシ', []], ['incorrect', 'バシ', ['バシ']]])
    const manifest = JSON.parse(await readFile(join(out, slug, 'manifest.json'), 'utf8'))
    assert.equal(manifest.rows, rows.length)
    assert.deepEqual(manifest.status_counts, { verified: 1, checked: 1 })
    assert.equal(manifest.sha256, createHash('sha256').update(raw).digest('hex'))
  }
})

test('archive publication masks all live keys and only withdraws an explicitly disabled source', async t => {
  const { writeFile } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'azc-archive-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fact = { source_sample_id: '1', source_group_id: 'https://example.org/ref', task_version: 1,
    text: '橋', initial_reading: 'ハシ', verdict: 'correct', state: 'provisional', quality_control_version: '1', proposals: [] }
  const archive = join(root, 'archive.jsonl')
  const gen = 'f'.repeat(64)
  const removed = 'a'.repeat(64)
  await writeFile(archive, JSON.stringify({generation:gen}) + '\n' + ['1', '2', '3', '4'].map(id => JSON.stringify({ dataset: 'jawiki',
    revision: 'local-2025-02-04-v1', owners:[id === '4' ? removed : 'b'.repeat(64)], fact: { ...fact, source_sample_id: id } })).join('\n') + '\n')
  const coverage = ['1', '2'].map(id => createHash('sha256').update('1:' + id).digest('hex'))
  const preload = `
    globalThis.fetch = async input => {
      const url = new URL(input)
      if (url.hostname === 'huggingface.co') return Response.json({})
      const [, , , , dataset, revision] = url.pathname.split('/')
      if (url.searchParams.get('coverage') !== '1') throw Error('missing coverage request')
      if (dataset === 'real-persona-chat') return Response.json(
        {status:'withdrawn', generation:'${gen}',evidence_epoch:1,dataset, source_revision:revision}, {status:410})
      return Response.json({generation:'${gen}', evidence_epoch:1,revoked:['${removed}'],dataset, source_revision:revision, next_cursor:null, name:'wiki',
        source_url:'https://example.org',license:'CC0',attribution:'test', coverage:${JSON.stringify(coverage)},
        items:[{...${JSON.stringify(fact)},id:'1',text:'現役',state:'verified'}]})
    }`
  const status = join(root, 'status')
  const out = join(root, 'public')
  async function run(script: string, dir: string, withArchive = true) {
    return promisify(execFile)(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(script),
      'scripts/prepare-public-diff.mjs', 'https://corpus.example', 'owner/repo', dir, ...(withArchive ? [archive] : [])],
    { env: { ...process.env, GITHUB_OUTPUT: status } })
  }
  await run(preload, out)
  const output = (await readFile(join(out, 'jawiki/data.jsonl'), 'utf8')).trim().split('\n').map(s => JSON.parse(s))
  assert.deepEqual(output.map(r => [r.source_sample_id, r.text, r.status]), [['1', '現役', 'verified'], ['3', '橋', 'checked']])
  assert.match(await readFile(status, 'utf8'), /withdrawn=real-persona-chat/)
  assert.doesNotMatch(await readFile(join(out, 'README.md'), 'utf8'), /real-persona-chat\/data\.jsonl/)
  await assert.rejects(run(preload.replace("if (url.searchParams.get('coverage') !== '1')", 'if (false)'), join(root,'unconfigured'), false), /generation/)
  await assert.rejects(run(preload.replaceAll(gen, 'e'.repeat(64)), join(root,'old')), /generation/)
  const switched = preload.replace('next_cursor:null', "next_cursor:url.searchParams.has('after')?null:'1'")
    .replace("generation:'" + gen + "', evidence_epoch", "generation:url.searchParams.has('after')?null:'" + gen + "', evidence_epoch")
  await assert.rejects(run(switched, join(root,'switched')), /generation/)
  await assert.rejects(run(preload.replace('status:410', 'status:404'), join(root, 'error')), /HTTP 404/)
})

test('daily rollout accepts old pages only before activation and detects consent changes at upload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'azc-rollout-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const stateFile = join(dir, 'state')
  const mock = `
    globalThis.fetch = async input => {
      const url = new URL(input)
      if (url.hostname === 'huggingface.co') return Response.json({})
      const [, , , , dataset, revision] = url.pathname.split('/')
      return Response.json({dataset,source_revision:revision,next_cursor:null,name:'name',
        source_url:'https://example.org', license:'CC0',attribution:'fixture',items:[],...JSON.parse(process.env.META)})
    }
  `
  function run(protocol: string, meta: unknown, args: string[]) {
    return promisify(execFile)(process.execPath, ['--import','data:text/javascript,' + encodeURIComponent(mock),
      'scripts/prepare-public-diff.mjs','https://corpus.example', ...args], { env: {
      ...process.env, GITHUB_OUTPUT:stateFile, CORPUS_PUBLICATION_PROTOCOL:protocol, META:JSON.stringify(meta) } })
  }
  const state = async () => (await readFile(stateFile,'utf8')).match(/^state=(.*)$/gm)!.at(-1)!.slice(6)
  await run('legacy', {}, ['owner/repo', join(dir,'legacy')])
  await run('legacy', {}, ['--verify-state', await state()])
  await assert.rejects(run('window-v1', {}, ['owner/repo',join(dir,'strict')]), /epoch mismatch/)
  await assert.rejects(run('legacy', {generation:null}, ['owner/repo',join(dir,'partial')]), /epoch mismatch/)
  await run('window-v1', {generation:null,evidence_epoch:8}, ['owner/repo',join(dir,'new')])
  await assert.rejects(run('window-v1', {generation:null,evidence_epoch:9}, ['--verify-state',await state()]), /changed before upload/)
})

test('withdrawal recovery rechecks only positively identified sources', async () => {
  const mock = `
    globalThis.fetch = async input => {
      const [, , , , dataset, revision] = new URL(input).pathname.split('/')
      const code = JSON.parse(process.env.CODES)[dataset]
      if (code === undefined) throw Error('unexpected probe')
      return Response.json({status:'withdrawn',dataset,source_revision:revision,
        generation:null,evidence_epoch:process.env.INVALID ? null : 0}, {status:code})
    }
  `
  async function probe(codes: Record<string,number>, selection='all', invalid='') {
    const {stdout} = await promisify(execFile)(process.execPath, ['--import','data:text/javascript,' + encodeURIComponent(mock),
      'scripts/prepare-public-diff.mjs','https://corpus.example','--withdrawals',selection],
    {env:{...process.env,CODES:JSON.stringify(codes),INVALID:invalid}})
    return JSON.parse(stdout)
  }
  assert.deepEqual(await probe({jawiki:410,'real-persona-chat':404}), ['jawiki'])
  assert.deepEqual(await probe({jawiki:404,'real-persona-chat':410}), ['real-persona-chat'])
  assert.deepEqual(await probe({jawiki:200},'jawiki'), [])
  assert.deepEqual(await probe({jawiki:410},'jawiki','yes'), [])
})
