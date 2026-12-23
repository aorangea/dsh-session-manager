import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createZip, readZip, validateEntryName } from './zip.js'
import {
  encodeSegment,
  normalizeCwd,
  projectKey,
  safeAttachmentName,
  sanitizeFileStem,
  sessionLogPath,
  timestampForFile,
} from './paths.js'

export const BUNDLE_FORMAT = 'dsh-session-bundle'
export const BUNDLE_VERSION = 1
const MAX_SESSIONS = 5000
const MAX_IMPORT_BYTES = 512 * 1024 * 1024
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SHA_RE = /^(?:sha256:)?([a-f0-9]{64})$/

function httpError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

function isAbortLike(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
}

function asBuffer(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

async function pathExists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

async function readFileIfExists(file) {
  try {
    return await fs.readFile(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function writeFileAtomic(file, data) {
  await fs.mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    await fs.writeFile(tmp, data, { flag: 'wx' })
    await fs.rename(tmp, file)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

async function removeQuietly(target) {
  await fs.rm(target, { recursive: true, force: true }).catch(() => {})
}


/** Drop cached header/path facts for sessions whose files we are about to add or remove. */
function evictWorkspaceSessionCache(ctx, ids) {
  const registry = ctx.workspaceRegistry
  if (!registry || !ids || ids.length === 0) return
  for (const field of ['headers', 'sessionPaths', 'missingSessionPaths', 'invalidSessionPaths']) {
    const cache = registry[field]
    if (!cache || typeof cache.delete !== 'function') continue
    for (const id of ids) {
      try { cache.delete(id) } catch {}
    }
  }
}

export function parseManifest(bytes) {
  let manifest
  try {
    manifest = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    throw httpError(400, '导入包清单损坏：manifest.json 不是有效的 JSON')
  }
  if (!manifest || manifest.format !== BUNDLE_FORMAT) throw httpError(400, '这不是 DSH 会话导出包')
  if (manifest.formatVersion !== BUNDLE_VERSION) {
    throw httpError(400, `不支持的导出包版本: ${String(manifest.formatVersion)}（当前支持 ${BUNDLE_VERSION}）`)
  }
  if (!Array.isArray(manifest.sessions) || manifest.sessions.length === 0) throw httpError(400, '导入包中没有会话')
  if (manifest.sessions.length > MAX_SESSIONS) throw httpError(400, '导入包中的会话数量过多')
  if (!Array.isArray(manifest.attachments)) manifest.attachments = []
  const seen = new Set()
  for (const s of manifest.sessions) {
    if (!s || typeof s.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(s.id)) {
      throw httpError(400, '导入包中存在非法会话 ID')
    }
    if (seen.has(s.id)) throw httpError(400, `导入包中会话重复: ${s.id}`)
    seen.add(s.id)
    if (typeof s.entry !== 'string') throw httpError(400, `导入包缺少会话文件: ${s.id}`)
    validateEntryName(s.entry)
    if (s.parentSession !== undefined && s.parentSession !== null && typeof s.parentSession !== 'string') {
      throw httpError(400, `导入包会话的 parentSession 非法: ${s.id}`)
    }
  }
  return manifest
}

function sessionsRootOf(ctx, snapshots) {
  const configured = ctx.sessionPersistence?.config?.root
  if (typeof configured === 'string' && configured.length > 0) return configured
  for (const snap of snapshots) {
    const p = snap?.location?.path
    if (typeof p === 'string' && p.length > 0) return dirname(dirname(p))
  }
  throw httpError(500, '无法确定会话存储目录')
}

function attachmentsRootOf(ctx, sessionsRoot) {
  const configured = ctx.attachments?.root
  if (typeof configured === 'string' && configured.length > 0) return configured
  return join(dirname(sessionsRoot), 'attachments', 'v1')
}

function decompressLog(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4 || !bytes.subarray(0, 4).equals(ZSTD_MAGIC)) {
    throw new Error('会话日志不是 Zstandard 格式')
  }
  const text = zstdDecompressSync(bytes).toString('utf8')
  if (!text.endsWith('\n')) throw new Error('会话日志缺少完整行结尾')
  return text
}

export function parseLogHeader(text) {
  const nl = text.indexOf('\n')
  if (nl <= 0) throw new Error('会话日志为空')
  const header = JSON.parse(text.slice(0, nl))
  if (!header || header.type !== 'session' || typeof header.id !== 'string') {
    throw new Error('会话日志第一行不是有效的会话头')
  }
  return { header, headerLine: text.slice(0, nl), rest: text.slice(nl + 1) }
}

/** Re-encode a log so its first independently decodable zstd frame is exactly one header line. */
export function encodeLog(headerLine, rest) {
  const frames = [zstdCompressSync(Buffer.from(`${headerLine}\n`, 'utf8'))]
  if (rest.length > 0) frames.push(zstdCompressSync(Buffer.from(rest, 'utf8')))
  return Buffer.concat(frames)
}

function collectAttachmentRefs(value, out) {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectAttachmentRefs(item, out)
    return
  }
  const att = value.attachment
  if (att && typeof att === 'object' && typeof att.attachmentId === 'string') {
    const match = SHA_RE.exec(att.attachmentId)
    if (match) {
      const prev = out.get(att.attachmentId) ?? {}
      out.set(att.attachmentId, {
        ...prev,
        attachmentId: att.attachmentId,
        sha256: match[1],
        kind: prev.kind === 'file' || value.type === 'file' ? 'file' : 'image',
        mediaType: att.mediaType ?? prev.mediaType,
        name: att.name ?? prev.name,
        bytes: typeof att.bytes === 'number' ? att.bytes : prev.bytes,
      })
    }
  }
  for (const key of Object.keys(value)) {
    const child = value[key]
    if (child && typeof child === 'object') collectAttachmentRefs(child, out)
  }
}

function scanAttachments(text, out) {
  for (const line of text.split('\n')) {
    if (!line || !line.includes('"attachment"')) continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    collectAttachmentRefs(parsed, out)
  }
}

function attachmentSourceCandidates(root, ref) {
  const sha = ref.sha256
  const shard = sha.slice(0, 2)
  const safeName = safeAttachmentName(ref.name)
  return {
    object: join(root, 'objects', shard, sha),
    file: join(root, 'files', shard, sha, safeName),
    fileObject: join(root, 'file-objects', shard, sha),
  }
}

async function readSessionBytes(ctx, snapshots, root, sessionId, refsOut) {
  const snap = snapshots.get(sessionId)
  if (!snap) throw httpError(404, `找不到会话 ${sessionId}`)
  const path = snap.location?.path ?? sessionLogPath(root, snap.header.cwd, snap.header.id)
  let bytes
  try {
    bytes = await fs.readFile(path)
  } catch (error) {
    if (error?.code === 'ENOENT') throw httpError(409, `会话 ${sessionId} 的日志文件不存在，可能仍在写入或已被删除`)
    throw error
  }
  let text
  let parsed
  try {
    text = decompressLog(bytes)
    parsed = parseLogHeader(text)
  } catch (error) {
    throw httpError(409, `会话 ${sessionId} 的日志无法读取: ${error.message}`)
  }
  if (parsed.header.id !== sessionId) throw httpError(409, `会话 ${sessionId} 的日志头与 ID 不一致`)
  if (refsOut) scanAttachments(text, refsOut)
  return { bytes, path, snap, parsed }
}

function collectClosure(snapshots, rootId) {
  const children = new Map()
  for (const [id, snap] of snapshots) {
    const parent = snap.header?.parentSession
    // Only subagent children follow their creator. Side conversations and
    // rewind children are independently listed sessions: deleting/exporting
    // the session they were created from must not silently drag them along.
    if (!parent || !isSubagentHeader(snap.header)) continue
    const list = children.get(parent) ?? []
    list.push(id)
    children.set(parent, list)
  }
  const result = []
  const seen = new Set()
  const stack = [rootId]
  while (stack.length > 0) {
    const id = stack.pop()
    if (seen.has(id)) continue
    seen.add(id)
    const snap = snapshots.get(id)
    if (!snap) continue
    result.push(snap)
    for (const child of children.get(id) ?? []) stack.push(child)
  }
  return result
}

function isSubagentHeader(header) {
  return header?.origin === 'subagent' || (Number.isFinite(header?.delegationDepth) && header.delegationDepth > 0)
}

/**
 * Build a self-contained `.dsh-session.zip` for one session (including its
 * subagent descendants and referenced attachments).
 */
export async function exportSession(ctx, sessionId, options = {}) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw httpError(400, '缺少 sessionId')
  const persistence = ctx.sessionPersistence
  if (!persistence) throw httpError(500, '会话持久化服务不可用')
  try {
    await persistence.flush?.()
  } catch (error) {
    console.warn('[dsh-session-manager] flush before export failed', error)
  }
  const snapshotList = await persistence.list()
  const snapshots = new Map(snapshotList.map(s => [s.header.id, s]))
  if (!snapshots.has(sessionId)) throw httpError(404, '找不到该会话，可能已被删除')
  const root = sessionsRootOf(ctx, snapshotList)
  const attachmentsRoot = attachmentsRootOf(ctx, root)

  const closure = collectClosure(snapshots, sessionId)
    .filter(s => s.header.cwd !== undefined || s.location?.path)
    .sort((a, b) => (a.header.createdAt ?? 0) - (b.header.createdAt ?? 0) || String(a.header.id).localeCompare(String(b.header.id)))
  if (closure.length === 0) throw httpError(404, '找不到该会话')

  const requestedTitle = typeof options.title === 'string' && options.title.trim() ? options.title.trim() : undefined
  const refs = new Map()
  const entries = []
  const manifestSessions = []
  for (const snap of closure) {
    const id = snap.header.id
    const { bytes, parsed } = await readSessionBytes(ctx, snapshots, root, id, refs)
    const entry = `sessions/${encodeSegment(id)}/session.v4.jsonl.zstd`
    entries.push({ name: entry, data: bytes })
    manifestSessions.push({
      id,
      entry,
      parentSession: parsed.header.parentSession ?? null,
      origin: parsed.header.origin ?? (parsed.header.delegationDepth > 0 ? 'subagent' : undefined),
      title: typeof parsed.header.title === 'string' ? parsed.header.title : (id === sessionId ? requestedTitle : undefined),
      createdAt: parsed.header.createdAt,
      isSubagent: parsed.header.origin === 'subagent' || (parsed.header.delegationDepth ?? 0) > 0,
      root: id === sessionId,
    })
  }

  const manifestAttachments = []
  for (const ref of refs.values()) {
    const candidates = attachmentSourceCandidates(attachmentsRoot, ref)
    if (ref.kind === 'file') {
      let fileBytes = await readFileIfExists(candidates.file)
      let objectBytes = await readFileIfExists(candidates.fileObject)
      if (!fileBytes && objectBytes) fileBytes = objectBytes
      if (!fileBytes) {
        console.warn(`[dsh-session-manager] attachment ${ref.attachmentId} missing on export`)
        continue
      }
      const record = { attachmentId: ref.attachmentId, sha256: ref.sha256, kind: 'file', name: safeAttachmentName(ref.name), bytes: fileBytes.length }
      if (objectBytes) {
        const objectEntry = `attachments/file-objects/${ref.sha256.slice(0, 2)}/${ref.sha256}`
        entries.push({ name: objectEntry, data: objectBytes })
        record.objectEntry = objectEntry
      }
      const fileEntry = `attachments/files/${ref.sha256.slice(0, 2)}/${ref.sha256}/${encodeSegment(record.name)}`
      entries.push({ name: fileEntry, data: fileBytes })
      record.fileEntry = fileEntry
      record.entry = objectBytes ? record.objectEntry : fileEntry
      manifestAttachments.push(record)
    } else {
      const bytes = await readFileIfExists(candidates.object)
      if (!bytes) {
        console.warn(`[dsh-session-manager] attachment ${ref.attachmentId} missing on export`)
        continue
      }
      const entry = `attachments/objects/${ref.sha256.slice(0, 2)}/${ref.sha256}`
      entries.push({ name: entry, data: bytes })
      manifestAttachments.push({
        attachmentId: ref.attachmentId,
        sha256: ref.sha256,
        kind: 'image',
        mediaType: ref.mediaType,
        name: ref.name,
        bytes: bytes.length,
        entry,
      })
    }
  }

  const targetSnap = snapshots.get(sessionId)
  const targetHeader = targetSnap.header
  const title = requestedTitle
    ?? (typeof targetHeader.title === 'string' && targetHeader.title.trim() ? targetHeader.title.trim() : undefined)
    ?? manifestSessions.find(s => s.id === sessionId)?.title
    ?? 'session'
  const manifest = {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    app: 'dsh',
    title,
    workspace: {
      title: typeof options.workspaceTitle === 'string' ? options.workspaceTitle : undefined,
      path: targetHeader.cwd,
    },
    sessions: manifestSessions,
    attachments: manifestAttachments,
  }
  entries.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') })
  const now = new Date()
  const buffer = createZip(entries, now)
  const filename = `${sanitizeFileStem(title)}-${timestampForFile(now)}.dsh-session.zip`
  return { buffer, filename, manifest }
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function restoreAttachment(attachmentsRoot, record, zipEntries, created) {
  const sha = record.sha256
  if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/.test(sha)) throw httpError(400, '导入包中的附件校验值非法')
  const shard = sha.slice(0, 2)
  if (record.kind === 'file') {
    const fileEntry = typeof record.fileEntry === 'string' ? record.fileEntry : null
    const objectEntry = typeof record.objectEntry === 'string' ? record.objectEntry : null
    if (!fileEntry && !objectEntry) throw httpError(400, `导入包缺少附件内容: ${sha}`)
    let bytes = null
    if (fileEntry) {
      validateEntryName(fileEntry)
      bytes = zipEntries.get(fileEntry)
    }
    if (!bytes && objectEntry) {
      validateEntryName(objectEntry)
      bytes = zipEntries.get(objectEntry)
    }
    if (!bytes) throw httpError(400, `导入包缺少附件文件: ${sha}`)
    if (sha256Hex(bytes) !== sha) throw httpError(400, `导入包中的附件校验失败: ${sha}`)
    const name = safeAttachmentName(record.name)
    const filePath = join(attachmentsRoot, 'files', shard, sha, name)
    const objectPath = join(attachmentsRoot, 'file-objects', shard, sha)
    for (const target of [objectPath, filePath]) {
      if (!(await pathExists(target))) {
        await writeFileAtomic(target, bytes)
        created.push(target)
      }
    }
    return
  }
  if (typeof record.entry !== 'string') throw httpError(400, `导入包缺少附件内容: ${sha}`)
  validateEntryName(record.entry)
  const bytes = zipEntries.get(record.entry)
  if (!bytes) throw httpError(400, `导入包缺少附件文件: ${sha}`)
  if (sha256Hex(bytes) !== sha) throw httpError(400, `导入包中的附件校验失败: ${sha}`)
  const target = join(attachmentsRoot, 'objects', shard, sha)
  if (!(await pathExists(target))) {
    await writeFileAtomic(target, bytes)
    created.push(target)
  }
}

/**
 * Import a bundle produced by exportSession into one existing workspace.
 * Every session id must be new locally; imported headers are re-homed to the
 * selected workspace path and attachments are restored into this machine's store.
 */
export async function importBundle(ctx, workspaceId, input) {
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) throw httpError(400, '缺少目标工作区')
  const buffer = asBuffer(input)
  if (buffer.length === 0) throw httpError(400, '导入包为空')
  if (buffer.length > MAX_IMPORT_BYTES) throw httpError(413, '导入包过大（上限 512MB）')
  const registry = ctx.workspaceRegistry
  const persistence = ctx.sessionPersistence
  if (!registry || !persistence) throw httpError(500, '工作区或会话持久化服务不可用')
  const entity = typeof registry.get === 'function' ? registry.get(workspaceId) : undefined
  if (!entity) throw httpError(404, '目标工作区不存在')
  let workspacePath = entity.path
  if (typeof workspacePath !== 'string' || workspacePath.length === 0) throw httpError(400, '目标工作区路径不可用')
  // attachSession compares the stored header cwd with the canonical workspace
  // record lexically, so use the realpath for both the project directory key
  // and the rewritten header cwd rather than a short/display path.
  try {
    workspacePath = await fs.realpath(workspacePath)
  } catch {
    // The workspace directory is normally present; attachSession will report
    // the missing directory with a concrete error if it is not.
  }

  let zipEntries
  try {
    zipEntries = readZip(buffer)
  } catch (error) {
    throw httpError(400, `无法解析导入包: ${error.message}`)
  }
  const manifestBytes = zipEntries.get('manifest.json')
  if (!manifestBytes) throw httpError(400, '导入包缺少 manifest.json')
  const manifest = parseManifest(manifestBytes)

  let snapshotList
  try {
    await persistence.flush?.()
  } catch {}
  snapshotList = await persistence.list()
  const existing = new Map(snapshotList.map(s => [s.header.id, s]))
  const conflicts = manifest.sessions.filter(s => existing.has(s.id)).map(s => s.id)
  if (conflicts.length > 0) {
    throw httpError(409, `本机已存在相同 ID 的会话，已取消导入以免覆盖: ${conflicts.slice(0, 5).join(', ')}${conflicts.length > 5 ? ' …' : ''}。请先删除原会话后重试。`)
  }
  const sessionsRoot = sessionsRootOf(ctx, snapshotList)
  const attachmentsRoot = attachmentsRootOf(ctx, sessionsRoot)
  const targetProjectDir = join(sessionsRoot, projectKey(workspacePath))
  const createdLogDirs = []
  const createdAttachments = []
  const attachedIds = []
  const imported = []
  const prepared = []

  try {
    // 1) Decode and validate every session before touching disk.
    for (const record of manifest.sessions) {
      validateEntryName(record.entry)
      const bytes = zipEntries.get(record.entry)
      if (!bytes) throw httpError(400, `导入包缺少会话日志: ${record.id}`)
      let parsed
      try {
        const text = decompressLog(bytes)
        parsed = parseLogHeader(text)
      } catch (error) {
        throw httpError(400, `导入包中的会话日志损坏 (${record.id}): ${error.message}`)
      }
      if (parsed.header.id !== record.id) throw httpError(400, `导入包中会话日志头 ID 不匹配: ${record.id}`)
      const header = { ...parsed.header, cwd: workspacePath }
      const headerLine = JSON.stringify(header)
      const encoded = encodeLog(headerLine, parsed.rest)
      const dir = join(targetProjectDir, encodeSegment(record.id))
      prepared.push({ record, dir, encoded, isSubagent: isSubagentHeader(parsed.header) })
    }
    // 2) Restore attachments (content-addressed; existing identical objects are reused).
    for (const att of manifest.attachments) {
      await restoreAttachment(attachmentsRoot, att, zipEntries, createdAttachments)
    }
    // 3) Materialize session logs.
    await fs.mkdir(targetProjectDir, { recursive: true })
    for (const item of prepared) {
      if (await pathExists(item.dir)) throw httpError(409, `会话目录已存在，已取消导入: ${item.record.id}`)
      await fs.mkdir(item.dir, { recursive: true })
      createdLogDirs.push(item.dir)
      await writeFileAtomic(join(item.dir, 'session.v4.jsonl.zstd'), item.encoded)
    }
    // 4) Attach top-level sessions to the chosen workspace so they appear in its list.
    for (const item of prepared) {
      const isSub = item.isSubagent
      let attached = false
      let attachError
      if (!isSub) {
        try {
          evictWorkspaceSessionCache(ctx, [item.record.id])
          await entity.attachSession(item.record.id)
          attached = true
          attachedIds.push(item.record.id)
        } catch (error) {
          attachError = String(error?.message || error)
        }
      }
      if (attachError) {
        throw httpError(500, `会话已解码但无法挂载到目标工作区: ${attachError}`)
      }
      imported.push({
        id: item.record.id,
        title: item.record.title,
        isSubagent: Boolean(isSub),
        attached,
        ...(attachError ? { attachError } : {}),
      })
    }
  } catch (error) {
    for (const dir of createdLogDirs.reverse()) await removeQuietly(dir)
    for (const file of createdAttachments.reverse()) await removeQuietly(file)
    for (const id of attachedIds.reverse()) {
      try { await entity.detachSession(id) } catch {}
    }
    evictWorkspaceSessionCache(ctx, prepared.map(item => item.record.id))
    throw error
  }
  return {
    ok: true,
    workspaceId,
    workspacePath,
    imported,
    topLevel: imported.filter(i => !i.isSubagent).map(i => i.id),
    attachments: manifest.attachments.length,
  }
}

async function disposeLiveSession(ctx, sessionId) {
  const EFFECT = Symbol.for('cordis.effect')
  const label = `agentLoop.lifecycle(${sessionId})`
  const found = []
  try {
    const registry = ctx.registry
    const entries = registry && typeof registry.values === 'function' ? [...registry.values()] : []
    for (const entry of entries) {
      const fibers = entry?.runtime?.fibers
      if (!fibers) continue
      const iterable = typeof fibers.values === 'function' ? [...fibers.values()] : Array.isArray(fibers) ? fibers : [...fibers]
      for (const fiber of iterable) {
        const disposables = fiber?._disposables
        if (!disposables) continue
        const list = typeof disposables.values === 'function' && !Array.isArray(disposables) ? [...disposables.values()] : [...disposables]
        for (const dispose of list) {
          if (typeof dispose === 'function' && dispose[EFFECT]?.label === label) found.push(dispose)
        }
      }
    }
  } catch (error) {
    console.warn('[dsh-session-manager] scanning Cordis fibers failed', error)
  }
  let disposed = false
  for (const dispose of found) {
    try {
      const result = dispose()
      if (result && typeof result.then === 'function') await result
      disposed = true
    } catch (error) {
      console.warn('[dsh-session-manager] agent lifecycle disposer failed', error)
    }
  }
  if (disposed) return true
  // Fallback for hosts where the lifecycle wrapper moved: ask the agent to stop first.
  try {
    const agent = typeof ctx.agents?.get === 'function' ? ctx.agents.get(sessionId) : undefined
    if (agent) {
      await agent.cancel?.({ kind: 'disposed' }, { keepInbox: false })
      await agent.whenIdle?.()
      await agent.scope?.dispose?.()
      return true
    }
  } catch (error) {
    console.warn('[dsh-session-manager] fallback agent disposal failed', error)
  }
  return false
}

function collectAllSessions(snapshots, rootIds) {
  const children = new Map()
  for (const [id, snap] of snapshots) {
    const parent = snap.header?.parentSession
    if (!parent || !isSubagentHeader(snap.header)) continue
    const list = children.get(parent) ?? []
    list.push(id)
    children.set(parent, list)
  }
  const all = new Set()
  const stack = [...rootIds]
  while (stack.length > 0) {
    const id = stack.pop()
    if (!id || all.has(id)) continue
    all.add(id)
    for (const child of children.get(id) ?? []) stack.push(child)
  }
  return all
}

async function findSessionDirectories(sessionsRoot, id) {
  const found = []
  if (!sessionsRoot) return found
  try {
    const entries = await fs.readdir(sessionsRoot, { withFileTypes: true })
    const names = [...new Set([encodeSegment(id), id])]
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      for (const name of names) {
        const candidate = join(sessionsRoot, entry.name, name)
        if (await pathExists(candidate)) {
          found.push(candidate)
          break
        }
      }
    }
  } catch {}
  return found
}

