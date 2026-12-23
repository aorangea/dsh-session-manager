import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createZip, readZip } from '../lib/zip.js'
import { encodeSegment, projectKey, sessionLogPath } from '../lib/paths.js'
import {
  deleteSessions,
  encodeLog,
  exportSession,
  importBundle,
  installWorkspaceCascadeGuard,
  parseManifest,
} from '../lib/bundle.js'

function headerLine(id, cwd, extra = {}) {
  return JSON.stringify({ type: 'session', version: 4, id, createdAt: 1000, cwd, ...extra })
}

function writeLog(file, header, rest = '') {
  return fs.mkdir(join(file, '..'), { recursive: true })
    .then(() => fs.writeFile(file, encodeLog(JSON.stringify(header), rest)))
}

async function makeRoot() {
  const root = await fs.mkdtemp(join(tmpdir(), 'dsh-sm-'))
  const sessionsRoot = join(root, 'sessions')
  const attachmentsRoot = join(root, 'attachments', 'v1')
  await fs.mkdir(sessionsRoot, { recursive: true })
  await fs.mkdir(attachmentsRoot, { recursive: true })
  return { root, sessionsRoot, attachmentsRoot }
}

async function scanSessions(sessionsRoot) {
  const out = []
  let projects = []
  try { projects = await fs.readdir(sessionsRoot, { withFileTypes: true }) } catch { return out }
  for (const p of projects) {
    if (!p.isDirectory()) continue
    const pdir = join(sessionsRoot, p.name)
    for (const s of await fs.readdir(pdir, { withFileTypes: true }).catch(() => [])) {
      if (!s.isDirectory()) continue
      const file = join(pdir, s.name, 'session.v4.jsonl.zstd')
      try {
        const bytes = await fs.readFile(file)
        const text = zstdDecompressSync(bytes).toString('utf8')
        const header = JSON.parse(text.slice(0, text.indexOf('\n')))
        out.push({ header, location: { kind: 'jsonl', path: file }, revision: 'r1', sizeBytes: bytes.length })
      } catch {}
    }
  }
  return out
}

function makeCtx({ sessionsRoot, attachmentsRoot, workspaces, registryEntries = [] }) {
  const entities = new Map(workspaces.map(w => [w.id, w]))
  return {
    sessionPersistence: {
      config: { root: sessionsRoot },
      flush: async () => {},
      list: () => scanSessions(sessionsRoot),
    },
    attachments: { root: attachmentsRoot },
    workspaceRegistry: {
      get: id => entities.get(id),
      list: () => [...entities.values()],
      async delete(id) {
        const present = entities.has(id)
        entities.delete(id)
        return present
      },
    },
    registry: new Map(registryEntries.map((e, i) => [i, e])),
    removals: [],
    emit(type, ...args) {
      if (type === 'api-session/removed') this.removals.push(args[0])
    },
  }
}

function makeEntity(id, path, sessionIds = [], log = []) {
  const set = new Set(sessionIds)
  return {
    id,
    workspaceId: id,
    path,
    get sessionIds() { return [...set] },
    async attachSession(sid) {
      if (!set.has(sid)) { set.add(sid); log.push(['attach', sid]) }
    },
    async detachSession(sid) {
      set.delete(sid)
      log.push(['detach', sid])
    },
  }
}

test('paths mirror DSH JSONL backend encoding', () => {
  assert.equal(projectKey('X:\\work\\demo_proj'), '--X-work-demo_proj--')
  assert.equal(projectKey('X:/work/demo_proj'), '--X-work-demo_proj--')
  assert.equal(projectKey('C:\\Users\\demo\\.dsh\\workspaces\\a b'),
    '--C-Users-demo-.dsh-workspaces-a~0020b--')
  assert.equal(encodeSegment('session-03531fc0-419c-4cd3-abbc-0364f127cc24'),
    'session-03531fc0-419c-4cd3-abbc-0364f127cc24')
  assert.equal(encodeSegment('..'), '~002E~002E')
  assert.equal(encodeSegment('a~b/中文'), 'a~007Eb~002F~4E2D~6587')
})

