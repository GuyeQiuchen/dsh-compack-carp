/**
 * 新引擎 · 文本处理层（clean-room rewrite）
 *
 * 一切与文本有关的纯函数：去提醒标签、压单行、取首句、时间戳、
 * 工具结果/失败摘要、会话体量提醒。不持有状态，不依赖宿主。
 */
import { getLexicon, fillTemplate } from './lexicon.js'

export const SESSION_EVENT_LIMIT = 100_000
export const SESSION_WARN_AT = 60_000

const REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/g
const ERROR_HINT = /(error|fail|exception|traceback|denied|not found|错误|失败|异常|找不到|拒绝)/i
const CODE_FENCE = /```[\s\S]*?```/g
const MARKDOWN_MARKS = /[#>*`_~]/g
const RUN_OF_SPACES = /\s+/g
const SENTENCE_END = /(?<=[。！？!?])/

const asText = (value) => String(value ?? '')

/** 取 text 的前 budget 个码点，避免拆坏 emoji 等代理对。 */
function takeCodePoints(text, budget) {
  let out = ''
  let used = 0
  for (const ch of text) {
    if (used >= budget) break
    out += ch
    used += 1
  }
  return out
}

/** 压成一行：去代码围栏、Markdown 记号，压空白。 */
function flattenLine(value) {
  return asText(value)
    .replace(CODE_FENCE, ' ')
    .replace(MARKDOWN_MARKS, ' ')
    .replace(RUN_OF_SPACES, ' ')
    .trim()
}

function stripReminders(value) {
  return asText(value).replace(REMINDER_BLOCK, ' ').trim()
}

function short(value, maxChars) {
  const flat = flattenLine(value)
  const limit = Number(maxChars)
  if (!Number.isFinite(limit)) return flat
  if (limit <= 0) return ''
  const chars = [...flat]
  if (limit >= chars.length) return flat
  return `${takeCodePoints(flat, Math.max(0, Math.floor(limit) - 1))}…`
}

function firstSentence(value, maxChars = 80) {
  const flat = short(value, 400)
  if (!flat) return ''
  const cut = flat.split(SENTENCE_END)[0] ?? flat
  return short(cut.trim().length >= 8 ? cut : flat, maxChars)
}

/** 首句未截断的压平全文：与 firstSentence 同一句选取规则，用于事实行算「后 N 字已卸载」。 */
function sentenceSource(value) {
  const flat = flattenLine(value)
  if (!flat) return ''
  const cut = flat.split(SENTENCE_END)[0] ?? flat
  return String(cut.trim().length >= 8 ? cut : flat).trim()
}

function stamp(time) {
  const numeric = typeof time === 'number' && Number.isFinite(time) && time > 0
  if (!numeric) return ''
  const at = new Date(time)
  const pad = (part) => String(part).padStart(2, '0')
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** 逐行产出去掉首尾空白的非空行；不一次性 split 超大文本。 */
function* trimmedRows(text) {
  const raw = asText(text)
  let from = 0
  while (from <= raw.length) {
    let stop = raw.indexOf('\n', from)
    if (stop < 0) stop = raw.length
    const row = raw.slice(from, stop).trim()
    if (row !== '') yield row
    if (stop === raw.length) return
    from = stop + 1
  }
}

function digestParts(text) {
  let failureHead = ''
  let lastRow = ''
  for (const row of trimmedRows(text)) {
    lastRow = row
    if (failureHead === '' && ERROR_HINT.test(row)) failureHead = row
  }
  return { failureHead, lastRow }
}

function resultDigest(text, maxChars = 48) {
  const { failureHead, lastRow } = digestParts(text)
  if (lastRow === '') return ''
  const flat = (failureHead || lastRow).replace(RUN_OF_SPACES, ' ')
  const limit = Number(maxChars)
  if (!Number.isFinite(limit)) return flat
  if (limit <= 0) return ''
  const chars = [...flat]
  if (limit >= chars.length) return flat
  return `${takeCodePoints(flat, Math.max(0, Math.floor(limit) - 1))}…`
}

function compactFailure(text, cap = 36) {
  const { failureHead, lastRow } = digestParts(text)
  if (lastRow === '') return ''
  const lex = getLexicon()
  const headline = (failureHead || lastRow).replace(RUN_OF_SPACES, ' ')
  const whole = asText(text).replace(RUN_OF_SPACES, ' ')
  const kind = lex.failureTypes.find((name) => headline.includes(name))
  const located = /([\w.-]+\.(?:js|mjs|ts|py)):(\d+)/.exec(whole)
  const lower = headline.toLowerCase()
  const phraseHit = lex.failurePhrases.find((item) => lower.includes(item.needle))
  let phrase = phraseHit === undefined ? '' : phraseHit.label
  if (!phrase) {
    let rest = kind === undefined ? headline : (headline.split(kind)[1] ?? '')
    rest = rest
      .replace(/https?:\/\/\S+/g, '网址')
      .replace(/[\w./~-]*\/[\w./~-]+/g, '')
      .replace(/^[\s:：!\[-]*(?:ERR_[A-Z_]+)?[\]:]*/, '')
    phrase = [...rest
      .replace(RUN_OF_SPACES, ' ')
      .replace(/^[\s,;:：-]+|[\s,;:：-]+$/g, '')]
      .slice(0, 14)
      .join('')
  }
  const echoesType = kind === 'command not found' && phrase === '命令不存在'
  const fields = ['失败']
  if (kind !== undefined && !echoesType) fields.push(kind)
  if (phrase !== '') fields.push(phrase)
  if (located !== null) fields.push(`${located[1]}:${located[2]}`)
  const joined = fields.join(' · ')
  const limit = Number(cap)
  if (!Number.isFinite(limit)) return joined
  if (limit <= 0) return ''
  const chars = [...joined]
  return chars.length <= limit ? joined : `${chars.slice(0, Math.max(0, Math.floor(limit) - 1)).join('')}…`
}

function sessionAlert(maxSeq) {
  const count = Number(maxSeq ?? 0)
  if (!Number.isFinite(count) || count < SESSION_WARN_AT) return ''
  const left = Math.max(0, SESSION_EVENT_LIMIT - count)
  return fillTemplate(getLexicon().messages.sessionAlert, {
    count,
    limit: SESSION_EVENT_LIMIT,
    left,
  })
}

function unknownAlert(types) {
  if (types == null) return ''
  const size = types.size
  if (typeof size !== 'number' || size === 0) return ''
  const detail = [...types].map(([type, chars]) => `${type} ${chars} 字`).join('、')
  return fillTemplate(getLexicon().messages.unknownAlert, { detail })
}

export {
  stripReminders,
  flattenLine,
  short,
  firstSentence,
  sentenceSource,
  stamp,
  resultDigest,
  compactFailure,
  sessionAlert,
  unknownAlert,
}