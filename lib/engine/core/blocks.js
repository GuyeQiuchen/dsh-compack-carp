/**
 * 新引擎 · 块层（clean-room rewrite）
 *
 * 节点切块、事实组合并、检查点继承行解析、seq 区间识别、分档判定。
 */
import { stripReminders, short, firstSentence } from './text.js'
import { scanCardsInText, freshCardOf, HANDOFF_HEAD, CARD_ROW_RE, CARD_REPLY_RE } from './cards.js'
import { blockKeywords } from './words.js'

const SEGMENT_BREAK = /^\[(?:user|assistant|tool|system)\]$/
const POINTER_ONLY = /^\s*原文按 seq 取回\s*$/
const AFFINITY_NEEDED = 2

const isObject = (value) => value !== null && typeof value !== 'undefined'

/** 新块的后半段空字段（每次新建，避免共享数组被后续 push 污染）。 */
const blankTail = () => ({ tools: [], files: [], notes: [], text: '', parts: [''], cards: [] })

const newDraft = (item, opens, humanText, titleCap) => ({
  startSeq: Number(item.seq),
  endSeq: Number(item.seq) + 1,
  time: item.time,
  title: opens ? short(humanText, titleCap) : '',
  count: 0,
  quotes: [],
  opening: '',
  replySeq: 0,
  ending: '',
  ...blankTail(),
})

/** 节点流 → 话题块：真人发言开新块，其余并入当前块。 */
function splitIntoBlocks(nodes, options = {}) {
  const titleCap = options.titleChars ?? 40
  const quoteCap = options.maxQuotes ?? 3
  const finished = []
  let draft = null
  const close = () => {
    const { parts, ...fields } = draft
    fields.text = parts.join('\n')
    finished.push(fields)
    draft = null
  }
  for (const item of nodes) {
    if (item.carryOnly === true) continue
    const humanText = item.role === 'user' ? stripReminders(item.text) : ''
    const opens = item.role === 'user' && humanText !== ''
    if (draft === null || opens) {
      if (draft !== null) close()
      draft = newDraft(item, opens, humanText, titleCap)
    }
    const seq = Number(item.seq)
    draft.endSeq = seq + 1
    draft.count += 1
    const body = String(item.text ?? '')
    if (item.cardSource === 'checkpoint' && body !== '') {
      draft.checkpointCard = true
      draft.cards.push(...scanCardsInText(body))
    }
    draft.parts.push(body)
    if (opens) {
      const quote = short(humanText, 60)
      if (quote !== '' && draft.quotes.length < quoteCap) draft.quotes.push(quote)
    } else if (item.role === 'assistant' && body !== '') {
      draft.ending = short(body, 80)
      if (draft.opening === '') {
        draft.opening = firstSentence(body, 80)
        draft.replySeq = seq
      }
    }
    const toolName = String(item.tool ?? '').trim()
    if (toolName !== '' && draft.tools.length < 4 && !draft.tools.includes(toolName)) {
      draft.tools.push(toolName)
    }
    const noteText = String(item.note ?? '').trim()
    if (noteText !== '' && draft.notes.length < 3 && !draft.notes.includes(noteText)) {
      draft.notes.push(noteText)
    }
  }
  if (draft !== null) close()
  return finished
}

/** 连续新块按 width 合并；继承块 / 检查点卡块独占一组。 */
function batchFactBlocks(blocks, widthInput) {
  const source = Array.isArray(blocks) ? blocks : []
  const width = Math.max(1, Math.floor(Number(widthInput) || 1))
  if (width === 1) return source
  const out = []
  let cursor = 0
  const pinned = (block) => block?.carried !== undefined || block?.checkpointCard === true
  while (cursor < source.length) {
    if (pinned(source[cursor])) {
      out.push(source[cursor])
      cursor += 1
      continue
    }
    const batch = []
    while (cursor < source.length && batch.length < width && !pinned(source[cursor])) {
      batch.push(source[cursor])
      cursor += 1
    }
    if (batch.length === 1) {
      out.push(batch[0])
      continue
    }
    const first = batch[0]
    const tail = batch[batch.length - 1]
    // 事实行是「用户（起手块标题）+ 助手（回话）」：起手/回复的出处取组里第一块有 opening 的；
    // 整组都没 opening 时才落到收尾，并把 replySeq 一起换成真正说那句话的那块——
    // 否则五合一后回话会写成「（无） seq 0」。
    const spoken = batch.find((item) => String(item.opening ?? '').trim() !== '')
    const opening = spoken === undefined ? '' : String(spoken.opening ?? '')
    let replySeq = first.replySeq
    if (spoken !== undefined) replySeq = spoken.replySeq
    else if (String(tail.ending ?? '').trim() !== '') replySeq = tail.replySeq
    out.push({
      ...first,
      endSeq: tail.endSeq,
      opening,
      replySeq,
      ending: String(tail.ending ?? ''),
      tools: [...new Set(batch.flatMap((item) => item.tools ?? []))].slice(0, 4),
      notes: batch.flatMap((item) => item.notes ?? []).slice(-2),
      cards: batch.flatMap((item) => item.cards ?? []),
      text: batch.map((item) => String(item.text ?? '')).join('\n'),
      parts: batch.map((item) => String(item.text ?? '')),
      members: batch,
      grouped: batch.length,
    })
  }
  return out
}

