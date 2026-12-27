/**
 * 新引擎 · 卡片层（clean-room rewrite）
 *
 * 识别真正的 HANDOFF 卡片（卡头必须在行首）、收集卡片正文、
 * 只改 age 的降级、以及统计渲染出的卡片张数。
 */

const HEADER = '[HANDOFF'
const CARD_PREFIX = '[HANDOFF v1 age='
// 兼容任意版本号的卡头：v1 / vN 的解析、扫描、降级、统计必须走同一套规则。
const CARD_START = /^\[HANDOFF v(\d+) age=(\d+)(?: from=seq (\d+)-(\d+))?\]/
const speakerRow = /^(?:(?:主人|我)：「|[UA] \d+：「)/
const replyRow = /^\s*↳/
const headerFields = /^\[HANDOFF v(\d+) age=(\d+)(?: from=seq (\d+)-(\d+))?\]/m

export {
  HEADER as HANDOFF_HEAD,
  CARD_PREFIX as CARD_HEAD,
  speakerRow as CARD_ROW_RE,
  replyRow as CARD_REPLY_RE,
}

const asText = (value) => String(value ?? '')

/** 读卡头元信息，不是卡片返回 null。 */
export function headerInfo(text) {
  const hit = headerFields.exec(asText(text))
  if (hit === null) return null
  return {
    version: Number(hit[1]),
    age: Number(hit[2]),
    from: hit[3] === undefined ? null : Number(hit[3]),
    to: hit[4] === undefined ? null : Number(hit[4]),
  }
}

function isFreshCard(text) {
  const info = headerInfo(text)
  return info !== null && info.age === 0
}

/**
 * 只动卡头 age（单调递增、封顶 3），正文逐行原样保留。
 * 不是卡片或 age 没变大 → null。
 */
export function raiseCardAge(text, wantedAge) {
  const info = headerInfo(text)
  if (info === null) return null
  const asked = Math.floor(Number(wantedAge) || 0)
  const next = Math.max(info.age, Math.min(3, Math.max(0, asked)))
  if (next <= info.age) return null
  const source = asText(text)
  const end = source.indexOf(']')
  const inline = end < 0 ? '' : source.slice(end + 1).split('\n')[0].trim()
  const rest = source.split('\n').slice(1).map((row) => row.trimEnd())
  if (inline !== '') rest.unshift(inline)
  const body = rest.filter((row) => row.trim() !== '')
  const range = info.from === null ? '' : ` from=seq ${info.from}-${info.to}`
  const label = `[HANDOFF v${info.version} age=${next}${range}]`
  return body.length === 0 ? label : `${label}\n${body.join('\n')}`
}

const isCardBody = (row) => speakerRow.test(row) || replyRow.test(row)
const isCardStart = (row) => CARD_START.test(row)

/** 扫出文本里行首起始的卡片；每张卡只吃自己的正文，按整卡去重。 */
export function scanCardsInText(text) {
  const rows = asText(text).split('\n')
  const found = []
  const known = new Set()
  let cursor = 0
  while (cursor < rows.length) {
    if (!isCardStart(rows[cursor])) {
      cursor += 1
      continue
    }
    const picked = [rows[cursor]]
    cursor += 1
    while (
      cursor < rows.length
      && !isCardStart(rows[cursor])
      && isCardBody(rows[cursor])
    ) {
      picked.push(rows[cursor])
      cursor += 1
    }
    const card = picked.join('\n')
    if (known.has(card)) continue
    known.add(card)
    found.push(card)
  }
  return found
}

/** 块的卡片来源：优先现成的 block.cards，否则从块正文里扫。 */
export function cardsOfBlock(block) {
  const preset = block?.cards
  if (Array.isArray(preset) && preset.length > 0) return preset
  return scanCardsInText(block?.text)
}

/** 块的第一张卡片（必须是真卡头）。 */
export function firstCardOf(block) {
  const lead = asText(cardsOfBlock(block)[0])
  return headerInfo(lead) !== null ? lead : ''
}

/** 块的第一张未降级卡片。 */
export function freshCardOf(block) {
  for (const item of cardsOfBlock(block)) {
    const card = asText(item)
    if (headerInfo(card) === null) continue
    if (isFreshCard(card)) return card
  }
  return ''
}

/** 有实际内容的卡片（附在事实行/关键词行末尾）。 */
export function nonEmptyCards(block) {
  return cardsOfBlock(block).filter((item) => asText(item).trim() !== '')
}

/** 统计投影结果里真正渲染出的卡片张数（按卡头去重）。 */
function tallyCards(entries) {
  const heads = new Set()
  let rendered = 0
  let aged = 0
  const list = Array.isArray(entries) ? entries : []
  for (const entry of list) {
    const value = asText(entry?.text)
    if (!value.includes(HEADER)) continue
    for (const card of scanCardsInText(value)) {
      const firstRow = card.slice(0, card.indexOf('\n') === -1 ? card.length : card.indexOf('\n'))
      const info = headerInfo(firstRow)
      if (info === null) continue
      if (heads.has(firstRow)) continue
      heads.add(firstRow)
      rendered += 1
      if (info.age >= 1) aged += 1
    }
  }
  return { total: rendered, aged }
}

export { tallyCards as countCardsInEntries }