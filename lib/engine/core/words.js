/**
 * 新引擎 · 关键词层（clean-room rewrite）
 *
 * 词典切词（jieba 常用词表 zh-words.txt.br，懒加载）→ 关键词候选打分；
 * 另含块级关键词（摘要/继承词/标题/原话/首句加权）与话题标题裁切。
 */
import { readFileSync as readBytes } from 'node:fs'
import { join as joinPath } from 'node:path'
import { brotliDecompressSync as unzip } from 'node:zlib'
import { getLexicon } from './lexicon.js'

let cachedFreq = null

/** 词典：word → 0..9 的常见度桶；读不到时给空表（走 n-gram 退化）。 */
export function loadWordFreqs() {
  if (cachedFreq !== null) return cachedFreq
  const table = new Map()
  try {
    const target = joinPath(import.meta.dirname, '..', '..', 'data', 'zh-words.txt.br')
    const plain = unzip(readBytes(target)).toString('utf8')
    for (const row of plain.split('\n')) {
      if (row.length < 3) continue
      const rank = Number(row.slice(-1))
      if (Number.isFinite(rank)) table.set(row.slice(0, -1), rank)
    }
  } catch {
    // 词典缺失不影响投影：空表触发退化切词。
  }
  cachedFreq = table
  return cachedFreq
}

/** 无词典时的 2–4 字滑窗：频次 ≥2 的串里去掉被更长串覆盖的子串。 */
function fallbackNgrams(text, breakers) {
  const tallies = new Map()
  const units = String(text ?? '').match(/[\u4e00-\u9fff]{2,}/g) ?? []
  const crossed = (piece) => {
    for (const ch of piece) {
      if (breakers.has(ch)) return true
    }
    return false
  }
  for (const unit of units) {
    for (let width = 2; width <= 4; width += 1) {
      for (let at = 0; at + width <= unit.length; at += 1) {
        const piece = unit.slice(at, at + width)
        if (crossed(piece)) continue
        tallies.set(piece, (tallies.get(piece) ?? 0) + 1)
      }
    }
  }
  const empty = () => ({ words: [], unknown: new Set() })
  if (tallies.size === 0) return empty()
  const repeated = [...tallies].filter((pair) => pair[1] >= 2)
  if (repeated.length === 0) {
    const pairs = [...tallies.keys()].filter((word) => [...word].length === 2)
    return { words: pairs, unknown: new Set(pairs) }
  }
  const covered = new Map()
  for (const [long, times] of repeated) {
    for (let width = 2; width < long.length; width += 1) {
      for (let at = 0; at + width <= long.length; at += 1) {
        const inner = long.slice(at, at + width)
        if ((covered.get(inner) ?? 0) < times) covered.set(inner, times)
      }
    }
  }
  const kept = repeated
    .filter(([word, times]) => (covered.get(word) ?? 0) < times)
    .map((pair) => pair[0])
  return { words: kept, unknown: new Set(kept) }
}

/** 从 pos 开始找词典里最长的 2–4 字词。 */
function longestHit(run, pos, freq) {
  for (let width = Math.min(4, run.length - pos); width >= 2; width -= 1) {
    const piece = run.slice(pos, pos + width)
    if (freq.has(piece)) return piece
  }
  return ''
}

/** 切词：长词优先；未登录的连续两字合成词；过滤停用词。 */
let breakerSet = null
let stopSet = null
function segmentChinese(text, freq) {
  const lex = getLexicon()
  if (breakerSet === null) {
    breakerSet = new Set(lex.boundaryChars)
    stopSet = new Set(lex.topicStop)
  }
  const breakers = breakerSet
  const stops = stopSet
  if (freq.size === 0) return fallbackNgrams(text, breakers)
  const kept = []
  const unknowns = new Set()
  const runs = String(text ?? '').match(/[\u4e00-\u9fff]+/g)
  if (runs === null) return { words: [], unknown: unknowns }
  for (const unit of runs) {
    let pos = 0
    let pending = ''
    const flushPending = () => {
      const chars = [...pending]
      if (chars.length === 2 && !chars.some((ch) => breakers.has(ch))) {
        kept.push(pending)
        unknowns.add(pending)
      }
      pending = ''
    }
    while (pos < unit.length) {
      const word = longestHit(unit, pos, freq)
      if (word === '') {
        const ch = unit[pos]
        pos += 1
        if (breakers.has(ch)) flushPending()
        else pending += ch
        continue
      }
      flushPending()
      kept.push(word)
      pos += word.length
    }
    flushPending()
  }
  return { words: kept.filter((word) => !stops.has(word)), unknown: unknowns }
}

/** 中文关键词候选：次数 × 稀有度 × 长词加成，降序取前 max 个。 */
function chineseKeywords(text, max = 8, freq = loadWordFreqs()) {
  const { words } = segmentChinese(text, freq)
  const occurrences = new Map()
  for (const token of words) occurrences.set(token, (occurrences.get(token) ?? 0) + 1)
  const scored = []
  for (const [word, times] of occurrences) {
    const bucket = freq.get(word)
    const rarity = bucket === undefined ? 1.6 : 1 + (9 - bucket) / 9
    const lengthBoost = [...word].length >= 3 ? 1.2 : 1
    scored.push({ word, score: times * rarity * lengthBoost })
  }
  scored.sort((a, b) => b.score - a.score || (a.word < b.word ? -1 : 1))
  return scored.slice(0, Math.max(0, max)).map((item) => item.word)
}