/** 行头里写的 seq 范围（左闭右开）；认不出返回 null。 */
function spanFromHeader(value) {
  const source = String(value ?? '')
  const byBlock = /^\[块 seq (\d+)(?:-(\d+))?(?!\d)/.exec(source)
  if (byBlock !== null) {
    const beginAt = Number(byBlock[1])
    const finishAt = Number(byBlock[2] ?? byBlock[1]) + 1
    return { start: beginAt, end: finishAt }
  }
  const twoRow = /^『用户』[^\n]* seq (\d+)\n\s*↑『助手』[^\n]* seq (\d+)/.exec(source)
  if (twoRow !== null) {
    return { start: Number(twoRow[1]), end: Number(twoRow[2]) + 1 }
  }
  const onlyUser = /^『用户』[^\n]* seq (\d+)/.exec(source)
  if (onlyUser !== null) return { start: Number(onlyUser[1]), end: Number(onlyUser[1]) + 1 }
  return null
}

/** 从检查点解析出来的块才有可沿用的原行。 */
function reusableBlockLine(block) {
  if (!isObject(block)) return ''
  const line = String(block.text ?? '')
  if (line.startsWith('『用户』')) return line
  if (!line.startsWith('[块 seq ')) return ''
  // 继承的关键词行会沿用上一轮原行；旧检查点里已叠出的引号要在这里收成一层，
  // 否则会绕过关键词解析分支，每压缩一次仍原样把旧串带下去。
  return line.replace(/^(\[块 seq [^\]]+\][ \t]*)「+/, '$1「')
}

/** 收集检查点里的「一行一块」小组；遇到角色分隔行就收工。 */
function collectCarriedGroups(rows) {
  const groups = []
  let group = null
  for (const original of rows) {
    const row = original.trim()
    if (SEGMENT_BREAK.test(row)) break
    if (row.startsWith('[块 seq ') || row.startsWith('『用户』')) {
      if (group !== null) groups.push(group)
      group = [row]
      continue
    }
    if (group === null) continue
    if (row === '') continue
    if (row.startsWith('↑『助手』')) {
      group.push(original.replace(/\s+$/u, ''))
      continue
    }
    if (row.startsWith(HANDOFF_HEAD) || CARD_ROW_RE.test(row) || CARD_REPLY_RE.test(row)) {
      group.push(row)
      continue
    }
    groups.push(group)
    group = null
  }
  if (group !== null) groups.push(group)
  return groups
}

/** 单个继承行组 → 块；无效行返回 null。 */
function parseCarriedGroup(group, maskedRanges) {
  const joined = group.join('\n')
  const span = spanFromHeader(joined)
  if (span === null) return null
  for (const range of maskedRanges) {
    if (span.start >= Number(range.start) && span.start <= Number(range.end)) return null
  }
  if (joined.startsWith('『用户』')) {
    const speaker = /^『用户』(.*?) seq (\d+)$/m.exec(joined)?.[1] ?? ''
    const reply = /↑『助手』(.*?) seq (\d+)$/m.exec(joined)?.[1] ?? ''
    if (speaker.trim() === '') return null
    const { start, end } = span
    return {
      startSeq: start,
      endSeq: end,
      tier: 1,
      title: speaker,
      opening: reply,
      ending: '',
      replySeq: end - 1,
      carried: 1,
      notes: [],
      tools: [],
      cards: scanCardsInText(joined),
      text: joined,
    }
  }
  const firstRow = /^\[块 seq (\d+)(?:-(\d+))?\](.*)$/.exec(group[0])
  if (firstRow === null) return null
  const rowBody = firstRow[3]
  if (rowBody.includes('【界桩】')) {
    return {
      startSeq: span.start,
      endSeq: span.end,
      title: '界桩',
      opening: '',
      ending: '',
      carried: 1,
      boundary: true,
      notes: [],
      tools: [],
      cards: scanCardsInText(joined),
      text: joined,
      time: '',
    }
  }
  if (POINTER_ONLY.test(rowBody)) return null
  const isKeyword = !/^\s*·/.test(rowBody) && (/(?:^|\s)词：/.test(rowBody) || /^\s*「/.test(rowBody))
  const isLegacyFact = /(?:^|\s)动过\s|起手「|收尾「|原文按 seq 取回/.test(rowBody)
  const topic = isKeyword || isLegacyFact ? (/「+([^」\r\n]*)」?/.exec(rowBody)?.[1] ?? '') : ''
  const opening = isLegacyFact ? (/起手「([^」]*)」/.exec(rowBody)?.[1] ?? '') : ''
  const ending = isLegacyFact ? (/收尾「([^」]*)」/.exec(rowBody)?.[1] ?? '') : ''
  const summary = !isKeyword && !isLegacyFact ? rowBody.replace(/^[\s·]+/, '').trim() : ''
  if (!isKeyword && topic === '' && opening === '' && ending === '' && summary === '') return null
  const start = Number(firstRow[1])
  const end = Number(firstRow[2] ?? firstRow[1]) + 1
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  const words = isKeyword ? keywordTokensIn(rowBody) : []
  const extra = summary === '' ? {} : { summary }
  const level = isKeyword ? 2 : 1
  return {
    startSeq: start,
    endSeq: end,
    title: topic,
    opening,
    ending,
    ...extra,
    text: joined,
    time: '',
    carried: level,
    carriedKeywords: words,
    cards: scanCardsInText(joined),
  }
}

