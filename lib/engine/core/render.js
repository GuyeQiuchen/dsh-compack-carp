/**
 * 新引擎 · 渲染层（clean-room rewrite）
 *
 * 事实行、关键词行、成本封顶、关键词索引行的生成与解析。
 */
import { stamp, short } from './text.js'
import { topicOfTitle, extractKeywords } from './words.js'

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

/** 截断注记：标明省略号后面卸载了多少字，保持行尾 ` seq N` 指针不变。 */
function unloadNote(omitted) {
  return `…『后 ${omitted} 字已卸载』`
}

/** 单行事实的渲染规格：按码点计字，「后 N 字」= 原文总码点数 − 本次实留码点数。 */
function rowSpec(prefix, source, seq, charCap) {
  const clean = String(source ?? '').trim()
  const chars = [...clean]
  const total = chars.length
  const limit = Number(charCap)
  const maxK = Math.min(total, Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : total)
  const tail = ` seq ${seq}`
  const emptyRow = `${prefix}（无）${tail}`
  return {
    total,
    maxK,
    render(kept) {
      if (total === 0) return emptyRow
      const k = Math.max(0, Math.min(Math.floor(kept), maxK))
      const body = k >= total ? clean : `${chars.slice(0, k).join('')}${unloadNote(total - k)}`
      return `${prefix}${body}${tail}`
    },
  }
}

/**
 * 事实行：『用户』…『后 N 字已卸载』 seq a / ↑『助手』…『后 N 字已卸载』 seq b。
 * - 未截断（不超过 40/80 字预览且未超 factCap）时不加省略号和卸载标记；
 * - options.cap / options.meter 给定 token 预算时逐行收字，行头、卸载标记和 ` seq N` 指针都不被切掉。
 */
function factLine(block, options = {}) {
  const askSeq = Number(block?.startSeq ?? 0)
  // replySeq 缺失或为 0（只说了话、没有回话的块，或没带 replySeq 的合并块）时退回下一格，
  // 不能把 `seq 0` 写进上下文——0.3 起 seq 从 0 编号，读者会当成真有一条助手消息在 0。
  const rawTell = Number(block?.replySeq)
  const tellSeq = Number.isFinite(rawTell) && rawTell > askSeq ? rawTell : askSeq + 1

  // 优先用建块时保存的未截断压平文本，才能算出真实省略字数（block.title 已被 short 截成 39+…，看不出原长）。
  const titleFlat = typeof block?.titleFlat === 'string' ? block.titleFlat.trim() : ''
  const askSource = titleFlat !== '' ? titleFlat : String(block?.title ?? '').trim()
  const openingFlat = typeof block?.openingFlat === 'string' ? block.openingFlat.trim() : ''
  const openingPlain = String(block?.opening ?? '').trim()
  // 合并块可能只有收尾没有起手：opening 为空时落到 ending，不能用 ?? 判空。
  const endingFlat = typeof block?.endingFlat === 'string' ? block.endingFlat.trim() : ''
  const answerSource = openingFlat !== '' || openingPlain !== ''
    ? (openingFlat !== '' ? openingFlat : openingPlain)
    : (endingFlat !== '' ? endingFlat : String(block?.ending ?? '').trim())

  const askRow = rowSpec('『用户』', askSource, askSeq, options.titleChars ?? 40)
  const answerRow = rowSpec('  ↑『助手』', answerSource, tellSeq, options.answerChars ?? 80)

  const cap = Number(options.cap ?? 0)
  const meter = options.meter
  if (!(cap > 0) || typeof meter !== 'function') {
    return `${askRow.render(askRow.maxK)}\n${answerRow.render(answerRow.maxK)}`
  }

  const full = `${askRow.render(askRow.maxK)}\n${answerRow.render(answerRow.maxK)}`
  if (meter(full) <= cap) return full

  const fitKept = (row, budget) => {
    if (row.total === 0) return 0
    let lo = 0
    let hi = row.maxK
    let best = 0
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (meter(row.render(mid)) <= budget) {
        best = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    // meter 在省略数字位数跳变（如 100→99）时非严格单调，前后小窗口复核一遍。
    for (let k = Math.max(0, best - 2); k <= Math.min(row.maxK, best + 3); k += 1) {
      if (meter(row.render(k)) <= budget) best = Math.max(best, k)
    }
    while (best > 0 && meter(row.render(best)) > budget) best -= 1
    return best
  }

  let kAsk = fitKept(askRow, Math.floor(cap / 2))
  let kAnswer = fitKept(answerRow, Math.max(0, cap - meter(askRow.render(kAsk))))
  // 一行没用完的预算分给另一行，最后统一验总预算。
  if (meter(askRow.render(kAsk)) + meter(answerRow.render(kAnswer)) < cap) {
    kAsk = fitKept(askRow, cap - meter(answerRow.render(kAnswer)))
  }

  let lineAsk = askRow.render(kAsk)
  let lineAnswer = answerRow.render(kAnswer)
  let guard = 0
  while (meter(`${lineAsk}\n${lineAnswer}`) > cap && (kAsk > 0 || kAnswer > 0) && guard < 200) {
    guard += 1
    if (kAsk >= kAnswer && kAsk > 0) kAsk -= 1
    else if (kAnswer > 0) kAnswer -= 1
    else kAsk -= 1
    lineAsk = askRow.render(kAsk)
    lineAnswer = answerRow.render(kAnswer)
  }
  return `${lineAsk}\n${lineAnswer}`
}

/** 关键词行：行头 + 话题 + 词位（软词优先、硬词补位）。 */
function keywordLine(block, words) {
  const clock = stamp(block.time)
  const span = `${block.startSeq}-${block.endSeq - 1}`
  const head = clock === '' ? `[块 seq ${span}]` : `[块 seq ${span} · ${clock}]`
  const topic = topicOfTitle(block?.title)
  const pool = Array.isArray(words) ? words : []
  const hard = (token) => /[0-9A-Za-z]/.test(token)
  const ordered = [...pool.filter((token) => !hard(token)), ...pool.filter(hard)]
  const picked = ordered.slice(0, 2)
  const topicZone = picked.length === 0 ? '' : ` 词：${picked.join(' ')}`
  const body = topic === '' ? `${head} 词：${picked.join(' ')}` : `${head} 「${topic}」${topicZone}`
  return body
}

/**
 * 把一行裁进 token 上限：按 estimate 自己的刻度二分；cap<=0 不裁。
 */
function capLine(input, cap, meter) {
  const source = String(input ?? '')
  if (!(cap > 0)) return input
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
  buildIndexLine,
  parseIndex,
  matchIndex,
}