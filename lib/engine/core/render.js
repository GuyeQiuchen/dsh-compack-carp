/**
 * 新引擎 · 渲染层（clean-room rewrite）
 *
 * 事实行、关键词行、成本封顶、关键词索引行的生成与解析。
 */
import { stamp, short } from './text.js'
import { topicOfTitle, extractKeywords } from './words.js'
import { nonEmptyCards, raiseCardAge, HANDOFF_HEAD } from './cards.js'

const FAR_SHARE = 0.15
const FACT_CAP_DEFAULT = 140
const KEYWORD_CAP_DEFAULT = 24
const FAR_MIN_CHARS = 20
const INDEX_WORD_LIMIT = 24

export {
  FAR_SHARE as DEFAULT_FAR_SHARE,
  FACT_CAP_DEFAULT as DEFAULT_FACT_CAP,
  KEYWORD_CAP_DEFAULT as DEFAULT_KEYWORD_CAP,
  FAR_MIN_CHARS as MIN_FAR_LINE,
  INDEX_WORD_LIMIT as INDEX_LIMIT,
}

/** 按码点截到 limit 字，省略号占一格。 */
function cutCodePoints(input, limit) {
  const chars = [...String(input ?? '')]
  if (limit >= chars.length) return chars.join('')
  return `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`
}

/** 关键词行词位预算：有摘要跟合并回合数走，否则固定 2。 */
function keywordQuota(block) {
  const memberCount = Array.isArray(block?.members) ? block.members.length : 0
  const rounds = Math.max(memberCount, Number(block?.merges ?? 0) + 1)
  if (String(block?.summary ?? '') === '') return 2
  return Math.max(2, Math.min(12, rounds))
}

/** 事实行：『用户』… seq a / ↑『助手』… seq b，卡片附后。 */
function factLine(block, options = {}) {
  void options
  const askSeq = Number(block?.startSeq ?? 0)
  // replySeq 缺失或为 0（只说了话、没有回话的块，或没带 replySeq 的合并块）时退回下一格，
  // 不能把 `seq 0` 写进上下文——0.3 起 seq 从 0 编号，读者会当成真有一条助手消息在 0。
  const rawTell = Number(block?.replySeq)
  const tellSeq = Number.isFinite(rawTell) && rawTell > askSeq ? rawTell : askSeq + 1
  const ask = cutCodePoints(String(block?.title ?? '').trim(), 40)
  // 合并块可能只有收尾没有起手（组里第一块没人回话）：空串要落到 ending，不能用 ?? 判空。
  const answer = cutCodePoints(String(block?.opening || block?.ending || '').trim(), 80)
  const rows = [
    `『用户』${ask === '' ? '（无）' : ask} seq ${askSeq}`,
    `  ↑『助手』${answer === '' ? '（无）' : answer} seq ${tellSeq}`,
  ]
  for (const card of nonEmptyCards(block)) rows.push(raiseCardAge(card, 1) ?? card)
  return rows.join('\n')
}

/** 关键词行：行头 + 话题 + 词位（软词优先、硬词补位），卡片附在末尾。 */
function keywordLine(block, words) {
  const clock = stamp(block.time)
  const span = `${block.startSeq}-${block.endSeq - 1}`
  const head = clock === '' ? `[块 seq ${span}]` : `[块 seq ${span} · ${clock}]`
  const fromSummary = String(block?.summary ?? '')
  const topic = fromSummary !== '' ? short(fromSummary, 24) : topicOfTitle(block?.title)
  const pool = Array.isArray(words) ? words : []
  const hard = (token) => /[0-9A-Za-z]/.test(token)
  const ordered = [...pool.filter((token) => !hard(token)), ...pool.filter(hard)]
  const picked = ordered.slice(0, keywordQuota(block))
  const topicZone = picked.length === 0 ? '' : ` 词：${picked.join(' ')}`
  const body = topic === '' ? `${head} 词：${picked.join(' ')}` : `${head} 「${topic}」${topicZone}`
  const cards = nonEmptyCards(block)
  if (cards.length === 0) return body
  return [body, ...cards.map((card) => raiseCardAge(card, 2) ?? card)].join('\n')
}

