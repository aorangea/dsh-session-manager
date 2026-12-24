import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { createZip, readZip } from '../lib/zip.js'
import { encodeSegment, projectKey, sessionLogPath } from '../lib/paths.js'
import { deleteSessions, installWorkspaceCascadeGuard } from '../lib/bundle.js'
import {
  convertSessionToDeepSeek,
  exportDeepSeekSession,
  parseSessionLog,
  DEEPSEEK_EXPORT_VERSION,
} from '../lib/deepseek-export.js'

function headerLine(id, cwd, extra = {}) {
  return JSON.stringify({ type: 'session', version: 4, id, createdAt: 1000, cwd, ...extra })
}

/** Build an in-memory DSH v4 session log (header + event lines). */
function makeLogBuffer(header, events) {
  const lines = [JSON.stringify(header), ...events.map(event => JSON.stringify(event))]
  return zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8'))
}

function ev(seq, time, type, data) {
  return { seq, time, type, data }
}

function userMessage(seq, time, content, kind = 'user') {
  return ev(seq, time, 'user/message', {
    role: 'user',
    source: { kind },
    content: Array.isArray(content) ? content : [{ type: 'text', text: content }],
  })
}

function assistantMessage(seq, time, turn, step, content) {
  return ev(seq, time, 'assistant/message', {
    turn,
    step,
    message: { id: `a-${turn}-${step}`, role: 'assistant', content },
    stream: [],
  })
}

function toolCall(seq, time, turn, step, callId, name, args) {
  return ev(seq, time, 'tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) })
}

function toolResult(seq, time, turn, step, callId, meta, content = 'tool output', isError = false) {
  return ev(seq, time, 'tool/result', {
    turn,
    step,
    meta,
    message: {
      id: `t-${callId}`,
      role: 'tool',
      toolCallId: callId,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text: content }],
      isError,
    },
  })
}

function turnStart(seq, time, turn) {
  return ev(seq, time, 'turn/start', { turn })
}

function stepStart(seq, time, turn, step) {
  return ev(seq, time, 'step/start', { turn, step })
}

function turnEnd(seq, time, turn, kind = 'completed') {
  return ev(seq, time, 'turn/end', { turn, reason: { kind } })
}

async function makeRoot() {
  const root = await fs.mkdtemp(join(tmpdir(), 'dsh-sm-'))
  const sessionsRoot = join(root, 'sessions')
  const attachmentsRoot = join(root, 'attachments', 'v1')
  await fs.mkdir(sessionsRoot, { recursive: true })
  await fs.mkdir(attachmentsRoot, { recursive: true })
  return { root, sessionsRoot, attachmentsRoot }
}

