import { promises as fs } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { encodeSegment, projectKey } from './paths.js'

function isSubagentHeader(header) {
  return header?.origin === 'subagent' || (Number.isFinite(header?.delegationDepth) && header.delegationDepth > 0)
}

async function pathExists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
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

function sessionsRootOf(ctx, snapshots) {
  const configured = ctx.sessionPersistence?.config?.root
  if (typeof configured === 'string' && configured.length > 0) return configured
  for (const snap of snapshots) {
    const p = snap?.location?.path
    if (typeof p === 'string' && p.length > 0) return dirname(dirname(p))
  }
  throw new Error('无法确定会话存储目录')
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