test('zip roundtrip, unicode names, stored and deflated entries, traversal rejection', () => {
  const data = Buffer.from('hello session manager 你好')
  const buf = createZip([
    { name: 'manifest.json', data: Buffer.from('{}') },
    { name: 'a/中文.txt', data },
  ])
  const entries = readZip(buf)
  assert.equal(entries.get('manifest.json').toString(), '{}')
  assert.deepEqual(entries.get('a/中文.txt'), data)

  const deflated = createZip([{ name: 'x.txt', data }], new Date(), { compress: true })
  assert.deepEqual(readZip(deflated).get('x.txt'), data)

  assert.throws(() => createZip([{ name: '../evil.txt', data: Buffer.from('x') }]), /不安全|非法|路径/)
  assert.throws(() => createZip([{ name: '/abs.txt', data: Buffer.from('x') }]), /不安全|非法|路径/)
})

test('zstd log encoding keeps first frame as exactly one header line', () => {
  const encoded = encodeLog(headerLine('s1', '/tmp/ws'), '{"type":"x"}\n')
  const firstFrameLength = zstdCompressSync(Buffer.from(headerLine('s1', '/tmp/ws') + '\n')).length
  assert.equal(encoded.subarray(0, firstFrameLength).equals(
    zstdCompressSync(Buffer.from(headerLine('s1', '/tmp/ws') + '\n'))), true)
  const text = zstdDecompressSync(encoded).toString('utf8')
  assert.equal(text, headerLine('s1', '/tmp/ws') + '\n{"type":"x"}\n')
})

