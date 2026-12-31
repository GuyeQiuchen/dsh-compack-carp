/**
 * 块级检索索引（side 文件，不进检查点、不占上下文）。
 *
 * 为什么需要它：检查点里只留"事件行/关键词行/指针行"，条目跨 3~30 条不等。
 * 想知道"哪一块说过 X"时，模型只能猜 seq 区间去 jiyu_recall，猜大了就白读几千 token。
 * 这里在压缩那一刻把每块的**完整正文**落一份到本机，查询在本地算 BM25，
 * 返回最可能的几个块区间（几十 token），模型再按区间取回——零模型调用。
 *
 * 2026-12-09 实测（seq 30700-33238，94 块，跨度中位 3 条）：
 *   索引事件行 → 8 个查询命中 4 个（行被截到 24/40 字，讨论词根本不在行里）
 *   索引块全文 → 同 8 个查询 top1 命中 7 个、top3 命中 8 个
 *
 * 只读写本机文件；索引坏了只影响检索，不影响压缩。
 */

const INDEX_VERSION = 1
/** 每块进索引的正文上限。块之间长度差很大（3 条 ~ 570 条），截一下免得索引膨胀。 */
export const BLOCK_TEXT_CAP = 2000

/** 中文按二元切，拉丁/数字按词。够用、零依赖。 */
export function tokenize(text) {
  const out = []
  const s = String(text ?? '')
  for (const chunk of s.split(/[^\p{L}\p{N}]+/u)) {
    if (chunk === '') continue
    if (/^[\p{Script=Han}]+$/u.test(chunk)) {
      if (chunk.length === 1) out.push(chunk)
      for (let i = 0; i + 1 < chunk.length; i += 1) out.push(chunk.slice(i, i + 2))
    } else {
      out.push(chunk.toLowerCase())
    }
  }
  return out
}

/** 从 assignBlocks 的块数组建索引：只留区间和正文。 */
export function buildBlockIndex(blocks, options = {}) {
  const cap = Number(options.cap) || BLOCK_TEXT_CAP
  const rows = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    const from = Number(block?.startSeq)
    const to = Number(block?.endSeq)
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue
    const text = String(block?.text ?? '').trim()
    if (text === '') continue
    rows.push({ from, to: to - 1, text: text.slice(0, cap), source: 'block' })
  }
  return { version: INDEX_VERSION, at: new Date().toISOString(), blocks: rows }
}

/** BM25：k1/b 用常见值，语料很小，不需要调。 */
const QUERY_CACHE = new WeakMap()

function score(queryTokens, doc, dfMap, docCount, avgLen) {
  const k1 = 1.4
  const b = 0.75
  const len = doc.len || 1
  let total = 0
  for (const term of queryTokens) {
    const tf = doc.tf.get(term)
    if (tf === undefined) continue
    const df = dfMap.get(term) || 1
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
    total += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avgLen))
  }
  return total
}

/** 查询：返回命中块（按分数降序），带一小段摘录方便判断。 */
export function queryBlockIndex(index, query, options = {}) {
  const limit = Math.max(1, Math.min(20, Number(options.limit) || 3))
  const blocks = Array.isArray(index?.blocks) ? index.blocks : []
  if (blocks.length === 0) return []
  // 同一个索引对象会被多次查询；语料统计与文档分词不随 query 变化，缓存一次即可。
  let corpus = QUERY_CACHE.get(index)
  const signature = blocks.map((row) => `${row?.from ?? ''}:${row?.to ?? ''}:${String(row?.text ?? '').length}`).join('|')
  if (corpus === undefined || corpus.blocks !== blocks || corpus.length !== blocks.length || corpus.signature !== signature) {
    const docs = blocks.map((row) => {
      const tokens = tokenize(row.text)
      const tf = new Map()
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
      return { tf, len: tokens.length }
    })
    const dfMap = new Map()
    for (const doc of docs) {
      for (const term of doc.tf.keys()) dfMap.set(term, (dfMap.get(term) ?? 0) + 1)
    }
    const avgLen = docs.reduce((sum, doc) => sum + doc.len, 0) / docs.length || 1
    corpus = { blocks, length: blocks.length, signature, docs, dfMap, avgLen }
    QUERY_CACHE.set(index, corpus)
  }
  const { docs, dfMap, avgLen } = corpus
  const queryTokens = tokenize(query)
  if (queryTokens.length === 0) return []
  const minScore = Number(options.minScore) || 0
  const scored = []
  for (let i = 0; i < blocks.length; i += 1) {
    const value = score(queryTokens, docs[i], dfMap, blocks.length, avgLen)
    if (value <= minScore) continue
    scored.push({ from: blocks[i].from, to: blocks[i].to, score: value, text: blocks[i].text })
  }
  scored.sort((a, b) => b.score - a.score || a.from - b.from)
  return scored.slice(0, limit)
}