/** 关键词行里「词：」后面那串词。 */
function keywordTokensIn(row) {
  const raw = /词：(.+)$/.exec(row)?.[1] ?? ''
  return raw.trim().split(/\s+/u).filter(Boolean)
}

/** 解析上一份检查点里的生成行 → carried 块数组。 */
function restoreCarriedLines(text, options = {}) {
  const masked = Array.isArray(options.rawRanges) ? options.rawRanges : []
  const groups = collectCarriedGroups(String(text ?? '').split('\n'))
  const out = []
  const legacyPointers = []
  for (const group of groups) {
    const block = parseCarriedGroup(group, masked)
    if (block !== null) {
      out.push(block)
      continue
    }
    const firstRow = /^\[块 seq (\d+)(?:-(\d+))?\](.*)$/.exec(group[0])
    if (firstRow === null || !POINTER_ONLY.test(firstRow[3])) continue
    const span = spanFromHeader(group.join('\n'))
    if (span !== null) legacyPointers.push(span)
  }
  // 兼容旧检查点：旧版淘汰只补逐块指针。首次遇到这种检查点时，
  // 把第一段连续的指针连同它前面的旧块合成一条界桩；第一个保留下来的块
  // 之后的零散指针不再生成界桩，也不进入上下文。
  const hasBoundary = out.some((block) => block.boundary === true)
  if (legacyPointers.length > 0 && !hasBoundary) {
    // 旧版淘汰的逐块指针通常连成一段；中间夹着的旧检查点摘要也算旧内容。
    // 第一段指针之后出现的大空白（>2000）通常是新内容区，后面的零散指针不算前沿。
    const sortedPointers = legacyPointers.slice().sort((a, b) => a.start - b.start)
    let frontier = sortedPointers[0].end
    for (let i = 1; i < sortedPointers.length; i += 1) {
      if (sortedPointers[i].start - frontier > 2000) break
      frontier = Math.max(frontier, sortedPointers[i].end)
    }
    if (Number.isFinite(frontier) && frontier > 0) {
      // seq 0 也是合法起点：只要旧指针里有 0，就从 0 起算，不能一律补成 1。
      const startAt = sortedPointers.some((pointer) => Number(pointer.start) === 0) ? 0 : 1
      const kept = out.filter((block) => block.boundary !== true && block.startSeq >= frontier)
      kept.push({
        startSeq: startAt,
        endSeq: frontier,
        title: '界桩',
        opening: '',
        ending: '',
        carried: 1,
        boundary: true,
        notes: [],
        tools: [],
        cards: [],
        text: `[块 seq ${startAt}-${frontier - 1}] 【界桩】旧内容已折，原文按 seq 取回`,
        time: '',
      })
      return kept.sort((a, b) => a.startSeq - b.startSeq)
    }
  }
  return out
}

/** 检查点条目 → 指针行；其他条目不动。 */
function foldCheckpointPointers(entries) {
  const out = []
  for (const row of entries) {
    if (row.kind !== 'checkpoint') {
      out.push(row)
      continue
    }
    const seq = row.seq
    out.push({
      seq,
      text: `[块 seq ${seq}] 更早的检查点，正文已折成指针，原文按 seq ${seq} 取回`,
      kind: 'text',
      pointer: true,
    })
  }
  return out
}

/** 摘要必须原样保留的片段：路径、报错、数值单位、理由句。 */
const KEEP_RULES = [
  /[A-Za-z]:\\[^\s，。；、」）)]{3,}/,
  /(?:\/[\w.-]+){2,}\/?/,
  /\b(?:error|failed|exception)\b[^\n]{0,28}/i,
  /\d+(?:\.\d+)?\s*(?:rpm|°C|ms|tokens?|MB|GB|%|转)/i,
  /(?:因为|所以|原因是|避免)[^\n。；]{2,28}/,
]