function makeCtx({ sessionsRoot, attachmentsRoot, workspaces, snapshots = [], registryEntries = [] }) {
  const entities = new Map(workspaces.map(w => [w.id, w]))
  return {
    sessionPersistence: {
      config: { root: sessionsRoot },
      flush: async () => {},
      list: async () => snapshots,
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

function tinyPng() {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
}

test('paths mirror DSH JSONL backend encoding', () => {
  assert.equal(projectKey('F:\\project\\dsh_space'), '--F-project-dsh_space--')
  assert.equal(projectKey('F:/project/dsh_space'), '--F-project-dsh_space--')
  assert.equal(projectKey('C:\\Users\\cc134.WORKSTATION\\.dsh\\workspaces\\a b'),
    '--C-Users-cc134.WORKSTATION-.dsh-workspaces-a~0020b--')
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

test('parseSessionLog reads v4 header and events', () => {
  const header = { type: 'session', version: 4, id: 'session-a', createdAt: 1000, cwd: '/tmp/ws' }
  const parsed = parseSessionLog(makeLogBuffer(header, [
    turnStart(0, 1100, 1),
    userMessage(1, 1200, 'hello'),
    turnEnd(2, 1300, 1),
  ]))
  assert.equal(parsed.header.id, 'session-a')
  assert.deepEqual(parsed.events.map(event => event.type), ['turn/start', 'user/message', 'turn/end'])
})

test('convertSessionToDeepSeek emits DeepSeek export v3 with text, thinking, web cards and images', async () => {
  const image = tinyPng()
  const imageSha = createHash('sha256').update(image).digest('hex')
  const fileSha = createHash('sha256').update('report').digest('hex')
  const header = { type: 'session', version: 4, id: 'session-export', createdAt: 1000, cwd: '/tmp/ws', title: '原始标题' }
  const events = [
    turnStart(0, 1100, 1),
    stepStart(1, 1101, 1, 1),
    userMessage(2, 1200, [
      { type: 'text', text: '帮我查一下 DSH 文档' },
      { type: 'image', attachment: { attachmentId: `sha256:${imageSha}`, mediaType: 'image/png', bytes: image.length, name: '截图 1.png' } },
      { type: 'file', attachment: { attachmentId: `sha256:${fileSha}`, mediaType: 'text/plain', bytes: 6, name: '报告.txt' } },
    ]),
    userMessage(3, 1201, 'runtime boilerplate', 'runtime-context'),
    assistantMessage(4, 1300, 1, 1, [
      { type: 'reasoning', text: '先搜索' },
      { type: 'tool-call', id: 'c1', name: 'web_search', arguments: JSON.stringify({ queries: ['DSH 文档', 'site:example.com foo'] }) },
    ]),
    toolCall(5, 1300, 1, 1, 'c1', 'web_search', { queries: ['DSH 文档', 'site:example.com foo'] }),
    toolResult(6, 1310, 1, 1, 'c1', {
      sources: [{ url: 'https://example.com/a', title: 'A', snippet: 'snip', publishedAt: '2026-01-02' }],
      truncated: false,
    }),
    assistantMessage(7, 1400, 1, 2, [
      { type: 'reasoning', text: '再打开页面' },
      { type: 'tool-call', id: 'c2', name: 'web_fetch', arguments: JSON.stringify({ url: 'https://example.com/a' }) },
    ]),
    toolCall(8, 1400, 1, 2, 'c2', 'web_fetch', { url: 'https://example.com/a' }),
    toolResult(9, 1410, 1, 2, 'c2', { url: 'https://example.com/a', statusCode: 200, truncated: false }),
    assistantMessage(10, 1500, 1, 3, [
      { type: 'reasoning', text: '整理答案' },
      { type: 'text', text: '答案完成' },
    ]),
    turnEnd(11, 1600, 1, 'completed'),
    turnStart(12, 1700, 2),
    stepStart(13, 1701, 2, 1),
    userMessage(14, 1800, '这一轮被中断'),
    turnEnd(15, 1900, 2, 'interrupted'),
  ]
  const read = []
  const converted = await convertSessionToDeepSeek({
    sessionId: 'session-export',
    header,
    events,
    options: { title: '导出标题' },
    readAttachment: async attachment => {
      read.push(attachment.attachmentId)
      return image
    },
  })
  assert.equal(converted.manifest.export_format_version, DEEPSEEK_EXPORT_VERSION)
  assert.deepEqual(converted.index, [{
    id: 'session-export',
    inserted_at: new Date(1200).toISOString(),
    updated_at: new Date(1900).toISOString(),
  }])
  const conversation = converted.conversation
  assert.equal(conversation.id, 'session-export')
  assert.equal(conversation.title, '导出标题')
  assert.equal(conversation.messages.length, 4)
  assert.deepEqual(conversation.messages.map(message => message.role), ['USER', 'ASSISTANT', 'USER', 'ASSISTANT'])
  assert.deepEqual(conversation.messages.map(message => message.parent_id), [null, 1, 2, 3])
  assert.equal(conversation.current_message_id, 4)

  const user = conversation.messages[0]
  assert.deepEqual(user.fragments[0], { type: 'REQUEST', content: '帮我查一下 DSH 文档' })
  const fileFragment = user.fragments[1]
  assert.equal(fileFragment.type, 'FILE')
  assert.equal(fileFragment.files.length, 2)
  const imageFile = fileFragment.files[0]
  assert.equal(imageFile.is_image, true)
  assert.equal(imageFile.file_name, '截图 1.png')
  assert.match(imageFile.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  assert.equal(imageFile.export_path, `chat_sessions/session-export_files/${imageFile.id}_截图 1.png`)
  assert.equal(fileFragment.files[1].is_image, false)
  assert.equal(fileFragment.files[1].export_path, null)
  assert.deepEqual(read, [`sha256:${imageSha}`])

  const assistant = conversation.messages[1]
  assert.equal(assistant.status, 'FINISHED')
  assert.deepEqual(assistant.fragments, [
    { type: 'THINK', content: '先搜索', elapsed_secs: 0 },
    {
      type: 'TOOL_SEARCH',
      queries: ['DSH 文档', 'site:example.com foo'],
      results: [{ url: 'https://example.com/a', title: 'A', snippet: 'snip', published_at: '2026-01-02' }],
      status: 'FINISHED',
      stage_id: 1,
    },
    { type: 'THINK', content: '再打开页面', elapsed_secs: 0 },
    { type: 'TOOL_OPEN', status: 'FINISHED', url: 'https://example.com/a', stage_id: 2 },
    { type: 'THINK', content: '整理答案', elapsed_secs: 0 },
    { type: 'RESPONSE', content: '答案完成' },
  ])

  assert.deepEqual(conversation.messages[2].fragments, [{ type: 'REQUEST', content: '这一轮被中断' }])
  assert.equal(conversation.messages[3].status, 'INCOMPLETE')
  assert.deepEqual(conversation.messages[3].fragments, [])

  const entries = new Map(converted.entries.map(entry => [entry.name, entry.data]))
  assert.ok(entries.has('manifest.json'))
  assert.ok(entries.has('chat_session_index.json'))
  assert.ok(entries.has('chat_sessions/session-export.json'))
  assert.deepEqual(entries.get(imageFile.export_path), image)
})

test('convertSessionToDeepSeek skips non-user context and rejects empty sessions', async () => {
  const header = { type: 'session', version: 4, id: 'session-empty', createdAt: 1000, cwd: '/tmp/ws' }
  await assert.rejects(() => convertSessionToDeepSeek({
    sessionId: 'session-empty',
    header,
    events: [
      turnStart(0, 1100, 1),
      userMessage(1, 1200, 'runtime only', 'runtime-context'),
      turnEnd(2, 1300, 1),
    ],
  }), /还没有可导出/)

  const converted = await convertSessionToDeepSeek({
    sessionId: 'session-empty',
    header,
    events: [
      turnStart(0, 1100, 1),
      userMessage(1, 1200, '真实提问'),
      userMessage(2, 1201, 'skill catalog', 'skill-catalog'),
      assistantMessage(3, 1300, 1, 1, [{ type: 'tool-call', id: 'c1', name: 'ops_bash', arguments: '{}' }]),
      turnEnd(4, 1400, 1, 'completed'),
    ],
  })
  assert.equal(converted.conversation.messages[0].fragments[0].content, '真实提问')
  assert.equal(converted.conversation.messages[1].status, 'EMPTY')
  assert.deepEqual(converted.conversation.messages[1].fragments, [])
})

test('exportDeepSeekSession writes a zip with attachment bytes and only the selected session', async () => {
  const root = await makeRoot()
  const wsPath = join(root.root, 'workspace-a')
  const image = tinyPng()
  const imageSha = createHash('sha256').update(image).digest('hex')
  const header = { type: 'session', version: 4, id: 'session-parent', createdAt: 1000, cwd: wsPath, title: '父会话' }
  const events = [
    turnStart(0, 1100, 1),
    userMessage(1, 1100, [
      { type: 'text', text: '看图' },
      { type: 'image', attachment: { attachmentId: `sha256:${imageSha}`, mediaType: 'image/png', bytes: image.length, name: 'pic.png' } },
    ]),
    assistantMessage(2, 1200, 1, 1, [{ type: 'text', text: '看到了' }]),
    turnEnd(3, 1300, 1),
  ]
  const file = sessionLogPath(root.sessionsRoot, wsPath, 'session-parent')
  await fs.mkdir(join(file, '..'), { recursive: true })
  await fs.writeFile(file, makeLogBuffer(header, events))
  await fs.mkdir(join(root.attachmentsRoot, 'objects', imageSha.slice(0, 2)), { recursive: true })
  await fs.writeFile(join(root.attachmentsRoot, 'objects', imageSha.slice(0, 2), imageSha), image)

  const childHeader = { type: 'session', version: 4, id: 'session-child', createdAt: 1000, cwd: wsPath, parentSession: 'session-parent', origin: 'subagent' }
  const childFile = sessionLogPath(root.sessionsRoot, wsPath, 'session-child')
  await fs.mkdir(join(childFile, '..'), { recursive: true })
  await fs.writeFile(childFile, makeLogBuffer(childHeader, []))

  const snapshots = [
    { header, location: { kind: 'jsonl', path: file } },
    { header: childHeader, location: { kind: 'jsonl', path: childFile } },
  ]
  const ctx = makeCtx({
    sessionsRoot: root.sessionsRoot,
    attachmentsRoot: root.attachmentsRoot,
    workspaces: [makeEntity('w1', wsPath, ['session-parent'])],
    snapshots,
  })
  const exported = await exportDeepSeekSession(ctx, 'session-parent', { title: '父会话' })
  assert.match(exported.filename, /^deepseek_data-父会话-\d{8}-\d{6}\.zip$/)
  const entries = readZip(exported.buffer)
  assert.deepEqual(JSON.parse(entries.get('manifest.json').toString()), { export_format_version: 3 })
  assert.equal(entries.has('chat_sessions/session-parent.json'), true)
  assert.equal(entries.has('chat_sessions/session-child.json'), false)
  const conversation = JSON.parse(entries.get('chat_sessions/session-parent.json').toString())
  const fileEntry = conversation.messages[0].fragments[1].files[0]
  assert.deepEqual(entries.get(fileEntry.export_path), image)
  assert.equal(JSON.parse(entries.get('chat_session_index.json').toString())[0].id, 'session-parent')
})

test('deleteSessions disposes live Cordis lifecycle effect and notifies removed', async () => {
  const root = await makeRoot()
  const wsPath = join(root.root, 'ws')
  const header = { type: 'session', version: 4, id: 'session-live', createdAt: 1000, cwd: wsPath, title: 'live' }
  const file = sessionLogPath(root.sessionsRoot, wsPath, 'session-live')
  await fs.mkdir(join(file, '..'), { recursive: true })
  await fs.writeFile(file, makeLogBuffer(header, []))
  let disposed = 0
  const disposer = () => { disposed++ }
  disposer[Symbol.for('cordis.effect')] = { label: 'agentLoop.lifecycle(session-live)' }
  const registry = new Map([['agent-1', {
    runtime: { fibers: new Map([['f1', { _disposables: new Map([['d1', disposer]]) }]]) },
  }]])
  const entity = makeEntity('w1', wsPath, ['session-live'])
  const ctx = makeCtx({
    sessionsRoot: root.sessionsRoot,
    attachmentsRoot: root.attachmentsRoot,
    workspaces: [entity],
    snapshots: [{ header, location: { kind: 'jsonl', path: file } }],
  })
  ctx.registry = { values: () => registry.values() }
  const result = await deleteSessions(ctx, ['session-live'])
  assert.equal(result.ok, true)
  assert.equal(disposed, 1)
  assert.deepEqual(ctx.removals, ['session-live'])
  assert.equal(await fs.stat(join(file, '..')).catch(() => null), null)
})

test('deleteSessions removes subagent children but leaves side and rewind sessions', async () => {
  const root = await makeRoot()
  const wsPath = join(root.root, 'ws3')
  const headers = {
    'session-main': { createdAt: 1000, isSeeded: false },
    'session-sub': { createdAt: 1100, isSeeded: false, parentSession: 'session-main', origin: 'subagent', delegationDepth: 1 },
    'session-side': { createdAt: 1200, isSeeded: true, parentSession: 'session-main', origin: 'side' },
    'session-rewind': { createdAt: 1300, isSeeded: true, parentSession: 'session-main', origin: 'rewind' },
  }
  const snapshots = []
  for (const [id, extra] of Object.entries(headers)) {
    const header = JSON.parse(headerLine(id, wsPath, extra))
    const file = sessionLogPath(root.sessionsRoot, wsPath, id)
    await fs.mkdir(join(file, '..'), { recursive: true })
    await fs.writeFile(file, makeLogBuffer(header, []))
    snapshots.push({ header, location: { kind: 'jsonl', path: file } })
  }
  const entity = makeEntity('w3', wsPath, Object.keys(headers))
  const ctx = makeCtx({
    sessionsRoot: root.sessionsRoot,
    attachmentsRoot: root.attachmentsRoot,
    workspaces: [entity],
    snapshots,
  })
  const del = await deleteSessions(ctx, ['session-main'])
  assert.equal(del.ok, true)
  assert.deepEqual(del.deleted.sort(), ['session-main', 'session-sub'])
  const remaining = (await fs.readdir(join(root.sessionsRoot, projectKey(wsPath)))).sort()
  assert.deepEqual(remaining, ['session-rewind', 'session-side'])
})

test('workspace delete cascade guard purges workspace sessions through registry.delete', async () => {
  const root = await makeRoot()
  const wsPath = join(root.root, 'ws2')
  const snapshots = []
  for (const id of ['w-s1', 'w-s2']) {
    const header = JSON.parse(headerLine(id, wsPath))
    const file = sessionLogPath(root.sessionsRoot, wsPath, id)
    await fs.mkdir(join(file, '..'), { recursive: true })
    await fs.writeFile(file, makeLogBuffer(header, []))
    snapshots.push({ header, location: { kind: 'jsonl', path: file } })
  }
  const entity = makeEntity('w-cascade', wsPath, ['w-s1', 'w-s2'])
  const ctx = makeCtx({
    sessionsRoot: root.sessionsRoot,
    attachmentsRoot: root.attachmentsRoot,
    workspaces: [entity],
    snapshots,
  })
  const dispose = installWorkspaceCascadeGuard(ctx)
  assert.equal(typeof ctx.workspaceRegistry.__dshSessionManagerOriginalDelete, 'object')
  const removed = await ctx.workspaceRegistry.delete('w-cascade')
  assert.equal(removed, true)
  assert.equal(ctx.workspaceRegistry.get('w-cascade'), undefined)
  assert.equal(await fs.stat(join(sessionLogPath(root.sessionsRoot, wsPath, 'w-s1'), '..')).catch(() => null), null)
  assert.equal(await fs.stat(join(sessionLogPath(root.sessionsRoot, wsPath, 'w-s2'), '..')).catch(() => null), null)
  dispose()
  assert.equal(ctx.workspaceRegistry.__dshSessionManagerOriginalDelete, undefined)
})
