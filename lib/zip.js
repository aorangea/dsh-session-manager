import { inflateRawSync } from 'node:zlib'

const LOCAL_SIG = 0x04034b50
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const UTF8_FLAG = 0x0800
const MAX_ENTRIES = 20000
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export function validateEntryName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 1024) {
    throw new Error('压缩包内存在非法条目名')
  }
  if (name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`压缩包条目路径不安全: ${name}`)
  }
  const parts = name.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`压缩包条目路径不安全: ${name}`)
  }
  return name
}

function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date()
  const year = Math.min(2107, Math.max(1980, d.getFullYear()))
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

/**
 * Build a standard ZIP archive with stored entries. Entries may be large
 * (session logs and attachments), so no third-party dependency is involved.
 * @param {{name: string, data: Buffer|Uint8Array}[]} entries
 * @param {Date} [when]
 * @returns {Buffer}
 */
export function createZip(entries, when = new Date()) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('压缩包没有内容')
  if (entries.length > MAX_ENTRIES) throw new Error('压缩包条目过多')
  const { time, date } = dosDateTime(when)
  const seen = new Set()
  const locals = []
  const centrals = []
  let offset = 0
  let total = 0
  for (const entry of entries) {
    const name = validateEntryName(entry.name)
    if (seen.has(name)) throw new Error(`压缩包条目重复: ${name}`)
    seen.add(name)
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
    total += data.length
    if (total > MAX_TOTAL_BYTES) throw new Error('压缩包总大小超出限制')
    if (data.length > 0xfffffffe) throw new Error('单个文件过大，无法写入 ZIP')
    const nameBytes = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_SIG, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(UTF8_FLAG, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBytes, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_SIG, 0)
    central.writeUInt16LE(0x031e, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(UTF8_FLAG, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0o600 << 16, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  if (offset > 0xfffffffe) throw new Error('压缩包过大')
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBuf, eocd])
}

/**
 * Parse a ZIP archive, accepting stored and deflated entries. Every entry is
 * CRC-checked and the total inflated size is bounded.
 * @param {Buffer} buffer
 * @returns {Map<string, Buffer>}
 */
export function readZip(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer)
  if (buffer.length < 22) throw new Error('不是有效的 ZIP 文件')
  const minPos = Math.max(0, buffer.length - 22 - 0xffff)
  let eocdPos = -1
  for (let i = buffer.length - 22; i >= minPos; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buffer.length) { eocdPos = i; break }
    }
  }
  if (eocdPos < 0) throw new Error('不是有效的 ZIP 文件（缺少目录结尾）')
  const disk = buffer.readUInt16LE(eocdPos + 4)
  const cdDisk = buffer.readUInt16LE(eocdPos + 6)
  const count = buffer.readUInt16LE(eocdPos + 10)
  const cdSize = buffer.readUInt32LE(eocdPos + 12)
  const cdOffset = buffer.readUInt32LE(eocdPos + 16)
  if (disk !== 0 || cdDisk !== 0) throw new Error('不支持分卷 ZIP')
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('不支持 ZIP64 压缩包')
  if (count > MAX_ENTRIES) throw new Error('压缩包条目过多')
  if (cdOffset + cdSize > eocdPos || cdOffset < 0) throw new Error('ZIP 中央目录损坏')
  const out = new Map()
  let p = cdOffset
  let total = 0
  for (let n = 0; n < count; n++) {
    if (p + 46 > cdOffset + cdSize || buffer.readUInt32LE(p) !== CENTRAL_SIG) throw new Error('ZIP 中央目录损坏')
    const flags = buffer.readUInt16LE(p + 8)
    const method = buffer.readUInt16LE(p + 10)
    const crc = buffer.readUInt32LE(p + 16)
    const compSize = buffer.readUInt32LE(p + 20)
    const uncompSize = buffer.readUInt32LE(p + 24)
    const nameLen = buffer.readUInt16LE(p + 28)
    const extraLen = buffer.readUInt16LE(p + 30)
    const commentLen = buffer.readUInt16LE(p + 32)
    const localOffset = buffer.readUInt32LE(p + 42)
    if (p + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) throw new Error('ZIP 中央目录损坏')
    const name = validateEntryName(buffer.subarray(p + 46, p + 46 + nameLen).toString('utf8'))
    p += 46 + nameLen + extraLen + commentLen
    if (flags & 0x0001) throw new Error('不支持加密 ZIP')
    if (out.has(name)) throw new Error(`压缩包条目重复: ${name}`)
    if (localOffset + 30 > cdOffset || buffer.readUInt32LE(localOffset) !== LOCAL_SIG) throw new Error('ZIP 本地文件头损坏')
    const lNameLen = buffer.readUInt16LE(localOffset + 26)
    const lExtraLen = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > cdOffset) throw new Error('ZIP 条目数据越界')
    const raw = buffer.subarray(dataStart, dataEnd)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) {
      try { data = inflateRawSync(raw, { maxOutputLength: Math.max(uncompSize, 1) }) }
      catch { throw new Error(`ZIP 条目解压失败: ${name}`) }
    } else throw new Error(`不支持的 ZIP 压缩方式 (${method}): ${name}`)
    if (data.length !== uncompSize) throw new Error(`ZIP 条目大小不符: ${name}`)
    if (crc32(data) !== crc) throw new Error(`ZIP 条目校验失败: ${name}`)
    total += data.length
    if (total > MAX_TOTAL_BYTES) throw new Error('解压后总大小超出限制')
    out.set(name, data)
  }
  return out
}