/** 摘要事件行。 */
function summaryLineText(startSeq, endSeq, said) {
  return `[块 seq ${Number(startSeq)}-${Number(endSeq)}] · ${String(said ?? '').trim()}`
}

/** 摘要事件行超长时的安全截断（按码点）。 */
function clipSummaryLine(line, max) {
  const chars = [...String(line ?? '')]
  if (chars.length > max) return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
  return chars.join('')
}

/**
 * 把一行裁进 token 上限：按 estimate 自己的刻度二分。
 * 卡片行整个豁免；附在正文后的卡片不参与裁剪；cap<=0 不裁。
 */
function capLine(input, cap, meter) {
  const source = String(input ?? '')
  if (source.slice(0, HANDOFF_HEAD.length) === HANDOFF_HEAD) return source
  if (!(cap > 0)) return input
  const splitAt = source.indexOf(`\n${HANDOFF_HEAD}`)
  if (splitAt >= 0) {
    const main = source.slice(0, splitAt)
    const appended = source.slice(splitAt + 1)
    const keptMain = meter(main) <= cap ? main : capLine(main, cap, meter)
    return `${keptMain}\n${appended}`
  }
  if (meter(source) <= cap) return source
  let ok = 0
  let ceiling = source.length
  while (ok < ceiling) {
    const probe = (ok + ceiling + 1) >> 1
    if (meter(source.slice(0, probe)) <= cap - 1) ok = probe
    else ceiling = probe - 1
  }
  return `${source.slice(0, Math.max(0, ok - 1))}…`
}

/** 全局关键词索引：按出现块数降序取前 limit 个词，每词最多 3 段区间。 */
function buildIndexLine(indexMap, limit = INDEX_WORD_LIMIT) {
  const rows = []
  for (const [word, ranges] of indexMap) {
    if (!Array.isArray(ranges) || ranges.length === 0) continue
    rows.push({ word, ranges })
  }
  if (rows.length === 0) return null
  rows.sort((a, b) => b.ranges.length - a.ranges.length || (a.word < b.word ? -1 : 1))
  const top = rows.slice(0, limit)
  const body = top.map(({ word, ranges }) => {
    const marks = ranges.slice(0, 3).map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`))
    return `${word}→${marks.join(',')}`
  }).join('; ')
  return {
    seq: top[0].ranges[0][0],
    text: `[关键词索引] ${body}`,
    kind: 'note',
    words: top.length,
  }
}

/** 解析索引行 → [{ word, ranges }]。 */
function parseIndex(text) {
  const raw = String(text ?? '')
  const body = raw.replace(/^\[关键词索引\]\s*/, '')
  const rows = []
  const parts = body.split(';')
  for (const part of parts) {
    const pieces = part.split('→')
    if (pieces[0] === undefined || pieces[1] === undefined) continue
    const ranges = []
    for (const token of pieces[1].split(',')) {
      const bounds = token.split('-')
      const from = Number(bounds[0])
      const to = bounds.length > 1 ? Number(bounds[1]) : from
      if (Number.isFinite(from) && Number.isFinite(to)) ranges.push([from, to])
    }
    rows.push({ word: pieces[0].trim(), ranges })
  }
  return rows
}

/** 用查询词去索引行里找命中项。 */
function matchIndex(indexText, query, limit = 5) {
  const rows = parseIndex(indexText)
  const hits = []
  const keys = extractKeywords(query, limit)
  for (const word of keys) {
    const row = rows.find((item) => item.word === word)
    if (row !== undefined) hits.push(row)
  }
  return hits
}

export {
  factLine,
  keywordLine,
  capLine,
  summaryLineText,
  clipSummaryLine,
  buildIndexLine,
  parseIndex,
  matchIndex,
}