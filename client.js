/**
 * Browser half of dsh-session-manager.
 *
 * Adds:
 *  - 导出 / 删除会话 to the sidebar session context menu
 *  - 导入会话 to the workspace context menu and 设置 → 会话管理
 *  - an extra one-click "只看运行中会话 / 显示全部会话" toggle beside the
 *    original workspace header actions (the built-in view options and add
 *    workspace buttons stay in place)
 *  - attention blinking on session and workspace titles:
 *      pending approval/question -> red fast blink
 *      completed / failed run   -> amber slow blink
 *
 * The module is intentionally dependency-free besides React being provided by
 * the DSH module loader (we do not even need React: the UI is plain DOM injected
 * into the already-rendered sidebar).
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-manager',
  factory(require) {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement

    const API_BASE = '/api/session-manager'
    const STYLE_ID = 'dsh-session-manager-style'
    const BTN_FILTER_ID = 'dsh-sm-filter-btn'
    const FILTER_ATTR = 'data-dsh-sm-filter'
    const TOAST_WRAP_CLASS = 'dsh-sm-toast-wrap'

    const FILTER_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 4h11.6M2.2 8h7.2M2.2 12h4.4"/><circle cx="12.3" cy="11.2" r="2.1" fill="currentColor" stroke="none"/></svg>'

    const STYLE_TEXT = `
@keyframes dshSmBlinkPending {
  0%, 100% { opacity: 1; }
  50% { opacity: .22; }
}
@keyframes dshSmBlinkCompletion {
  0%, 100% { opacity: 1; }
  50% { opacity: .32; }
}
[data-row-key^="session:"][data-dsh-sm-attention="pending"] > [class*="title"],
[data-row-key^="session:"][data-dsh-sm-attention="pending"] [class*="title"] {
  animation: dshSmBlinkPending 1.05s ease-in-out infinite !important;
  color: #e5484d !important;
  font-weight: 650 !important;
}
[data-row-key^="session:"][data-dsh-sm-attention="completion"] > [class*="title"],
[data-row-key^="session:"][data-dsh-sm-attention="completion"] [class*="title"] {
  animation: dshSmBlinkCompletion 1.75s ease-in-out infinite !important;
  color: #d97706 !important;
  font-weight: 650 !important;
}
[data-row-key^="workspace:"][data-dsh-sm-attention="pending"] [class*="projectText"] [class*="title"],
[data-row-key^="workspace:"][data-dsh-sm-attention="pending"] > [class*="title"] {
  animation: dshSmBlinkPending 1.05s ease-in-out infinite !important;
  color: #e5484d !important;
  font-weight: 650 !important;
}
[data-row-key^="workspace:"][data-dsh-sm-attention="completion"] [class*="projectText"] [class*="title"],
[data-row-key^="workspace:"][data-dsh-sm-attention="completion"] > [class*="title"] {
  animation: dshSmBlinkCompletion 1.75s ease-in-out infinite !important;
  color: #d97706 !important;
  font-weight: 650 !important;
}
html[${FILTER_ATTR}="running"] [data-row-key^="session:"]:not([data-dsh-sm-running="true"]),
html[${FILTER_ATTR}="running"] [data-row-key^="workspace:"][data-dsh-sm-workspace-empty="true"] {
  display: none !important;
}
/* While filtering, the built-in "展开其余 N 个会话 / 收起" overflow row is
   hidden; running sessions past the default watermark are expanded in code
   instead, and collapsed back to their original state when the filter ends. */
html[${FILTER_ATTR}="running"] button[data-row-key^="overflow:"] {
  display: none !important;
}
/* Leave room for the two original header actions plus our extra toggle.
   :not(...Hidden) preserves the built-in search-expanded collapse animation. */