/** 混合关键词：十六进制、版本号、区间、英文词、中文词一起打分。 */
let enStopSet = null
function collectKeywords(text, max = 8) {
  const weights = new Map()
  const put = (token, weight) => {
    if (token === '') return
    weights.set(token, (weights.get(token) ?? 0) + weight)
  }
  const body = String(text ?? '')
  const lex = getLexicon()
  if (enStopSet === null) enStopSet = new Set(lex.enStop)
  const enStops = enStopSet
  for (const hit of body.matchAll(/0x[0-9a-f]{2,6}/gi)) put(hit[0].toLowerCase(), 4)
  for (const hit of body.matchAll(/\d+(?:[.．]\d+)+/g)) put(hit[0].replace(/．/g, '.'), 3)
  for (const hit of body.matchAll(/\d{1,2}\s*[-~—至]\s*\d{1,2}/g)) put(hit[0].replace(/\s+/g, ''), 3)
  for (const hit of body.matchAll(/[A-Za-z][A-Za-z0-9_.\-]{2,}/g)) {
    const token = hit[0].toLowerCase()
    if (enStops.has(token) || token.length > 24) continue
    put(token, 2)
  }
  for (const token of chineseKeywords(body, max * 2)) put(token, 3)
  const rows = [...weights].map(([word, weight]) => ({ word, weight }))
  rows.sort((a, b) =>
    Number(/^[0-9]/.test(a.word)) - Number(/^[0-9]/.test(b.word))
    || b.weight - a.weight
    || (a.word < b.word ? -1 : 1))
  return rows.slice(0, Math.max(0, max)).map((item) => item.word)
}

const memo = new WeakMap()

/**
 * 块关键词（带缓存）。
 * 打分与 max 无关（各来源固定取 12/8/12/8 个再排序），所以整张排序表只算一次，
 * 不同的 max（6 / 10 / …）只是切片——原来按 max 分桶缓存，同一块会被完整重算两三遍。
 * 块后续可能被挂上 summary（index.js 的摘要回填），缓存必须按参与打分的字段校验失效。
 */
function keywordsOfBlock(block, max = 6) {
  const signature = [
    String(block?.summary ?? ''),
    Array.isArray(block?.carriedKeywords) ? block.carriedKeywords.join('\u0001') : '',
    String(block?.title ?? ''),
    Array.isArray(block?.quotes) ? block.quotes.join('\u0001') : '',
    String(block?.opening || block?.ending || ''),
  ].join('\u0002')
  let cached = memo.get(block)
  if (cached === undefined || cached.signature !== signature) {
    cached = { signature, ranked: scoreKeywordsOfBlock(block) }
    memo.set(block, cached)
  }
  const ranked = cached.ranked
  const limit = Math.max(0, Number(max) || 0)
  return limit >= ranked.length ? [...ranked] : ranked.slice(0, limit)
}

/** 块的各来源加权打分：摘要 9 / 继承词 12 / 标题 5 / 原话 3 / 首句 1。 */
function scoreKeywordsOfBlock(block) {
  const weights = new Map()
  const feed = (tokens, weight) => {
    for (const token of tokens) weights.set(token, (weights.get(token) ?? 0) + weight)
  }
  const digest = String(block?.summary ?? '')
  if (digest !== '') feed(collectKeywords(digest, 12), 9)
  if (Array.isArray(block?.carriedKeywords) && block.carriedKeywords.length > 0) {
    feed(block.carriedKeywords, 12)
  }
  feed(collectKeywords(String(block?.title ?? ''), 8), 5)
  feed(collectKeywords((block?.quotes ?? []).join(' '), 12), 3)
  // 空串要落到收尾：没带起手的块（或合并块）不能把收尾也漏掉。
  feed(collectKeywords(String(block?.opening || block?.ending || ''), 8), 1)

  const weightClass = (token) => {
    if (/[0-9]/.test(token) && /^[0-9][0-9:.\-–~/%]*$/.test(token)) return 2
    if (/[A-Za-z]/.test(token) || /[/\\.]/.test(token)) return 1
    return 0
  }
  const all = [...weights.keys()]
  const dropped = new Set()
  for (const token of all) {
    if (!/^[0-9]+[-–~][0-9]{1,2}$/.test(token)) continue
    for (const other of all) {
      if (other !== token && other.startsWith(token) && other.length > token.length) {
        dropped.add(token)
        break
      }
    }
  }
  const rows = []
  for (const [token, weight] of weights) {
    if (dropped.has(token)) continue
    rows.push({ token, weight, class: weightClass(token) })
  }
  rows.sort((a, b) =>
    b.class - a.class
    || b.weight - a.weight
    || (a.token < b.token ? -1 : 1))
  return rows.map((item) => item.token)
}

/** 关键词行的话题：先断在第一个标点，超过 18 字再截（不切英文/版本号）。 */
function clipTopic(title) {
  const flat = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  const firstClause = flat.split(/[，。？！；、,?!;]/)[0]
  const head = firstClause.length >= 4 ? firstClause : flat
  const chars = [...head]
  if (chars.length < 19) return head
  let edge = 18
  while (edge < chars.length && /[A-Za-z0-9.\-_]/.test(chars[edge])) edge += 1
  return `${chars.slice(0, edge).join('')}…`
}

export {
  chineseKeywords,
  collectKeywords as extractKeywords,
  keywordsOfBlock as blockKeywords,
  clipTopic as topicOfTitle,
}