import { writeFileSync, renameSync, readFileSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { reportDir } from './report.js'
import { blockSpanOf } from './linear.js'

/**
 * side 索引的落点：按会话分文件（审计 F7）。
 * 原来所有会话共用一个 block-index.json，主会话和子代理谁后压缩谁覆盖，
 * jiyu_find 会把 B 会话的 seq 区间给到 A 会话，取回自然取不到。
 */
export function blockIndexPath(session = '') {
  const id = String(session ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 120)
  return path.join(reportDir(), id === '' ? 'block-index.json' : `block-index-${id}.json`)
}

/** 写索引；失败不抛（检索没有索引也能用别的路）。 */
export function saveBlockIndex(index, session = '') {
  try {
    const file = blockIndexPath(session)
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(index), 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** 读索引；没有或坏了都返回 null。 */
const INDEX_READ_CACHE = new Map()
const INDEX_READ_CACHE_MAX = 16

export function readBlockIndex(session = '') {
  try {
    const file = blockIndexPath(session)
    const stat = statSync(file)
    const cached = INDEX_READ_CACHE.get(file)
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.index
    }
    const raw = readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed?.blocks)) return null
    INDEX_READ_CACHE.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, index: parsed })
    if (INDEX_READ_CACHE.size > INDEX_READ_CACHE_MAX) {
      INDEX_READ_CACHE.delete(INDEX_READ_CACHE.keys().next().value)
    }
    return parsed
  } catch {
    return null
  }
}

/**
 * 按"上下文里真发出去的行"建索引。
 *
 * 为什么不按原始块建：合并后一条事件覆盖两块（约十条），而块级索引只认 5 条，
 * 命中后取回会只拿到一半——模型会以为自己读全了（主人 2026-12-09 指出）。
 * 所以索引的区间必须和上下文里的行完全一致。
 *
 * 正文优先用这些块的正文/摘要拼起来（覆盖合并前的全部内容），
 * 拼不出才退回那一行本身的文本。
 */
export function buildIndexFromEntries(entries, blocks, options = {}) {
  const cap = Number(options.cap) || BLOCK_TEXT_CAP
  const list = Array.isArray(blocks) ? blocks : []
  const rows = []
  const seen = new Set()
  // 块按 seq 有序时用二分只取覆盖区间的块；乱序输入保留原来的线性过滤。
  const ordered = list.every((block, i) => i === 0 || Number(list[i - 1]?.startSeq) <= Number(block?.startSeq))
  const lowerBound = (target) => {
    let lo = 0
    let hi = list.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (Number(list[mid]?.startSeq) < target) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  for (const entry of Array.isArray(entries) ? entries : []) {
    const text = String(entry?.text ?? '')
    const span = blockSpanOf(text)
    if (span === null) continue
    const from = span.start
    // 两行事实行只写了 startSeq 和 replySeq，blockSpanOf 会把 end 当成 replySeq+1。
    // 这里按真实块列表还原整块区间，否则索引命中后半段的词、给出的 seq 区间却漏掉后半段原文。
    const isFactRow = text.startsWith('『用户』')
    const exact = isFactRow ? list.filter((block) => Number(block?.startSeq) === from) : []
    const covering = ordered
      ? list.slice(lowerBound(from), lowerBound(span.end))
        .filter((block) => Number(block?.startSeq) >= from && Number(block?.startSeq) <= span.end - 1)
      : list.filter((block) => Number(block?.startSeq) >= from && Number(block?.startSeq) <= span.end - 1)
    const scope = exact.length > 0 ? exact : covering
    const to = isFactRow && scope.length > 0
      ? scope.reduce((max, block) => Math.max(max, Number(block?.endSeq) - 1), span.end - 1)
      : span.end - 1
    const key = `${from}-${to}`
    if (seen.has(key)) continue
    seen.add(key)
    const sourceBlocks = exact.length > 0 ? exact : covering
    // 按块均分上限：合并/宽区间行里如果让第一块吃光 2000 字，靠后的块在索引里就一个词都没有，
    // jiyu_find 对它们永远"没命中"（2026-12-09 审计 F8）。
    const share = sourceBlocks.length === 0 ? cap : Math.max(120, Math.floor(cap / sourceBlocks.length))
    const body = sourceBlocks
      .map((block) => (String(block?.summary ?? '') || String(block?.text ?? '')).slice(0, share))
      .filter((part) => part !== '')
      .join(' ')
    const rowText = (body !== '' ? body : text).slice(0, cap)
    rows.push({ from, to, text: rowText, source: body !== '' ? 'blocks' : 'line' })
  }
  return { version: INDEX_VERSION, at: new Date().toISOString(), blocks: rows }
}