[data-sidebar-workspace-header] [class*="headerActions"]:not([class*="Hidden"]) {
  max-width: 104px !important;
}
.dsh-sm-header-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  margin: 0;
  flex: 0 0 auto;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: inherit;
  opacity: .72;
  cursor: pointer;
  transition: background .15s ease, opacity .15s ease, color .15s ease;
}
.dsh-sm-header-btn:hover {
  opacity: 1;
  background: rgba(127, 127, 127, .18);
}
.dsh-sm-header-btn:focus-visible {
  outline: 2px solid #4c8dff;
  outline-offset: 1px;
  opacity: 1;
}
.dsh-sm-header-btn.dsh-sm-active {
  opacity: 1;
  background: #2563eb;
  color: #fff;
}
.dsh-sm-header-btn.dsh-sm-active:hover {
  background: #1d4ed8;
}
.${TOAST_WRAP_CLASS} {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-end;
  pointer-events: none;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
}
.dsh-sm-toast {
  max-width: min(440px, 82vw);
  padding: 10px 14px;
  border-radius: 10px;
  background: #16181d;
  color: #f5f6f8;
  font-size: 13px;
  line-height: 1.55;
  box-shadow: 0 8px 28px rgba(0, 0, 0, .28);
  border-left: 3px solid #4c8dff;
  pointer-events: auto;
  word-break: break-word;
  white-space: pre-wrap;
}
.dsh-sm-toast[data-kind="success"] { border-left-color: #22c55e; }
.dsh-sm-toast[data-kind="error"] { border-left-color: #ef4444; }
.dsh-sm-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 2147483001;
  background: rgba(10, 12, 16, .48);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
}
.dsh-sm-modal {
  width: min(460px, 100%);
  background: #fff;
  color: #1c2027;
  border-radius: 14px;
  box-shadow: 0 24px 70px rgba(0, 0, 0, .35);
  padding: 20px 20px 16px;
}
.dsh-sm-modal h2 {
  margin: 0 0 10px;
  font-size: 16px;
  font-weight: 650;
}
.dsh-sm-modal p {
  margin: 0 0 10px;
  font-size: 13px;
  line-height: 1.65;
  color: #4a5160;
  word-break: break-word;
  white-space: pre-wrap;
}
.dsh-sm-modal .dsh-sm-modal-note {
  background: #fff4f2;
  color: #9f2d20;
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 12px;
}
.dsh-sm-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
.dsh-sm-btn {
  appearance: none;
  border: 1px solid #d5d9e0;
  background: #fff;
  color: #252a33;
  font-size: 13px;
  padding: 7px 14px;
  border-radius: 8px;
  cursor: pointer;
}
.dsh-sm-btn:hover { background: #f3f4f6; }
.dsh-sm-btn:disabled { opacity: .55; cursor: default; }
.dsh-sm-btn[data-variant="danger"] {
  background: #dc2626;
  border-color: #dc2626;
  color: #fff;
}
.dsh-sm-btn[data-variant="danger"]:hover:not(:disabled) { background: #b91c1c; }
.dsh-sm-ws-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 280px;
  overflow: auto;
  margin: 10px 0 4px;
}
.dsh-sm-ws-item {
  text-align: left;
  appearance: none;
  border: 1px solid #e2e5ea;
  background: #fff;
  border-radius: 9px;
  padding: 9px 11px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh-sm-ws-item:hover { background: #f3f7ff; border-color: #9dbcf8; }
.dsh-sm-ws-item strong {
  font-size: 13px;
  color: #1c2027;
  font-weight: 600;
  word-break: break-all;
}
.dsh-sm-ws-item span {
  font-size: 11px;
  color: #7a8292;
  word-break: break-all;
}
`

    function readSnapshot(source) {
      if (!source) return undefined
      try {
        if (typeof source.getSnapshot === 'function') return source.getSnapshot()
        if (typeof source === 'function') return source()
      } catch {
        return undefined
      }
      return undefined
    }

    function toEntries(value) {
      if (!value) return []
      if (value instanceof Map) return [...value.entries()]
      if (typeof value[Symbol.iterator] === 'function' && typeof value !== 'string') {
        try { return [...value] } catch {}
      }
      if (typeof value.forEach === 'function') {
        const out = []
        value.forEach((v, k) => out.push([k, v]))
        return out
      }
      if (typeof value === 'object') return Object.entries(value)
      return []
    }

    function normPath(p) {
      let s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
      if (/^[A-Za-z]:/.test(s)) s = s.toLowerCase()
      return s
    }

    function safeStem(title) {
      const s = String(title || 'session').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').trim().replace(/^\.+/, '').slice(0, 60)
      return s || 'session'
    }

    function stampForFile() {
      const d = new Date()
      const p = n => String(n).padStart(2, '0')
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    }

    function formatBytes(n) {
      const v = Number(n) || 0
      if (v < 1024) return `${v} B`
      if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
      return `${(v / 1024 / 1024).toFixed(1)} MB`
    }

    function apply(ctx) {
      let disposed = false
      let styleEl = null
      let toastWrap = null
      let observer = null
      let rafId = 0
      let filterRunning = false
      let knownRunningWorkspaces = new Set()
      let expandTimer = 0
      let pendingExpandIds = new Set()
      const expandedAt = new Map()
      let overflowTimer = 0
      let autoExpandedOverflowKeys = new Set()
      const overflowExpandedAt = new Map()
      const overflowCollapsedAt = new Map()
      const unregisters = []
      const subscriptions = []
      const modalCloseStack = []

      // ---------------------------------------------------------------- style
      try {
        styleEl = document.getElementById(STYLE_ID)
        if (!styleEl) {
          styleEl = document.createElement('style')
          styleEl.id = STYLE_ID
          styleEl.textContent = STYLE_TEXT
          document.head.appendChild(styleEl)
        }
      } catch {}

      // ---------------------------------------------------------------- toast
      function showToast(message, kind = 'info', options = {}) {
        try {
          if (!document.body) return { close() {} }
          if (!toastWrap || !toastWrap.isConnected) {
            toastWrap = document.createElement('div')
            toastWrap.className = TOAST_WRAP_CLASS
            toastWrap.setAttribute('role', 'status')
            toastWrap.setAttribute('aria-live', 'polite')
            document.body.appendChild(toastWrap)
          }
          const el = document.createElement('div')
          el.className = 'dsh-sm-toast'
          el.dataset.kind = kind
          el.textContent = String(message ?? '')
          toastWrap.appendChild(el)
          const duration = options.duration !== undefined
            ? options.duration
            : (kind === 'error' ? 7000 : 3400)
          let timer = 0
          const remove = () => {
            if (timer) { clearTimeout(timer); timer = 0 }
            try { el.remove() } catch {}
            try {
              if (toastWrap && toastWrap.childElementCount === 0) {
                toastWrap.remove()
                toastWrap = null
              }
            } catch {}
          }
          if (duration > 0) timer = setTimeout(remove, duration)
          return { close: remove, element: el }
        } catch {
          return { close() {} }
        }
      }

      // ---------------------------------------------------------------- modal
      function openModal(title) {
        const overlay = document.createElement('div')
        overlay.className = 'dsh-sm-modal-overlay'
        overlay.setAttribute('role', 'dialog')
        overlay.setAttribute('aria-modal', 'true')
        const box = document.createElement('div')
        box.className = 'dsh-sm-modal'
        const heading = document.createElement('h2')
        heading.textContent = title
        box.appendChild(heading)
        overlay.appendChild(box)
        document.body.appendChild(overlay)
        let closed = false
        const onKey = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            close()
          }
        }
        function close() {
          if (closed) return
          closed = true
          document.removeEventListener('keydown', onKey, true)
          try { overlay.remove() } catch {}
          const i = modalCloseStack.indexOf(close)
          if (i >= 0) modalCloseStack.splice(i, 1)
        }
        document.addEventListener('keydown', onKey, true)
        overlay.addEventListener('mousedown', event => {
          if (event.target === overlay) close()
        })
        modalCloseStack.push(close)
        return { overlay, box, heading, close }
      }

      function addParagraph(box, text, className) {
        const p = document.createElement('p')
        if (className) p.className = className
        p.textContent = text
        box.appendChild(p)
        return p
      }

      // ---------------------------------------------------------------- API
      async function readError(response) {
        try {
          const ct = response.headers.get('content-type') || ''
          if (ct.includes('json')) {
            const value = await response.json()
            if (value && typeof value.error === 'string' && value.error) return value.error
          } else {
            const text = await response.text()
            if (text) return text.slice(0, 300)
          }
        } catch {}
        return `HTTP ${response.status}`
      }

      async function apiJson(pathSuffix, init) {
        const response = await fetch(`${API_BASE}${pathSuffix}`, {
          credentials: 'same-origin',
          ...init,
        })
        if (!response.ok) throw new Error(await readError(response))
        try {
          return await response.json()
        } catch {
          throw new Error('服务返回了无法解析的数据')
        }
      }

      function workspaceSnapshot() {
        const snap = readSnapshot(ctx.workspaces && ctx.workspaces.list)
        return snap && typeof snap === 'object' ? snap : {}
      }

      function workspaceItems() {
        const items = workspaceSnapshot().items
        return Array.isArray(items) ? items : []
      }

      function workspaceLabel(item) {
        const title = typeof item.title === 'string' ? item.title.trim() : ''
        if (title) return title
        const p = String(item.path || '')
        const parts = p.replace(/\\/g, '/').split('/').filter(Boolean)
        return parts[parts.length - 1] || '未命名工作区'
      }

      function sessionLabel(sessionId) {
        try {
          const snap = readSnapshot(ctx.sessions && ctx.sessions.list)
          const row = snap && snap.byId && typeof snap.byId === 'object' ? snap.byId[sessionId] : undefined
          if (row) {
            const title = row.displayTitle || row.title
            if (typeof title === 'string' && title.trim()) return title.trim()
          }
        } catch {}
        return sessionId
      }

      // ---------------------------------------------------------------- export
      async function exportSessionToFile(target) {
        const sessionId = target && typeof target.sessionId === 'string' ? target.sessionId : ''
        if (!sessionId) {
          showToast('导出失败：缺少会话 ID', 'error')
          return
        }
        const title = target.displayTitle || target.title || sessionLabel(sessionId)
        let workspaceTitle
        for (const item of workspaceItems()) {
          if (Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId)) {
            workspaceTitle = workspaceLabel(item)
            break
          }
        }
        const progress = showToast(`正在导出会话「${title}」…`, 'info', { duration: 0 })
        try {
          const response = await fetch(`${API_BASE}/export`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, title, workspaceTitle }),
          })
          if (!response.ok) throw new Error(await readError(response))
          const blob = await response.blob()
          if (!blob || blob.size === 0) throw new Error('导出的会话包为空')
          let filename = ''
          const cd = response.headers.get('content-disposition') || ''
          const m = /filename\*=UTF-8''([^;]+)/i.exec(cd)
          if (m) {
            try { filename = decodeURIComponent(m[1].trim()) } catch { filename = '' }
          }
          if (!filename) filename = `${safeStem(title)}-${stampForFile()}.dsh-session.zip`
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = filename
          a.rel = 'noopener'
          a.style.display = 'none'
          document.body.appendChild(a)
          a.click()
          setTimeout(() => {
            try { a.remove() } catch {}
            try { URL.revokeObjectURL(url) } catch {}
          }, 30000)
          progress.close()
          showToast(`已导出「${title}」：${filename}（${formatBytes(blob.size)}）\n可在另一台机器的 DSH 工作区右键 → 导入会话`, 'success', { duration: 5200 })
        } catch (error) {
          progress.close()
          showToast(`导出失败：${error && error.message ? error.message : String(error)}`, 'error')
        }
      }

      // ---------------------------------------------------------------- delete
      function confirmAndDeleteSession(target) {
        const sessionId = target && typeof target.sessionId === 'string' ? target.sessionId : ''
        if (!sessionId) {
          showToast('删除失败：缺少会话 ID', 'error')
          return
        }
        const title = target.displayTitle || target.title || sessionLabel(sessionId)
        const modal = openModal('删除会话')
        addParagraph(modal.box, `确定要删除会话「${title}」吗？`)
        addParagraph(
          modal.box,
          '将同时删除其后代子会话与磁盘上的会话记录，且无法恢复。如果会话正在运行，会先停止它再删除。',
          'dsh-sm-modal-note',
        )
        const actions = document.createElement('div')
        actions.className = 'dsh-sm-modal-actions'
        const cancel = document.createElement('button')
        cancel.type = 'button'
        cancel.className = 'dsh-sm-btn'
        cancel.textContent = '取消'
        cancel.addEventListener('click', () => modal.close())
        const remove = document.createElement('button')
        remove.type = 'button'
        remove.className = 'dsh-sm-btn'
        remove.dataset.variant = 'danger'
        remove.textContent = '删除会话'
        remove.addEventListener('click', async () => {
          if (remove.disabled) return
          remove.disabled = true
          cancel.disabled = true
          remove.textContent = '正在删除…'
          try {
            const result = await apiJson('/delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sessionIds: [sessionId] }),
            })
            if (!result || result.ok === false) {
              const failed = Array.isArray(result && result.failed) ? result.failed.length : 0
              const message = result && typeof result.error === 'string'
                ? result.error
                : (failed > 0 ? `${failed} 个会话未能从磁盘删除` : '删除失败')
              const partial = result && Array.isArray(result.deleted) && result.deleted.length > 0
              if (partial) {
                modal.close()
                showToast(`部分删除完成：${result.deleted.length} 个已删除，${message}`, 'error')
                try { await ctx.sessions.refresh?.() } catch {}
                return
              }
              throw new Error(message)
            }
            modal.close()
            const n = Array.isArray(result.deleted) ? result.deleted.length : 1
            showToast(n > 1 ? `已删除「${title}」及其 ${n - 1} 个子会话` : `已删除会话「${title}」`, 'success')
            scheduleApply()
            try { await ctx.sessions.refresh?.() } catch {}
          } catch (error) {
            remove.disabled = false
            cancel.disabled = false
            remove.textContent = '重试删除'
            showToast(`删除失败：${error && error.message ? error.message : String(error)}`, 'error')
          }
        })
        actions.appendChild(cancel)
        actions.appendChild(remove)
        modal.box.appendChild(actions)
        setTimeout(() => { try { cancel.focus() } catch {} }, 0)
      }

      // ---------------------------------------------------------------- import
      async function importIntoWorkspace(workspaceId, file) {
        if (!workspaceId) {
          showToast('导入失败：缺少目标工作区', 'error')
          return
        }
        if (!file) return
        const progress = showToast(`正在导入「${file.name}」（${formatBytes(file.size)}）…`, 'info', { duration: 0 })
        try {
          const data = await file.arrayBuffer()
          const result = await apiJson(`/import?workspaceId=${encodeURIComponent(workspaceId)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: data,
          })
          progress.close()
          if (!result || result.ok === false) {
            throw new Error(result && result.error ? result.error : '导入失败')
          }
          const imported = Array.isArray(result.imported) ? result.imported : []
          const topLevel = Array.isArray(result.topLevel) ? result.topLevel : []
          const total = imported.length
          const top = topLevel.length || total
          const subs = Math.max(0, total - top)
          let wsLabel = ''
          const ws = workspaceItems().find(item => item.workspaceId === workspaceId)
          if (ws) wsLabel = workspaceLabel(ws)
          const suffix = wsLabel ? `到「${wsLabel}」` : ''
          showToast(
            subs > 0
              ? `已导入 ${top} 个会话（连同 ${subs} 个子会话）${suffix}`
              : `已导入 ${top} 个会话${suffix}`,
            'success',
            { duration: 5000 },
          )
          try { await ctx.sessions.refresh?.() } catch {}
          scheduleApply()
        } catch (error) {
          progress.close()
          showToast(`导入失败：${error && error.message ? error.message : String(error)}`, 'error', { duration: 8000 })
        }
      }

      function pickImportFile(workspaceId) {
        try {
          document.querySelectorAll('input[data-dsh-sm-import-input]').forEach(el => {
            try { el.remove() } catch {}
          })
          const input = document.createElement('input')
          input.type = 'file'
          input.accept = '.zip,.dsh-session.zip,application/zip'
          input.setAttribute('data-dsh-sm-import-input', '')
          input.style.position = 'fixed'
          input.style.left = '-9999px'
          input.style.top = '-9999px'
          input.addEventListener('change', () => {
            const file = input.files && input.files[0]
            try { input.remove() } catch {}
            if (file) importIntoWorkspace(workspaceId, file)
          })
          document.body.appendChild(input)
          input.click()
        } catch (error) {
          showToast(`无法打开文件选择器：${error && error.message ? error.message : String(error)}`, 'error')
        }
      }

      function chooseWorkspaceThenImport(fixedWorkspaceId) {
        if (fixedWorkspaceId) {
          pickImportFile(fixedWorkspaceId)
          return
        }
        const items = workspaceItems()
        if (items.length === 0) {
          showToast('没有可用工作区，请先添加工作区后再导入会话', 'error')
          return
        }
        if (items.length === 1) {
          pickImportFile(items[0].workspaceId)
          return
        }
        const modal = openModal('导入会话到工作区')
        addParagraph(modal.box, '选择要把会话包导入到哪个工作区：')
        const list = document.createElement('div')
        list.className = 'dsh-sm-ws-list'
        for (const item of items) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'dsh-sm-ws-item'
          const strong = document.createElement('strong')
          strong.textContent = workspaceLabel(item)
          const span = document.createElement('span')
          span.textContent = String(item.path || '')
          btn.appendChild(strong)
          btn.appendChild(span)
          btn.addEventListener('click', () => {
            modal.close()
            pickImportFile(item.workspaceId)
          })
          list.appendChild(btn)
        }
        modal.box.appendChild(list)
        const actions = document.createElement('div')
        actions.className = 'dsh-sm-modal-actions'
        const cancel = document.createElement('button')
        cancel.type = 'button'
        cancel.className = 'dsh-sm-btn'
        cancel.textContent = '取消'
        cancel.addEventListener('click', () => modal.close())
        actions.appendChild(cancel)
        modal.box.appendChild(actions)
      }

      // ---------------------------------------------------------------- context menus
      try {
        if (ctx.contextMenus && typeof ctx.contextMenus.register === 'function') {
          unregisters.push(ctx.contextMenus.register({
            id: 'session-manager.export',
            target: 'session',
            order: 650,
            resolve: target => [{
              id: 'session-manager.export.action',
              label: '导出会话',
              separatorBefore: true,
              run: () => exportSessionToFile(target),
            }],
          }))
          unregisters.push(ctx.contextMenus.register({
            id: 'session-manager.delete',
            target: 'session',
            order: 660,
            resolve: target => [{
              id: 'session-manager.delete.action',
              label: '删除会话…',
              danger: true,
              run: () => confirmAndDeleteSession(target),
            }],
          }))
          unregisters.push(ctx.contextMenus.register({
            id: 'session-manager.import',
            target: 'workspace',
            order: 350,
            resolve: target => [{
              id: 'session-manager.import.action',
              label: '导入会话…',
              separatorBefore: true,
              run: () => chooseWorkspaceThenImport(target && target.workspaceId),
            }],
          }))
        }
      } catch (error) {
        console.warn('[dsh-session-manager] register context menus failed', error)
      }

      // ---------------------------------------------------------------- settings section
      // Import lives in Settings (not in the workspace header) so the header
      // can keep its original actions and only gains the running-only toggle.
      function SessionManagerSettingsSection() {
        const muted = { margin: 0, fontSize: 13, lineHeight: 1.65, color: 'var(--dsw-alias-label-secondary, #6b7280)' }
        return h(
          'section',
          {
            'data-dsh-session-manager-settings': 'true',
            style: { display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 720 },
          },
          h(
            'header',
            null,
            h('h2', { style: { margin: 0, fontSize: 20, fontWeight: 600 } }, '会话管理'),
            h('p', { style: { ...muted, marginTop: 6 } }, '导出会话包，或把其他机器导出的会话包恢复到这里的工作区。'),
          ),
          h(
            'div',
            {
              style: {
                border: '1px solid var(--dsw-alias-border-primary, rgba(127,127,127,.22))',
                borderRadius: 12,
                padding: '16px 18px',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                alignItems: 'flex-start',
              },
            },
            h('strong', { style: { fontSize: 14 } }, '导入会话'),
            h(
              'p',
              { style: muted },
              '选择本插件导出的 .dsh-session.zip 会话包，再选择要归属的工作区；会话、子会话和附件会一并恢复。也可以在侧边栏工作区的右键菜单里选择「导入会话…」。',
            ),
            h(
              'button',
              {
                type: 'button',
                'data-dsh-session-manager-import': 'true',
                style: {
                  appearance: 'none',
                  border: '1px solid #2563eb',
                  background: '#2563eb',
                  color: '#fff',
                  fontSize: 13,
                  fontWeight: 600,
                  padding: '8px 14px',
                  borderRadius: 8,
                  cursor: 'pointer',
                },
                onClick: () => chooseWorkspaceThenImport(),
              },
              '导入会话…',
            ),
          ),
        )
      }

      if (ctx.slots && typeof ctx.slots.inject === 'function') {
        try {
          const disposeSettings = ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'session-manager',
                order: 130,
                label: '会话管理',
              },
              SessionManagerSettingsSection,
            ),
          )
          if (typeof disposeSettings === 'function') unregisters.push(disposeSettings)
        } catch (error) {
          console.warn('[dsh-session-manager] register settings section failed', error)
        }
      }

      // ---------------------------------------------------------------- header buttons
      function updateFilterButton() {
        const btn = document.getElementById(BTN_FILTER_ID)
        if (!btn) return
        btn.classList.toggle('dsh-sm-active', filterRunning)
        btn.setAttribute('aria-pressed', filterRunning ? 'true' : 'false')
        const title = filterRunning ? '显示全部会话' : '只显示运行中会话'
        btn.title = title
        btn.setAttribute('aria-label', title)
      }

      function makeHeaderButton(id, title, iconSvg, onClick) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.id = id
        btn.className = 'dsh-sm-header-btn'
        btn.title = title
        btn.setAttribute('aria-label', title)
        btn.innerHTML = iconSvg
        btn.addEventListener('click', event => {
          event.preventDefault()
          event.stopPropagation()
          onClick(event)
        })
        return btn
      }

      function ensureHeaderButtons() {
        try {
          const header = document.querySelector('[data-sidebar-workspace-header]')
          if (!header) return
          const actions = header.querySelector('[class*="headerActions"]') || header
          const legacyImportBtn = document.getElementById('dsh-sm-import-btn')
          if (legacyImportBtn) legacyImportBtn.remove()
          let filterBtn = document.getElementById(BTN_FILTER_ID)
          if (!filterBtn || !filterBtn.isConnected || filterBtn.parentElement !== actions || actions.lastElementChild !== filterBtn) {
            try { if (filterBtn) filterBtn.remove() } catch {}
            filterBtn = makeHeaderButton(
              BTN_FILTER_ID,
              filterRunning ? '显示全部会话' : '只显示运行中会话',
              FILTER_ICON,
              () => setFilterRunning(!filterRunning),
            )
            // Append after the built-in view-options and add-workspace buttons
            // so the original two header actions stay right where they were.
            actions.appendChild(filterBtn)
          }
          updateFilterButton()
        } catch {}
      }

      // ---------------------------------------------------------------- filter / attention
      function computeState() {
        const sessionsSnap = readSnapshot(ctx.sessions && ctx.sessions.list)
        const byId = sessionsSnap && sessionsSnap.byId && typeof sessionsSnap.byId === 'object' ? sessionsSnap.byId : {}
        const wsSnap = workspaceSnapshot()
        const items = Array.isArray(wsSnap.items) ? wsSnap.items : []
        const archived = new Set(Array.isArray(wsSnap.archivedSessionIds) ? wsSnap.archivedSessionIds : [])
        const statusMap = toEntries(readSnapshot(ctx.uiSession && ctx.uiSession.sessionStatus))
        const statusById = new Map()
        const runningIds = new Set()
        for (const pair of statusMap) {
          if (!Array.isArray(pair) || pair.length < 2) continue
          const id = pair[0]
          const st = pair[1]
          if (typeof id !== 'string' || !id || !st || typeof st !== 'object') continue
          statusById.set(id, st)
          if (st.running === true) runningIds.add(id)
        }
        for (const key of Object.keys(byId)) {
          if (byId[key] && byId[key].running === true) runningIds.add(key)
        }
        const attention = new Map()
        for (const [id, st] of statusById) {
          const summary = byId[id]
          if (summary && summary.origin === 'subagent') continue
          if (archived.has(id)) continue
          if (st.pendingInteraction !== undefined && st.pendingInteraction !== null) {
            attention.set(id, 'pending')
          } else if (st.completionUnread === true || st.completionFailed === true) {
            attention.set(id, 'completion')
          }
        }
        return { byId, statusById, runningIds, attention, items, archived }
      }

      function setFlag(el, name, value) {
        try {
          if (value === null || value === undefined) {
            if (el.hasAttribute(name)) el.removeAttribute(name)
          } else if (el.getAttribute(name) !== value) {
            el.setAttribute(name, value)
          }
        } catch {}
      }

      function scheduleExpand(ids) {
        if (!filterRunning || !ids || ids.length === 0) return
        for (const id of ids) pendingExpandIds.add(id)
        if (expandTimer) return
        expandTimer = setTimeout(() => {
          expandTimer = 0
          const idsNow = [...pendingExpandIds]
          pendingExpandIds = new Set()
          if (!filterRunning || disposed) return
          const now = Date.now()
          for (const id of idsNow) {
            const key = `workspace:${id}`
            const row = [...document.querySelectorAll('[data-row-key^="workspace:"]')]
              .find(el => el.getAttribute('data-row-key') === key)
            if (!row) continue
            if (row.getAttribute('aria-expanded') !== 'false') continue
            if (now - (expandedAt.get(key) || 0) < 900) continue
            expandedAt.set(key, now)
            try { row.click() } catch {}
          }
        }, 70)
      }

      // The built-in "展开其余 N 个会话" / "收起" row sits inside each
      // workspace group and can push running sessions past the default
      // 5-row watermark. While filtering it is hidden by CSS; here we click
      // the hidden buttons in code so every running session is rendered,
      // then click "收起" again when the filter is turned off so groups that
      // were originally collapsed return to that state.
      function overflowKeyOf(button) {
        if (!button) return null
        const rowKey = button.getAttribute('data-row-key') || ''
        return rowKey.startsWith('overflow:') ? rowKey.slice('overflow:'.length) : null
      }

      function findOverflowButton(key) {
        const rowKey = `overflow:${key}`
        for (const button of document.querySelectorAll('button[data-row-key^="overflow:"]')) {
          if (button.getAttribute('data-row-key') === rowKey) return button
        }
        return null
      }

      function scheduleOverflowRetry(delay) {
        if (disposed || overflowTimer) return
        overflowTimer = setTimeout(() => {
          overflowTimer = 0
          if (!disposed) scheduleApply()
        }, Math.max(16, Math.min(300, delay)))
      }

      function reconcileOverflowRows() {
        if (disposed) return
        const now = Date.now()
        const buttons = [...document.querySelectorAll('button[data-row-key^="overflow:"]')]
        if (filterRunning) {
          for (const button of buttons) {
            const key = overflowKeyOf(button)
            if (!key) continue
            if (button.getAttribute('aria-expanded') === 'true') continue
            autoExpandedOverflowKeys.add(key)
            const last = overflowExpandedAt.get(key) || 0
            if (now - last < 70) {
              scheduleOverflowRetry(70 - (now - last))
              continue
            }
            overflowExpandedAt.set(key, now)
            try { button.click() } catch {}
            scheduleOverflowRetry(80)
          }
          return
        }
        if (autoExpandedOverflowKeys.size === 0) return
        for (const key of [...autoExpandedOverflowKeys]) {
          const button = findOverflowButton(key)
          if (!button || button.getAttribute('aria-expanded') !== 'true') {
            // Gone (workspace removed) or already collapsed again.
            autoExpandedOverflowKeys.delete(key)
            overflowExpandedAt.delete(key)
            overflowCollapsedAt.delete(key)
            continue
          }
          const last = overflowCollapsedAt.get(key) || 0
          if (now - last < 90) {
            scheduleOverflowRetry(90 - (now - last))
            continue
          }
          overflowCollapsedAt.set(key, now)
          try { button.click() } catch {}
          scheduleOverflowRetry(100)
        }
      }

      function applyDom() {
        if (disposed) return
        const state = computeState()
        patchWorkspaceDeleteDialog()
        try {
          for (const row of document.querySelectorAll('[data-row-key^="session:"]')) {
            const key = row.getAttribute('data-row-key') || ''
            const id = key.slice('session:'.length)
            if (!id) continue
            setFlag(row, 'data-dsh-sm-running', state.runningIds.has(id) ? 'true' : null)
            setFlag(row, 'data-dsh-sm-attention', state.attention.get(id) || null)
          }
        } catch {}
        const nowRunningWorkspaces = new Set()
        try {
          for (const row of document.querySelectorAll('[data-row-key^="workspace:"]')) {
            const key = row.getAttribute('data-row-key') || ''
            const wsId = key.slice('workspace:'.length)
            if (!wsId) continue
            const item = state.items.find(w => w && w.workspaceId === wsId)
            if (!item) continue
            const ids = Array.isArray(item.sessionIds) ? item.sessionIds : []
            let hasRunning = ids.some(id => state.runningIds.has(id))
            if (!hasRunning && item.path) {
              const targetPath = normPath(item.path)
              for (const id of state.runningIds) {
                const summary = state.byId[id]
                if (summary && summary.cwd && normPath(summary.cwd) === targetPath) {
                  hasRunning = true
                  break
                }
              }
            }
            if (hasRunning) nowRunningWorkspaces.add(wsId)
            setFlag(row, 'data-dsh-sm-workspace-running', hasRunning ? 'true' : null)
            setFlag(row, 'data-dsh-sm-workspace-empty', hasRunning ? null : 'true')
            let level = null
            for (const id of ids) {
              const a = state.attention.get(id)
              if (a === 'pending') { level = 'pending'; break }
              if (a === 'completion') level = 'completion'
            }
            if (!level && item.path) {
              const targetPath = normPath(item.path)
              for (const [id, a] of state.attention) {
                const summary = state.byId[id]
                if (summary && summary.cwd && normPath(summary.cwd) === targetPath) {
                  level = a
                  break
                }
              }
            }
            setFlag(row, 'data-dsh-sm-attention', level)
          }
        } catch {}
        if (filterRunning) {
          const fresh = []
          for (const id of nowRunningWorkspaces) {
            if (!knownRunningWorkspaces.has(id)) fresh.push(id)
          }
          knownRunningWorkspaces = nowRunningWorkspaces
          if (fresh.length > 0) scheduleExpand(fresh)
        } else {
          knownRunningWorkspaces = new Set()
        }
        reconcileOverflowRows()
        updateFilterButton()
      }

      // The built-in workspace-delete dialog is rendered by another bundle and
      // still says sessions will be kept. Rewrite that copy while our cascade
      // guard is active so users know the sessions are removed as well.
      function patchWorkspaceDeleteDialog() {
        try {
          for (const dialog of document.querySelectorAll('[role="dialog"][aria-label="删除工作区"]')) {
            const description = dialog.querySelector('p')
            if (!description) continue
            const text = description.textContent || ''
            if (!text.includes('会话记录会保留') && !text.includes('未分组')) continue
            const match = text.match(/将把“(.+?)”从工作区列表中移除/) || text.match(/将把"(.+?)"从工作区列表/)
            const name = match ? match[1] : '该工作区'
            description.textContent = `将把“${name}”从工作区列表中移除，并同时删除该工作区下的所有会话及其磁盘记录（无法恢复）。文件夹本身会保留。`
          }
        } catch {}
      }

      function scheduleApply() {
        if (disposed || rafId) return
        const run = () => {
          rafId = 0
          if (disposed) return
          ensureHeaderButtons()
          applyDom()
        }
        try {
          rafId = requestAnimationFrame(run)
        } catch {
          rafId = setTimeout(run, 16)
        }
      }

      function setFilterRunning(next) {
        filterRunning = !!next
        try {
          if (filterRunning) document.documentElement.setAttribute(FILTER_ATTR, 'running')
          else document.documentElement.removeAttribute(FILTER_ATTR)
        } catch {}
        knownRunningWorkspaces = new Set()
        pendingExpandIds = new Set()
        updateFilterButton()
        ensureHeaderButtons()
        applyDom()
      }

      // ---------------------------------------------------------------- subscriptions
      function subscribe(source, label) {
        try {
          if (!source || typeof source.subscribe !== 'function') return
          const unsub = source.subscribe(() => scheduleApply())
          if (typeof unsub === 'function') subscriptions.push(unsub)
        } catch (error) {
          console.warn(`[dsh-session-manager] subscribe ${label} failed`, error)
        }
      }
      subscribe(ctx.sessions && ctx.sessions.list, 'sessions')
      subscribe(ctx.workspaces && ctx.workspaces.list, 'workspaces')
      subscribe(ctx.uiSession && ctx.uiSession.sessionStatus, 'sessionStatus')

      try {
        const target = document.body || document.documentElement
        observer = new MutationObserver(() => scheduleApply())
        observer.observe(target, { childList: true, subtree: true })
      } catch {}

      // first paint
      ensureHeaderButtons()
      applyDom()
      scheduleApply()

      // ---------------------------------------------------------------- cleanup
      function cleanup() {
        if (disposed) return
        disposed = true
        try { observer && observer.disconnect() } catch {}
        if (rafId) {
          try { cancelAnimationFrame(rafId) } catch {}
          try { clearTimeout(rafId) } catch {}
          rafId = 0
        }
        if (expandTimer) { clearTimeout(expandTimer); expandTimer = 0 }
        if (overflowTimer) { clearTimeout(overflowTimer); overflowTimer = 0 }
        for (const key of [...autoExpandedOverflowKeys]) {
          try {
            const button = findOverflowButton(key)
            if (button && button.getAttribute('aria-expanded') === 'true') button.click()
          } catch {}
        }
        autoExpandedOverflowKeys.clear()
        overflowExpandedAt.clear()
        overflowCollapsedAt.clear()
        for (const unsub of subscriptions) {
          try { unsub() } catch {}
        }
        subscriptions.length = 0
        for (const unregister of unregisters) {
          try { unregister() } catch {}
        }
        unregisters.length = 0
        for (const close of [...modalCloseStack]) {
          try { close() } catch {}
        }
        modalCloseStack.length = 0
        try {
          document.querySelectorAll('.dsh-sm-modal-overlay').forEach(el => el.remove())
          document.querySelectorAll('input[data-dsh-sm-import-input]').forEach(el => el.remove())
          document.querySelectorAll(`#${BTN_FILTER_ID}, #dsh-sm-import-btn`).forEach(el => el.remove())
          document.querySelectorAll('[data-dsh-sm-running], [data-dsh-sm-attention], [data-dsh-sm-workspace-running], [data-dsh-sm-workspace-empty]')
            .forEach(el => {
              el.removeAttribute('data-dsh-sm-running')
              el.removeAttribute('data-dsh-sm-attention')
              el.removeAttribute('data-dsh-sm-workspace-running')
              el.removeAttribute('data-dsh-sm-workspace-empty')
            })
          document.documentElement.removeAttribute(FILTER_ATTR)
          if (toastWrap) toastWrap.remove()
          if (styleEl) styleEl.remove()
        } catch {}
      }

      if (ctx && typeof ctx.effect === 'function') {
        try {
          ctx.effect(() => cleanup, 'dsh-session-manager: client UI')
        } catch {
          // Some client containers do not accept effect(); manual cleanup still works.
        }
      }
    }

    module.exports.apply = apply
    module.exports.inject = ['sessions', 'workspaces', 'contextMenus', 'uiSession', 'uiSession.sessionStatus', 'slots']
    return module.exports
  },
})