/**
 * Delete sessions (and their subagent descendants): dispose live agents,
 * detach them from every workspace, remove their on-disk directories, and
 * notify connected clients.
 */
export async function deleteSessions(ctx, requestedIds) {
  const roots = [...new Set((requestedIds ?? []).filter(id => typeof id === 'string' && id.length > 0))]
  if (roots.length === 0) return { ok: true, deleted: [] }
  const persistence = ctx.sessionPersistence
  try {
    await persistence?.flush?.()
  } catch {}
  let snapshotList = []
  try {
    snapshotList = await persistence.list()
  } catch (error) {
    console.warn('[dsh-session-manager] list sessions before delete failed', error)
  }
  const snapshots = new Map(snapshotList.map(s => [s.header.id, s]))
  const allIds = [...collectAllSessions(snapshots, roots)]
  // Children first so a parent is detached only after its descendants are gone.
  const depth = id => {
    let d = 0
    let cur = snapshots.get(id)
    const guard = new Set()
    while (cur?.header?.parentSession && !guard.has(cur.header.parentSession)) {
      guard.add(cur.header.parentSession)
      d++
      cur = snapshots.get(cur.header.parentSession)
    }
    return d
  }
  allIds.sort((a, b) => depth(b) - depth(a))
  const deleted = []
  const failed = []
  const emptiedParents = new Set()
  let sessionsRoot
  try { sessionsRoot = sessionsRootOf(ctx, snapshotList) } catch {}
  for (const id of allIds) {
    try {
      const snap = snapshots.get(id)
      const wasRunning = await disposeLiveSession(ctx, id)
      // Detach from every workspace entity.
      try {
        const workspaces = typeof ctx.workspaceRegistry?.list === 'function' ? ctx.workspaceRegistry.list() : []
        for (const ws of workspaces) {
          if (ws?.sessionIds?.includes(id)) {
            try { await ws.detachSession(id) } catch {}
          }
        }
      } catch {}
      // Delete the session directory (contains the log and any backend artifacts).
      const dir = snap?.location?.path
        ? dirname(snap.location.path)
        : (snap?.header?.cwd && sessionsRoot ? join(sessionsRoot, projectKey(snap.header.cwd), encodeSegment(id)) : undefined)
      const dirs = dir ? [dir] : []
      if (!snap) dirs.push(...await findSessionDirectories(sessionsRoot, id))
      for (const targetDir of dirs) {
        await fs.rm(targetDir, { recursive: true, force: true })
        if (sessionsRoot) {
          const parent = dirname(resolve(targetDir))
          const root = resolve(sessionsRoot)
          if (parent.startsWith(root + sep) && parent !== root) emptiedParents.add(parent)
        }
      }
      evictWorkspaceSessionCache(ctx, [id])
      // Notify clients (live sessions may already have emitted via session/disposed).
      try { ctx.emit('api-session/removed', id) } catch {}
      deleted.push(id)
      void wasRunning
    } catch (error) {
      console.warn(`[dsh-session-manager] delete session ${id} failed`, error)
      failed.push({ id, error: String(error?.message || error) })
    }
  }
  // Drop project-key directories that became empty; rmdir refuses non-empty dirs.
  for (const parent of emptiedParents) {
    try { await fs.rmdir(parent) } catch {}
  }
  return { ok: failed.length === 0, deleted, failed }
}

