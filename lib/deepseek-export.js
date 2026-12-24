import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { createZip } from './zip.js'
import { safeAttachmentName, sanitizeFileStem, sessionLogPath, timestampForFile } from './paths.js'

/** DeepSeek export format version understood by DSH's built-in chat importer. */
export const DEEPSEEK_EXPORT_VERSION = 3

const MAX_SESSION_BYTES = 512 * 1024 * 1024
const SHA_RE = /^(?:sha256:)?([a-f0-9]{64})$/
const IMAGE_EXTENSIONS = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
])
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

function asString(value) {
  return typeof value === 'string' ? value : ''
}

function nonEmpty(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text.length > 0 ? value : undefined
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseJson(value, fallback) {
  if (typeof value !== 'string') return value ?? fallback
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

function isoTime(value, fallback) {
  const number = Number(value)
  const ms = Number.isFinite(number) && number >= 0 ? number : fallback
  return new Date(ms).toISOString()
}

function extensionOf(name) {
  const leaf = String(name || '').replace(/\\/g, '/').split('/').pop() || ''
  const index = leaf.lastIndexOf('.')
  return index > 0 ? leaf.slice(index).toLowerCase() : ''
}

function uuidFromSeed(seed) {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function displayAttachmentName(attachment, isImage) {
  let name = safeAttachmentName(attachment?.name || '')
  if (!name || name === 'file') name = isImage ? 'image' : 'file'
  if (isImage) {
    const desired = IMAGE_EXTENSIONS.get(String(attachment?.mediaType || '').toLowerCase())
    const ext = extensionOf(name)
    if (SUPPORTED_IMAGE_EXTENSIONS.has(ext)) return name
    if (desired) return `${name}${desired}`
  }
  return name
}

function sessionRootOf(ctx, snapshots) {
  const configured = ctx.sessionPersistence?.config?.root
  if (typeof configured === 'string' && configured.length > 0) return configured
  for (const snap of snapshots) {
    const path = snap?.location?.path
    if (typeof path === 'string' && path.length > 0) return dirname(dirname(path))
  }
  throw httpError(500, '无法确定会话存储目录')
}

function attachmentsRootOf(ctx, sessionsRoot) {
  const configured = ctx.attachments?.root
  if (typeof configured === 'string' && configured.length > 0) return configured
  return join(dirname(sessionsRoot), 'attachments', 'v1')
}

function decompress(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4 || !bytes.subarray(0, 4).equals(ZSTD_MAGIC)) {
    throw new Error('会话日志不是 Zstandard 格式')
  }
  const text = zstdDecompressSync(bytes).toString('utf8')
  if (!text.endsWith('\n')) throw new Error('会话日志缺少完整行结尾')
  return text
}

/** Parse a DSH session log into its header and event array. */
export function parseSessionLog(bytes) {
  const text = decompress(bytes)
  const lines = text.split('\n')
  const first = lines.shift()
  if (!first) throw new Error('会话日志为空')
  const header = JSON.parse(first)
  if (!header || header.type !== 'session' || typeof header.id !== 'string') {
    throw new Error('会话日志第一行不是有效的会话头')
  }
  const events = []
  for (const line of lines) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (isRecord(event) && typeof event.type === 'string') events.push(event)
    } catch {
      // A damaged trailing event should not prevent exporting the intact prefix.
    }
  }
  return { header, events }
}

function isHumanUserMessage(data) {
  if (!isRecord(data)) return false
  const source = data.source
  return !isRecord(source) || source.kind === 'user'
}

function collectToolResults(events) {
  const results = new Map()
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const message = event.data?.message
    const callId = nonEmpty(message?.toolCallId)
      || nonEmpty(message?.source?.callId)
      || nonEmpty(event.data?.toolCallId)
    if (!callId) continue
    results.set(callId, {
      isError: message?.isError === true,
      meta: event.data?.meta,
      time: event.time,
    })
  }
  return results
}

