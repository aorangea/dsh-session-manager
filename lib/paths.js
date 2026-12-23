import { join } from 'node:path'

/**
 * Encode a string into one safe path segment, byte-for-byte compatible with
 * `encodeSegment` in dsh-session-persistence-jsonl/src/format.ts:
 * `[A-Za-z0-9._-]` stays literal, every other UTF-16 code unit becomes
 * `~XXXX` (uppercase hex). `.` and `..` are escaped as a whole.
 */
export function encodeSegment(raw) {
  const value = String(raw)
  if (value.length === 0) throw new Error('cannot encode an empty path segment')
  if (value === '.') return '~002E'
  if (value === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Project directory key, byte-for-byte compatible with `projectKey` in
 * dsh-session-persistence-jsonl/src/format.ts:
 * separator runs (`/`, `\`, `:`) collapse to one `-`, leading `-` stripped,
 * unsafe code units escaped as `~XXXX`, bounded to 251 chars, wrapped in `--`.
 */
export function projectKey(cwd) {
  const value = String(cwd ?? '')
  if (value.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

export function normalizeCwd(cwd) {
  return String(cwd).replace(/\\/g, '/').replace(/\/+$/g, '') || '/'
}

export function sessionDir(root, cwd, id) {
  return join(root, projectKey(cwd), encodeSegment(id))
}

export function sessionLogPath(root, cwd, id) {
  return join(sessionDir(root, cwd, id), 'session.v4.jsonl.zstd')
}

/** Turn a display title into a downloadable file-name stem. */
export function sanitizeFileStem(raw, fallback = 'session') {
  const stem = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 60)
  return stem && stem !== '.' && stem !== '..' ? stem : fallback
}

/** A single safe attachment leaf name; import never trusts a path from a bundle. */
export function safeAttachmentName(raw) {
  if (raw === undefined || raw === null) return 'file'
  const value = String(raw)
  // Mirror @deepseek-ai/dsh-attachment-local's fileLeafName exactly: the
  // attachment store validates that ref.name is already a sanitized leaf.
  const leaf = value.slice(Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) + 1)
  let clean = leaf
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/u, '')
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(clean.split('.')[0].replace(/[. ]+$/u, ''))) {
    clean = `_${clean}`
  }
  let prefix = ''
  let bytes = 0
  for (const character of Buffer.from(clean, 'utf8').toString('utf8')) {
    const size = Buffer.byteLength(character)
    if (bytes + size > 255) break
    prefix += character
    bytes += size
  }
  clean = prefix.replace(/[. ]+$/u, '')
  return clean === '' || clean === '.' || clean === '..' ? 'file' : clean
}

export function timestampForFile(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}