/** Wrap workspaceRegistry.delete so every deletion path also purges the workspace's sessions. */
export function installWorkspaceCascadeGuard(ctx) {
  const registry = ctx.workspaceRegistry
  if (!registry || typeof registry.delete !== 'function') return () => {}
  const hadOwn = Object.prototype.hasOwnProperty.call(registry, 'delete')
  const original = registry.delete
  const guardKey = '__dshSessionManagerOriginalDelete'
  if (registry[guardKey]) return () => {}
  registry[guardKey] = { original, hadOwn }
  const wrapped = async function wrappedWorkspaceDelete(workspaceId) {
    let sessionIds = []
    try {
      const entity = typeof this.get === 'function' ? this.get(workspaceId) : undefined
      sessionIds = [...(entity?.sessionIds ?? [])]
    } catch {}
    const removed = await original.call(this, workspaceId)
    if (removed !== false) {
      try {
        const result = await deleteSessions(ctx, sessionIds)
        if (!result.ok) console.warn('[dsh-session-manager] workspace cascade delete had failures', result.failed)
      } catch (error) {
        console.warn('[dsh-session-manager] workspace cascade cleanup failed', error)
      }
    }
    return removed
  }
  registry.delete = wrapped
  return () => {
    // Only restore if our wrapper is still the active method.
    if (registry.delete === wrapped) {
      if (hadOwn) registry.delete = original
      else delete registry.delete
      delete registry[guardKey]
    }
  }
}