function collectTurns(events) {
  const turns = []
  let current = null
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = {
        turn: event.data?.turn,
        userBlocks: [],
        assistantEvents: [],
        endReason: undefined,
        time: event.time,
        lastTime: event.time,
        userTime: undefined,
      }
      turns.push(current)
      continue
    }
    if (event.type === 'user/message') {
      if (!current) {
        current = {
          turn: turns.length + 1,
          userBlocks: [],
          assistantEvents: [],
          endReason: undefined,
          time: event.time,
          lastTime: event.time,
          userTime: undefined,
        }
        turns.push(current)
      }
      if (isHumanUserMessage(event.data)) {
        if (current.userTime === undefined) current.userTime = event.time
        const content = Array.isArray(event.data?.content) ? event.data.content : []
        for (const block of content) current.userBlocks.push(block)
      }
      current.lastTime = event.time ?? current.lastTime
      continue
    }
    if (event.type === 'assistant/message') {
      if (!current) continue
      const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      current.assistantEvents.push({
        step: Number.isFinite(event.data?.step) ? event.data.step : current.assistantEvents.length + 1,
        time: event.time,
        blocks,
      })
      current.lastTime = event.time ?? current.lastTime
      continue
    }
    if (event.type === 'turn/end') {
      if (current) {
        current.endReason = event.data?.reason?.kind
        current.lastTime = event.time ?? current.lastTime
      }
      current = null
    }
  }
  return turns
}

function searchQueries(args) {
  const list = Array.isArray(args?.queries)
    ? args.queries
    : typeof args?.query === 'string' ? [args.query] : []
  return list.filter(query => typeof query === 'string' && query.trim().length > 0)
}

function searchResults(meta) {
  const sources = Array.isArray(meta?.sources) ? meta.sources : []
  const results = []
  for (const source of sources) {
    if (!isRecord(source) || typeof source.url !== 'string' || source.url.length === 0) continue
    const result = { url: source.url }
    const title = nonEmpty(source.title)
    const snippet = nonEmpty(source.snippet) ?? nonEmpty(source.summary)
    const publishedAt = nonEmpty(source.publishedAt) ?? nonEmpty(source.published_at)
    if (title !== undefined) result.title = title
    if (snippet !== undefined) result.snippet = snippet
    if (publishedAt !== undefined) result.published_at = publishedAt
    results.push(result)
  }
  return results
}

function fragmentsFromAssistantEvents(assistantEvents, toolResults) {
  const fragments = []
  for (const { step, blocks } of assistantEvents) {
    const stage = Number.isInteger(step) ? step : null
    for (const block of blocks) {
      if (!isRecord(block) || typeof block.type !== 'string') continue
      if (block.type === 'reasoning') {
        const text = asString(block.text)
        if (text.length > 0) fragments.push({ type: 'THINK', content: text, elapsed_secs: 0 })
        continue
      }
      if (block.type === 'text') {
        const text = asString(block.text)
        if (text.length > 0) fragments.push({ type: 'RESPONSE', content: text })
        continue
      }
      if (block.type !== 'tool-call') continue
      const name = block.name
      const args = parseJson(block.arguments, {}) || {}
      const result = toolResults.get(block.id)
      if (name === 'web_search') {
        const queries = searchQueries(args)
        const status = result === undefined ? 'WIP' : result.isError ? 'FAILED' : 'FINISHED'
        if (status === 'FINISHED' && queries.length === 0) continue
        fragments.push({
          type: 'TOOL_SEARCH',
          queries,
          results: status === 'FINISHED' ? searchResults(result?.meta) : [],
          status,
          ...(stage === null ? {} : { stage_id: stage }),
        })
      } else if (name === 'web_fetch') {
        const url = nonEmpty(args.url)
        if (!url) continue
        const status = result === undefined ? 'WIP' : result.isError ? 'FAILED' : 'FINISHED'
        fragments.push({
          type: 'TOOL_OPEN',
          status,
          url,
          ...(stage === null ? {} : { stage_id: stage }),
        })
      }
    }
  }
  return fragments
}