function protectedSnippets(block, max = 2) {
  const lead = String(block?.ending ?? '')
  const tails = (block?.quotes ?? []).map((item) => String(item ?? ''))
  const haystack = [lead, ...tails].join('\n')
  if (haystack.length === 0) return []
  const found = []
  for (const rule of KEEP_RULES) {
    const hit = rule.exec(haystack)
    if (hit === null) continue
    const piece = String(hit[0]).trim().replace(/\s+/g, ' ')
    if (piece.length < 4 || found.includes(piece)) continue
    found.push(piece.length > 32 ? `${piece.slice(0, 31)}…` : piece)
    if (found.length >= max) break
  }
  return found
}

/** 硬信息四标记：数 / 路 / 令 / 错。 */
function markKinds(block) {
  const body = String(block?.text ?? '')
  if (body.length === 0) return []
  const marks = []
  const withUnits = /\d+(?:\.\d+)?\s*(?:%|ms|秒|分钟|度|°|转|rpm|tokens?|MB|GB|KB|KB\/s)/i
  if (withUnits.test(body)) marks.push('数')
  const pathShape = /[A-Za-z]:\\|\/(?:[\w.-]+\/){2,}/
  if (pathShape.test(body)) marks.push('路')
  const cliNames = /\b(?:npm|pnpm|node|git|pwsh|powershell|robocopy|curl|wget|python)\b/i
  if (cliNames.test(body)) marks.push('令')
  const errorCodes = /\b(?:ERR_[A-Z_]+|E[A-Z]{3,}|0x[0-9a-f]{2,})\b/i
  if (errorCodes.test(body)) marks.push('错')
  return marks
}

const nonEmpty = (value) => String(value ?? '') !== ''
const anyNonEmpty = (value) => Array.isArray(value) && value.some(nonEmpty)

/** 这一块有没有可写成事实行的材料。 */
function hasFactMaterial(block) {
  if (nonEmpty(block?.title)) return true
  if (anyNonEmpty(block?.tools)) return true
  if (anyNonEmpty(block?.notes)) return true
  if (nonEmpty(block?.opening) || nonEmpty(block?.ending)) return true
  return protectedSnippets(block).length > 0
}

/** 块是否动过工具。 */
function worksWithTools(block) {
  const used = block?.tools
  return Array.isArray(used) && used.length !== 0
}

/** 块关键词与当前话题词的重合度（≥2 视为相关）。 */
function queryAffinity(block, queryWords) {
  const terms = Array.isArray(queryWords) ? queryWords : []
  if (terms.length === 0) return 2
  const own = new Set(blockKeywords(block, 10))
  const overlap = terms.reduce((total, word) => total + (own.has(word) ? 1 : 0), 0)
  return overlap >= AFFINITY_NEEDED ? 1 : 2
}

/** 0 原文 / 1 事实行 / 2 关键词行。 */
function pickTier(idx, count, near, entry, terms) {
  if (entry !== undefined && freshCardOf(entry) !== '') return 1
  const away = count - 1 - idx
  const carriedTier = entry !== undefined && Number.isFinite(Number(entry.carried))
    ? Number(entry.carried)
    : undefined
  if (away < near) return carriedTier === undefined ? 0 : carriedTier
  const span = Math.max(1, count - near)
  const place = (away - near) / span
  let tier = place < 0.5 ? 1 : 2
  if (tier === 2 && entry !== undefined && worksWithTools(entry)) tier = 1
  if (tier === 2 && entry !== undefined) tier = queryAffinity(entry, terms)
  if (carriedTier !== undefined) tier = Math.max(carriedTier, Math.min(tier, carriedTier + 1))
  return tier
}

/** 报告用：为什么这块落在当前档位。 */
function tierCause(idx, count, near, entry, terms) {
  if (entry !== undefined && freshCardOf(entry) !== '') return 'handoff'
  if (count - 1 - idx < near) return 'near'
  if (entry !== undefined && Number(entry.carried) === 2) return 'carried-keyword'
  if (entry !== undefined && worksWithTools(entry)) return 'work'
  return queryAffinity(entry, terms) === 1 ? 'related' : 'time'
}

export {
  splitIntoBlocks as assignBlocks,
  batchFactBlocks as groupBlocksForFacts,
  spanFromHeader as blockSpanOf,
  reusableBlockLine as carriedLineOf,
  restoreCarriedLines as parseCarriedBlocks,
  foldCheckpointPointers as pointerize,
  protectedSnippets as keepSpans,
  markKinds as hardMarks,
  hasFactMaterial as hasFactContent,
  worksWithTools as isWorkBlock,
  pickTier as tierOf,
  tierCause as explainTier,
  queryAffinity,
}