test('export includes closure and attachments; import restores into another machine', async () => {
  const src = await makeRoot()
  const dst = await makeRoot()
  const srcWs = join(src.root, 'workspace-a')
  const srcHeader = JSON.parse(headerLine('session-parent', srcWs, { title: '父会话' }))
  const childHeader = JSON.parse(headerLine('session-child', srcWs, { parentSession: 'session-parent', origin: 'subagent' }))
  const image = Buffer.from('fake-png-bytes')
  const imageSha = createHash('sha256').update(image).digest('hex')
  const fileBytes = Buffer.from('file-attachment-bytes')
  const fileSha = createHash('sha256').update(fileBytes).digest('hex')

  const parentEvents = [
    JSON.stringify({ type: 'message', content: [{ type: 'image', attachment: { attachmentId: `sha256:${imageSha}`, mediaType: 'image/png', bytes: image.length } }] }),
    JSON.stringify({ type: 'message', content: [{ type: 'file', attachment: { attachmentId: `sha256:${fileSha}`, name: '报告.txt', mediaType: 'text/plain' } }] }),
  ].join('\n') + '\n'
  await writeLog(sessionLogPath(src.sessionsRoot, srcWs, 'session-parent'), srcHeader, parentEvents)
  await writeLog(sessionLogPath(src.sessionsRoot, srcWs, 'session-child'), childHeader, '')
  await fs.mkdir(join(src.attachmentsRoot, 'objects', imageSha.slice(0, 2)), { recursive: true })
  await fs.writeFile(join(src.attachmentsRoot, 'objects', imageSha.slice(0, 2), imageSha), image)
  await fs.mkdir(join(src.attachmentsRoot, 'files', fileSha.slice(0, 2), fileSha), { recursive: true })
  await fs.writeFile(join(src.attachmentsRoot, 'files', fileSha.slice(0, 2), fileSha, '报告.txt'), fileBytes)
  await fs.mkdir(join(src.attachmentsRoot, 'file-objects', fileSha.slice(0, 2)), { recursive: true })
  await fs.writeFile(join(src.attachmentsRoot, 'file-objects', fileSha.slice(0, 2), fileSha), fileBytes)

  const srcEntity = makeEntity('w-src', srcWs, ['session-parent'])
  const srcCtx = makeCtx({ sessionsRoot: src.sessionsRoot, attachmentsRoot: src.attachmentsRoot, workspaces: [srcEntity] })
  const exported = await exportSession(srcCtx, 'session-parent', { title: '父会话', workspaceTitle: '源工作区' })
  assert.match(exported.filename, /父会话.*\.dsh-session\.zip$/)
  assert.equal(exported.manifest.sessions.length, 2)
  assert.equal(exported.manifest.attachments.length, 2)
  assert.deepEqual(exported.manifest.sessions.map(s => s.id).sort(), ['session-child', 'session-parent'])
  assert.equal(parseManifest(readZip(exported.buffer).get('manifest.json')).format, 'dsh-session-bundle')

  const dstWs = join(dst.root, 'workspace-b')
  await fs.mkdir(dstWs, { recursive: true })
  const log = []
  const dstEntity = makeEntity('w-dst', dstWs, [], log)
  const dstCtx = makeCtx({ sessionsRoot: dst.sessionsRoot, attachmentsRoot: dst.attachmentsRoot, workspaces: [dstEntity] })
  const result = await importBundle(dstCtx, 'w-dst', exported.buffer)
  assert.equal(result.ok, true)
  assert.equal(result.imported.length, 2)
  assert.deepEqual(result.topLevel, ['session-parent'])
  assert.deepEqual(log, [['attach', 'session-parent']])

  const dstCanonical = await fs.realpath(dstWs)
  const parentPath = sessionLogPath(dst.sessionsRoot, dstCanonical, 'session-parent')
  const childPath = sessionLogPath(dst.sessionsRoot, dstCanonical, 'session-child')
  const parentText = zstdDecompressSync(await fs.readFile(parentPath)).toString('utf8')
  const childText = zstdDecompressSync(await fs.readFile(childPath)).toString('utf8')
  assert.equal(JSON.parse(parentText.slice(0, parentText.indexOf('\n'))).cwd, dstCanonical)
  assert.equal(JSON.parse(childText.slice(0, childText.indexOf('\n'))).cwd, dstCanonical)
  assert.ok(parentText.includes(`sha256:${imageSha}`))
  const firstFrame = zstdCompressSync(Buffer.from(parentText.slice(0, parentText.indexOf('\n') + 1)))
  assert.equal((await fs.readFile(parentPath)).subarray(0, firstFrame.length).equals(firstFrame), true)
  assert.deepEqual(await fs.readFile(join(dst.attachmentsRoot, 'objects', imageSha.slice(0, 2), imageSha)), image)
  assert.deepEqual(await fs.readFile(join(dst.attachmentsRoot, 'files', fileSha.slice(0, 2), fileSha, '报告.txt')), fileBytes)

  await assert.rejects(() => importBundle(dstCtx, 'w-dst', exported.buffer), /已存在相同 ID/)

  const badEntry = 'sessions/session-fresh/session.v4.jsonl.zstd'
  const bad = createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({
      ...exported.manifest,
      sessions: [{ id: 'session-fresh', entry: badEntry, parentSession: null, isSubagent: false, root: true, title: 'bad' }],
      attachments: [{ attachmentId: `sha256:${'a'.repeat(64)}`, sha256: 'a'.repeat(64), kind: 'image', entry: 'attachments/objects/aa/' + 'a'.repeat(64) }],
      title: 'bad',
    })) },
    { name: badEntry, data: encodeLog(headerLine('session-fresh', '/tmp/ws'), '') },
    { name: 'attachments/objects/aa/' + 'a'.repeat(64), data: Buffer.from('tampered') },
  ])
  const badWs = join(dst.root, 'workspace-c')
  await fs.mkdir(badWs, { recursive: true })
  const badCtx = makeCtx({ sessionsRoot: dst.sessionsRoot, attachmentsRoot: dst.attachmentsRoot, workspaces: [makeEntity('w-bad', badWs)] })
  await assert.rejects(() => importBundle(badCtx, 'w-bad', bad), /校验失败/)

  const delCtx = makeCtx({ sessionsRoot: dst.sessionsRoot, attachmentsRoot: dst.attachmentsRoot, workspaces: [dstEntity] })
  const del = await deleteSessions(delCtx, ['session-parent'])
  assert.equal(del.ok, true)
  assert.deepEqual([...del.deleted].sort(), ['session-child', 'session-parent'])
  assert.equal(await fs.stat(parentPath).catch(() => null), null)
  assert.equal(await fs.stat(childPath).catch(() => null), null)
  assert.equal(dstEntity.sessionIds.includes('session-parent'), false)
  assert.deepEqual(delCtx.removals.sort(), ['session-child', 'session-parent'])
})