function safeConversationId(raw) {
  const id = String(raw || '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+$/, '')
  return id.length > 0 ? id.slice(0, 200) : `session-${Date.now()}`
}

/**
 * Convert one DSH session header/events into a DeepSeek chat export v3 archive.
 * `readAttachment(attachment)` may return the bytes of an image attachment,
 * or null when unavailable; missing images become synthetic file cards.
 */
export async function convertSessionToDeepSeek({ sessionId, header, events, options = {}, readAttachment }) {
  const rawId = options.sessionId || sessionId || header?.id
  if (typeof rawId !== 'string' || rawId.length === 0) throw httpError(400, '缺少 sessionId')
  const conversationId = safeConversationId(rawId)
  const rawTitle = nonEmpty(options.title)
    ?? nonEmpty(header?.title)
    ?? sanitizeFileStem(header?.id || conversationId, 'session')
  const title = String(rawTitle).trim()
  const headerCreated = Number.isFinite(header?.createdAt) && header.createdAt >= 0 ? header.createdAt : 0
  const turns = collectTurns(events)
  const toolResults = collectToolResults(events)
  const messages = []
  const entries = []
  const attachmentCache = new Map()
  const lastEventTime = events.reduce((max, event) => {
    const time = Number(event?.time)
    return Number.isFinite(time) && time > max ? time : max
  }, headerCreated)

  async function attachmentFile(block) {
    const attachment = isRecord(block?.attachment) ? block.attachment : null
    if (!attachment) return null
    const attachmentId = String(attachment.attachmentId || '')
    if (!attachmentId) return null
    const isImage = block.type === 'image' || String(attachment.mediaType || '').toLowerCase().startsWith('image/')
    const cacheKey = `${isImage ? 'image' : 'file'}:${attachmentId}:${String(attachment.name || '')}`
    if (attachmentCache.has(cacheKey)) return attachmentCache.get(cacheKey)
    const displayName = displayAttachmentName(attachment, isImage)
    const fileId = uuidFromSeed(cacheKey)
    const record = {
      id: fileId,
      file_name: displayName,
      file_size: Number.isFinite(attachment.bytes) ? attachment.bytes : 0,
      is_image: isImage,
      export_path: null,
    }
    let bytes = null
    if (isImage && typeof readAttachment === 'function') {
      try {
        const value = await readAttachment(attachment)
        if (value && (Buffer.isBuffer(value) || value instanceof Uint8Array)) bytes = Buffer.from(value)
      } catch {}
    }
    if (isImage && bytes && SUPPORTED_IMAGE_EXTENSIONS.has(extensionOf(displayName))) {
      const exportPath = `chat_sessions/${conversationId}_files/${fileId}_${displayName}`
      record.file_size = bytes.length
      record.export_path = exportPath
      entries.push({ name: exportPath, data: bytes })
    }
    attachmentCache.set(cacheKey, record)
    return record
  }

  let insertedAt = headerCreated
  let firstInsertedAt
  let messageId = 0
  for (const turn of turns) {
    const files = []
    const texts = []
    for (const block of turn.userBlocks) {
      if (!isRecord(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') {
        if (block.text.length > 0) texts.push(block.text)
      } else if (block.type === 'image' || block.type === 'file') {
        const file = await attachmentFile(block)
        if (file) files.push(file)
      }
    }
    if (texts.length === 0 && files.length === 0) continue
    const userTime = Number.isFinite(turn.userTime) ? turn.userTime : Number.isFinite(turn.time) ? turn.time : insertedAt
    insertedAt = userTime
    if (firstInsertedAt === undefined) firstInsertedAt = userTime
    const userFragments = [{ type: 'REQUEST', content: texts.join('\n') }]
    if (files.length > 0) userFragments.push({ type: 'FILE', files })
    const userMessageId = ++messageId
    messages.push({
      id: userMessageId,
      parent_id: messageId === 1 ? null : userMessageId - 1,
      role: 'USER',
      status: 'FINISHED',
      inserted_at: isoTime(userTime, headerCreated),
      fragments: userFragments,
    })
    const assistantFragments = fragmentsFromAssistantEvents(turn.assistantEvents, toolResults)
    const assistantTime = Number.isFinite(turn.lastTime) ? turn.lastTime : userTime
    const assistantStatus = assistantFragments.length > 0
      ? 'FINISHED'
      : turn.endReason === 'completed' ? 'EMPTY' : 'INCOMPLETE'
    const assistantMessageId = ++messageId
    messages.push({
      id: assistantMessageId,
      parent_id: userMessageId,
      role: 'ASSISTANT',
      status: assistantStatus,
      inserted_at: isoTime(assistantTime, userTime),
      fragments: assistantFragments,
    })
  }
  if (messages.length === 0) throw httpError(422, '这个会话还没有可导出的对话内容')
  const conversation = {
    id: conversationId,
    title,
    current_message_id: messages[messages.length - 1].id,
    inserted_at: isoTime(firstInsertedAt, headerCreated),
    messages,
  }
  const updatedAt = isoTime(lastEventTime, headerCreated)
  const manifest = { export_format_version: DEEPSEEK_EXPORT_VERSION }
  const index = [{ id: conversationId, inserted_at: conversation.inserted_at, updated_at: updatedAt }]
  const zipEntries = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8') },
    { name: 'chat_session_index.json', data: Buffer.from(JSON.stringify(index), 'utf8') },
    { name: `chat_sessions/${conversationId}.json`, data: Buffer.from(JSON.stringify(conversation), 'utf8') },
    ...entries,
  ]
  return { manifest, index, conversation, entries: zipEntries, conversationId }
}

async function readSessionLog(ctx, snapshots, root, sessionId) {
  const snap = snapshots.get(sessionId)
  if (!snap) throw httpError(404, '找不到该会话，可能已被删除')
  const path = snap.location?.path ?? (snap.header?.cwd ? sessionLogPath(root, snap.header.cwd, snap.header.id) : undefined)
  if (!path) throw httpError(409, '无法确定该会话的日志路径')
  let bytes
  try {
    bytes = await fs.readFile(path)
  } catch (error) {
    if (error?.code === 'ENOENT') throw httpError(409, `会话 ${sessionId} 的日志文件不存在，可能仍在写入或已被删除`)
    throw error
  }
  if (bytes.length > MAX_SESSION_BYTES) throw httpError(413, '会话日志过大，无法导出')
  let parsed
  try {
    parsed = parseSessionLog(bytes)
  } catch (error) {
    throw httpError(409, `会话 ${sessionId} 的日志无法读取: ${error.message}`)
  }
  if (parsed.header.id !== sessionId) throw httpError(409, `会话 ${sessionId} 的日志头与 ID 不一致`)
  return parsed
}

/** Export one session as a DeepSeek chat export v3 ZIP accepted by DSH's built-in importer. */
export async function exportDeepSeekSession(ctx, sessionId, options = {}) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw httpError(400, '缺少 sessionId')
  const persistence = ctx.sessionPersistence
  if (!persistence) throw httpError(500, '会话持久化服务不可用')
  try {
    await persistence.flush?.()
  } catch (error) {
    console.warn('[dsh-session-manager] flush before export failed', error)
  }
  const snapshotList = await persistence.list()
  const snapshots = new Map(snapshotList.map(snap => [snap.header.id, snap]))
  if (!snapshots.has(sessionId)) throw httpError(404, '找不到该会话，可能已被删除')
  const sessionsRoot = sessionRootOf(ctx, snapshotList)
  const attachmentsRoot = attachmentsRootOf(ctx, sessionsRoot)
  const { header, events } = await readSessionLog(ctx, snapshots, sessionsRoot, sessionId)
  const converted = await convertSessionToDeepSeek({
    sessionId,
    header,
    events,
    options,
    readAttachment: async attachment => {
      const match = SHA_RE.exec(String(attachment?.attachmentId || ''))
      if (!match) return null
      const sha = match[1]
      try {
        return await fs.readFile(join(attachmentsRoot, 'objects', sha.slice(0, 2), sha))
      } catch {
        return null
      }
    },
  })
  const now = new Date()
  const buffer = createZip(converted.entries, now)
  const title = converted.conversation.title || 'session'
  const filename = `deepseek_data-${sanitizeFileStem(title)}-${timestampForFile(now)}.zip`
  return { buffer, filename, conversation: converted.conversation, manifest: converted.manifest, index: converted.index }
}
