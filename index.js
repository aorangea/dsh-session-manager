/**
 * Host half of dsh-session-manager.
 *
 * Owns session export/import bundles, deletion (including live agents and
 * subagents), and workspace-delete cascade cleanup. The browser half adds the
 * context-menu entries, the running-sessions filter, and attention blinking.
 */
import {
  deleteSessions,
  exportSession,
  importBundle,
  installWorkspaceCascadeGuard,
} from './lib/bundle.js'

export const inject = ['connection', 'sessionPersistence', 'workspaceRegistry', 'attachments', 'agents']

const BASE = '/api/session-manager'
const MAX_EXPORT_BODY = 64 * 1024
const MAX_DELETE_BODY = 256 * 1024
const MAX_IMPORT_BYTES = 512 * 1024 * 1024

function json(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

function failure(error) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : 500
  const message = status === 500
    ? `会话管理服务内部错误: ${String(error?.message || error)}`
    : String(error?.message || '请求失败')
  if (status === 500) console.warn('[dsh-session-manager]', error)
  return json(status, { ok: false, error: message })
}

async function readJson(request, maxBytes, tooLargeMessage) {
  const declared = Number(request.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    const error = new Error(tooLargeMessage)
    error.status = 413
    throw error
  }
  const text = await request.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    const error = new Error(tooLargeMessage)
    error.status = 413
    throw error
  }
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch {
    const error = new Error('请求体不是有效的 JSON 对象')
    error.status = 400
    throw error
  }
}

function contentDisposition(filename) {
  const fallback = String(filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

async function handleExport(ctx, request) {
  const body = await readJson(request, MAX_EXPORT_BODY, '导出请求过大')
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  if (!sessionId) {
    const error = new Error('缺少 sessionId')
    error.status = 400
    throw error
  }
  const { buffer, filename } = await exportSession(ctx, sessionId, {
    title: body.title,
    workspaceTitle: body.workspaceTitle,
  })
  return new Response(buffer, {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Length': String(buffer.length),
      'Content-Disposition': contentDisposition(filename),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

async function handleImport(ctx, request) {
  const url = new URL(request.url, 'http://localhost')
  const workspaceId = (url.searchParams.get('workspaceId') || request.headers.get('x-dsh-workspace-id') || '').trim()
  if (!workspaceId) {
    const error = new Error('缺少目标工作区 workspaceId')
    error.status = 400
    throw error
  }
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_IMPORT_BYTES) {
    const error = new Error('导入包过大（上限 512MB）')
    error.status = 413
    throw error
  }
  const buffer = Buffer.from(await request.arrayBuffer())
  if (buffer.length > MAX_IMPORT_BYTES) {
    const error = new Error('导入包过大（上限 512MB）')
    error.status = 413
    throw error
  }
  const result = await importBundle(ctx, workspaceId, buffer)
  return json(200, result)
}

async function handleDelete(ctx, request) {
  const body = await readJson(request, MAX_DELETE_BODY, '删除请求过大')
  const sessionIds = Array.isArray(body.sessionIds)
    ? body.sessionIds
    : typeof body.sessionId === 'string' ? [body.sessionId] : []
  if (sessionIds.length === 0 || sessionIds.some(id => typeof id !== 'string' || !id)) {
    const error = new Error('缺少要删除的 sessionIds')
    error.status = 400
    throw error
  }
  const result = await deleteSessions(ctx, sessionIds)
  if (!result.ok && result.deleted.length === 0) {
    return json(500, { ok: false, error: '删除会话失败', ...result })
  }
  return json(200, result)
}

export function apply(ctx) {
  const guardDispose = ctx.effect(
    () => installWorkspaceCascadeGuard(ctx),
    'dsh-session-manager: workspace delete cascade',
  )

  const routes = [
    {
      name: 'ping',
      route: {
        path: `${BASE}/ping`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => json(200, { ok: true, plugin: 'dsh-session-manager', version: '1.0.0' }),
      },
    },
    {
      name: 'export',
      route: {
        path: `${BASE}/export`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async request => {
          try { return await handleExport(ctx, request) } catch (error) { return failure(error) }
        },
      },
    },
    {
      name: 'import',
      route: {
        path: `${BASE}/import`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async request => {
          try { return await handleImport(ctx, request) } catch (error) { return failure(error) }
        },
      },
    },
    {
      name: 'delete',
      route: {
        path: `${BASE}/delete`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async request => {
          try { return await handleDelete(ctx, request) } catch (error) { return failure(error) }
        },
      },
    },
  ]

  ctx.effect(() => {
    const disposers = routes.map(({ route }) => ctx.connection.fetch.register(route))
    return () => {
      for (const dispose of disposers.reverse()) {
        try { dispose?.() } catch {}
      }
      try { guardDispose?.() } catch {}
    }
  }, 'dsh-session-manager: routes')
}
