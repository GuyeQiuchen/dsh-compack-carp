/**
 * 即时卸载工具输出的磁盘归档层。
 *
 * tools/post-execute 的替换发生在结果写入会话日志之前，所以原文必须单独落盘，
 * 否则模型拿着 [已卸载] 预览就再也找不回完整输出。
 *
 * 布局：
 *   $DSH_HOME/fish-jiyu/tool-out/<session-hash>/<id>.txt
 * 默认 $DSH_HOME = ~/.dsh；每个文件 0600，id 只含 [A-Za-z0-9._-]。
 * 这里只负责保存/读取/删除；不解析会话事件，也不做清理策略。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SAFE_ID = /^[A-Za-z0-9._-]+$/

function archiveRoot() {
  const home = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh')
  return join(home, 'fish-jiyu', 'tool-out')
}

function sessionFolder(sessionId) {
  const id = String(sessionId ?? '').trim()
  if (id === '') return 'default'
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 16)
  return `s-${digest}`
}

function archiveFile(sessionId, id) {
  if (typeof id !== 'string' || !SAFE_ID.test(id) || id.includes('..')) return null
  return join(archiveRoot(), sessionFolder(sessionId), `${id}.txt`)
}

/**
 * 保存一条工具输出的原始文本。返回 { id, file, bytes }；空文本返回 null。
 * 写失败会抛异常，由调用方决定跳过卸载（绝不能没保存就替换）。
 */
export function saveToolOutput({ sessionId = '', text = '' } = {}) {
  if (typeof text !== 'string' || text === '') return null
  const dir = join(archiveRoot(), sessionFolder(sessionId))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = `t-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const file = join(dir, `${id}.txt`)
    try {
      writeFileSync(file, text, { flag: 'wx', mode: 0o600 })
      return { id, file, bytes: Buffer.byteLength(text, 'utf8') }
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('tool output archive id collision')
}

function findToolOutputFile(sessionId, id) {
  const direct = archiveFile(sessionId, id)
  if (direct !== null && existsSync(direct)) return direct
  if (typeof id !== 'string' || !SAFE_ID.test(id) || id.includes('..')) return null
  // 会话 id 丢失或换了入口时兜底扫描各个会话目录；id 是全局随机串，不靠目录隔离安全。
  try {
    const root = archiveRoot()
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = join(root, entry.name, `${id}.txt`)
      if (existsSync(candidate)) return candidate
    }
  } catch {}
  return null
}

/**
 * 读取归档输出并分页。返回 null 表示 id 不存在；否则 { text, total, chars, nextOffset, file }。
 */
export function readToolOutput({ id = '', sessionId = '', offset = 0, maxChars = 6000 } = {}) {
  const file = findToolOutputFile(sessionId, id)
  if (file === null) return null
  const raw = readFileSync(file, 'utf8')
  const start = Math.max(0, Number(offset) || 0)
  if (start >= raw.length) return { text: '', total: raw.length, chars: 0, nextOffset: null, file }
  const limit = Math.max(500, Math.min(20000, Number(maxChars) || 6000))
  const text = raw.slice(start, start + limit)
  const end = start + text.length
  return {
    text,
    total: raw.length,
    chars: text.length,
    nextOffset: end < raw.length ? end : null,
    file,
  }
}

/** 归档写完后发现最终收益不达标时，删掉刚写的文件避免留孤儿。 */
export function removeToolOutput({ id = '', sessionId = '' } = {}) {
  const file = archiveFile(sessionId, id)
  if (file === null) return false
  try {
    if (!existsSync(file)) return false
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function lineAt(text, offset) {
  let line = 1
  for (let i = 0; i < offset; i += 1) if (text.charCodeAt(i) === 10) line += 1
  return line
}

/**
 * 在归档文本里按字面量做不区分大小写的检索，返回命中处的 offset / 行号 / 摘要。
 * offset 与 readToolOutput 的 slice 口径一致（UTF-16 码元），拿到后可直接传回 offset 分页读取。
 * 返回 null 表示 id 不存在；否则 { total, shown, chars, hits:[{ offset, line, snippet }] }。
 */
export function searchToolOutput({ id = '', sessionId = '', query = '', maxHits = 5, contextChars = 80 } = {}) {
  const needle = String(query ?? '').trim()
  if (needle === '') return { total: 0, shown: 0, chars: 0, hits: [] }
  const file = findToolOutputFile(sessionId, id)
  if (file === null) return null
  const raw = readFileSync(file, 'utf8')
  const limit = Math.max(1, Math.min(20, Math.floor(Number(maxHits)) || 5))
  const pad = Math.max(0, Math.min(500, Math.floor(Number(contextChars)) || 80))
  const re = new RegExp(escapeRegExp(needle), 'gi')
  const hits = []
  let total = 0
  let match
  while ((match = re.exec(raw)) !== null) {
    total += 1
    if (hits.length < limit) {
      const at = match.index
      const from = Math.max(0, at - pad)
      const to = Math.min(raw.length, at + match[0].length + pad)
      const flat = raw.slice(from, to).replace(/\s+/g, ' ').trim()
      const snippet = `${from > 0 ? '…' : ''}${flat}${to < raw.length ? '…' : ''}`
      hits.push({ offset: at, line: lineAt(raw, at), snippet })
    }
    // 查询串非空，正则不会匹配空串；正常推进即可避免同一位置反复命中。
    if (match[0].length === 0) re.lastIndex += 1
  }
  return { total, shown: hits.length, chars: raw.length, hits }
}