test('deleteSessions disposes live Cordis lifecycle effect and notifies removed', async () => {
  const root = await makeRoot()
  const wsPath = join(root.root, 'ws')
  const header = JSON.parse(headerLine('session-live', wsPath, { title: 'live' }))
  const file = sessionLogPath(root.sessionsRoot, wsPath, 'session-live')
  await writeLog(file, header, '')
  let disposed = 0
  const effect = Symbol.for('cordis.effect')
  const disposer = () => { disposed++ }
  disposer[effect] = { label: 'agentLoop.lifecycle(session-live)' }
  const registry = new Map([['agent-1', {
    runtime: { fibers: new Map([['f1', { _disposables: new Map([['d1', disposer]]) }]]) },
  }]])
  const entity = makeEntity('w1', wsPath, ['session-live'])
  const ctx = makeCtx({ sessionsRoot: root.sessionsRoot, attachmentsRoot: root.attachmentsRoot, workspaces: [entity] })
  ctx.registry = { values: () => registry.values() }
  const result = await deleteSessions(ctx, ['session-live'])
  assert.equal(result.ok, true)
  assert.equal(disposed, 1)
  assert.deepEqual(ctx.removals, ['session-live'])
  assert.equal(await fs.stat(join(file, '..')).catch(() => null), null)
})

test('workspace delete cascade guard purges workspace sessions through registry.delete', async () => {
  const root = await makeRoot()
  const wsPath = join(root.root, 'ws2')
  for (const id of ['w-s1', 'w-s2']) {
    await writeLog(sessionLogPath(root.sessionsRoot, wsPath, id), JSON.parse(headerLine(id, wsPath)), '')
  }
  const entity = makeEntity('w-cascade', wsPath, ['w-s1', 'w-s2'])
  const ctx = makeCtx({ sessionsRoot: root.sessionsRoot, attachmentsRoot: root.attachmentsRoot, workspaces: [entity] })
  const dispose = installWorkspaceCascadeGuard(ctx)
  assert.equal(typeof ctx.workspaceRegistry.__dshSessionManagerOriginalDelete, 'object')
  const removed = await ctx.workspaceRegistry.delete('w-cascade')
  assert.equal(removed, true)
  assert.equal(ctx.workspaceRegistry.get('w-cascade'), undefined)
  assert.equal(await fs.stat(join(sessionLogPath(root.sessionsRoot, wsPath, 'w-s1'), '..')).catch(() => null), null)
  assert.equal(await fs.stat(join(sessionLogPath(root.sessionsRoot, wsPath, 'w-s2'), '..')).catch(() => null), null)
  assert.equal((await scanSessions(root.sessionsRoot)).length, 0)
  dispose()
  assert.equal(ctx.workspaceRegistry.__dshSessionManagerOriginalDelete, undefined)
})

test('side and rewind conversations are independent of their source session', async () => {
  const root = await makeRoot()
  const wsPath = join(root.root, 'ws3')
  await fs.mkdir(wsPath, { recursive: true })
  const headers = {
    'session-main': { createdAt: 1000, isSeeded: false },
    'session-sub': { createdAt: 1100, isSeeded: false, parentSession: 'session-main', origin: 'subagent', delegationDepth: 1 },
    'session-side': { createdAt: 1200, isSeeded: true, parentSession: 'session-main', origin: 'side' },
    'session-rewind': { createdAt: 1300, isSeeded: true, parentSession: 'session-main', origin: 'rewind' },
  }
  for (const [id, extra] of Object.entries(headers)) {
    await writeLog(sessionLogPath(root.sessionsRoot, wsPath, id), JSON.parse(headerLine(id, wsPath, extra)), '')
  }
  const entity = makeEntity('w3', wsPath, Object.keys(headers))
  const ctx = makeCtx({ sessionsRoot: root.sessionsRoot, attachmentsRoot: root.attachmentsRoot, workspaces: [entity] })

  const exported = await exportSession(ctx, 'session-main', { title: '主会话' })
  assert.deepEqual(exported.manifest.sessions.map(s => s.id).sort(), ['session-main', 'session-sub'])

  const del = await deleteSessions(ctx, ['session-main'])
  assert.equal(del.ok, true)
  assert.deepEqual(del.deleted.sort(), ['session-main', 'session-sub'])
  const remaining = (await scanSessions(root.sessionsRoot)).map(s => s.header.id).sort()
  assert.deepEqual(remaining, ['session-rewind', 'session-side'])
})
