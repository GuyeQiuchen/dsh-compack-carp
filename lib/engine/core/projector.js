/**
 * 新引擎 · 投影主流程（clean-room rewrite）
 *
 * projectRegion：按话题块把待压条目分到 原文 / 事实行 / 关键词行 三档，
 * 支持 legacy 与 event 两条策略；输出 entries + carriedLines + stats。
 * 纯函数：不读写文件、不调模型、不依赖宿主。
 */
import { stamp } from './text.js'
import {
  blockSpanOf,
  carriedLineOf,
  pointerize,
  tierOf,
  explainTier,
  hardMarks,
  hasFactContent,
  isWorkBlock,
  queryAffinity,
} from './blocks.js'
import { firstCardOf, freshCardOf } from './cards.js'
import { blockKeywords } from './words.js'
import {
  factLine,
  keywordLine,
  capLine,
  summaryLineText,
  clipSummaryLine,
  buildIndexLine,
  INDEX_LIMIT,
  DEFAULT_FAR_SHARE,
} from './render.js'
import { planProjection, TIER_RAW, TIER_FACT, TIER_POINTER } from './planner.js'

const TAG = '[块'
const STAMP_ROW = /^\[\d{2}-\d{2} \d{2}:\d{2}\]$/
const SUMMARY_MAX_CHARS = 480
const FAR_FLOOR = 20

const sumCost = (meter, list) => list.reduce((sum, entry) => sum + meter(entry.text), 0)

/** 比例参数：非法值退回 fallback，受限在 [0.1, 1]。 */
function rateOr(value, fallback) {
  const parsed = Number(value ?? fallback)
  if (!Number.isFinite(parsed)) return fallback
  const bounded = Math.min(1, Math.max(0.1, parsed))
  return bounded
}

/** 份额参数：非正或非法退回 fallback，上限 1。 */
function positiveOr(value, fallback) {
  const parsed = Number(value ?? fallback)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(1, parsed)
}

const mapOrEmpty = (candidate) => (candidate instanceof Map ? candidate : new Map())

/** 数值参数：空串 / null / NaN 退回 fallback，避免约束整体失效。 */
function finiteOr(value, fallback) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function nonNegativeOr(value, fallback) {
  const parsed = finiteOr(value, fallback)
  return Math.max(0, parsed)
}

function positiveIntOr(value, fallback) {
  const parsed = finiteOr(value, fallback)
  return Math.max(1, Math.floor(parsed))
}

function buildContext(input) {
  const eventMode = input.strategy === 'event'
  const strategy = eventMode ? 'event' : 'legacy'
  const summaries = mapOrEmpty(input.summaries)
  const mergeKeys = input.mergeKeys instanceof Map
    ? input.mergeKeys
    : (input.mergeKeys instanceof Set ? input.mergeKeys : null)
  const mergedSummaries = mapOrEmpty(input.mergedSummaries)
  const factShare = Math.min(0.8, Math.max(0, finiteOr(input.factShare, 0.2)))
  const ctx = {
    entries: pointerize(Array.isArray(input.entries) ? input.entries : []),
    blocks: Array.isArray(input.blocks) ? input.blocks : [],
    meter: input.estimate ?? ((value) => String(value ?? '').length),
    target: nonNegativeOr(input.targetTokens, 0),
    nearBlocks: positiveIntOr(input.nearBlocks, 3),
    farWords: positiveIntOr(input.farWords, 6),
    farShare: rateOr(input.farShare, DEFAULT_FAR_SHARE),
    factShare,
    factCap: nonNegativeOr(input.factCap, 0),
    keywordCap: nonNegativeOr(input.keywordCap, 0),
    strategy,
    summaries,
    mergeKeys,
    mergedSummaries,
    activeFromSeq: finiteOr(input.activeFromSeq, null),
    reserve: strategy === 'event' ? nonNegativeOr(input.handoffReserve, 0) : 0,
    shares: {
      near: strategy === 'event' ? positiveOr(input.nearShare, 0.79) : 1,
      mid: strategy === 'event' ? positiveOr(input.midShare, 0.15) : 0,
      keyword: strategy === 'event' ? positiveOr(input.keywordShare, 0.05) : 0,
    },
    summaryOf(from, to) {
      return String(summaries.get(`${Number(from)}-${Number(to)}`) ?? '')
    },
  }
  return ctx
}

/** 条目按块分桶、定位器、冻结行与封顶行。 */
function indexBlocks(ctx) {
  const { blocks, entries } = ctx
  ctx.buckets = blocks.map(() => [])
  ctx.orphans = []
  // 1.5.8-next 当前任务保护：endSeq > activeFromSeq 的块都属于当前任务（含起点所在块）。
  ctx.activeSlots = new Set()
  if (ctx.activeFromSeq !== null) {
    for (let i = 0; i < blocks.length; i += 1) {
      if (Number(blocks[i]?.endSeq) > ctx.activeFromSeq) ctx.activeSlots.add(i)
    }
  }
  ctx.activeStartIndex = ctx.activeSlots.size > 0 ? Math.min(...ctx.activeSlots) : undefined
  const ordered = blocks.every((candidate, index) => {
    const from = Number(candidate?.startSeq)
    const to = Number(candidate?.endSeq)
    if (!Number.isFinite(from) || !Number.isFinite(to)) return false
    return index === 0 || Number(blocks[index - 1].endSeq) <= from
  })
  ctx.locate = (seq) => {
    if (!ordered) {
      return blocks.findIndex((candidate) => seq >= Number(candidate.startSeq) && seq < Number(candidate.endSeq))
    }
    let left = 0
    let right = blocks.length - 1
    while (left <= right) {
      const pivot = (left + right) >> 1
      const middle = blocks[pivot]
      if (seq < Number(middle.startSeq)) right = pivot - 1
      else if (seq >= Number(middle.endSeq)) left = pivot + 1
      else return pivot
    }
    return -1
  }
  for (const entry of entries) {
    if (STAMP_ROW.test(String(entry.text ?? '').trim())) continue
    const slot = ctx.locate(Number(entry.seq))
    if (slot >= 0) ctx.buckets[slot].push(entry)
    else ctx.orphans.push(entry)
  }
  ctx.frozen = new Map()
  for (const row of entries) {
    const isPointer = row.pointer === true
    if (isPointer) continue
    const span = blockSpanOf(row?.text)
    if (span !== null) {
      ctx.frozen.set(span.start, { end: span.end - 1, text: String(row.text) })
    }
  }
  const savedAt = (block) => {
    const hit = ctx.frozen.get(Number(block.startSeq))
    return hit !== undefined && hit.end === Number(block.endSeq) - 1 ? hit.text : null
  }
  ctx.frozenLine = (block, fallback) => savedAt(block) ?? fallback
  ctx.cappedLine = (block, fallback, cap) => {
    const saved = savedAt(block)
    if (saved !== null) return saved
    const inherited = carriedLineOf(block)
    if (block?.carried !== undefined && inherited !== '' && String(fallback) === inherited) {
      return inherited
    }
    return capLine(fallback, cap, ctx.meter)
  }
}

/** 最近窗口内的条目（带时间戳行 + 块内条目 + 散落条目）。 */
function collectWindow(ctx, start) {
  const rows = []
  for (let i = start; i < ctx.blocks.length; i += 1) {
    const block = ctx.blocks[i]
    const own = ctx.buckets[i]
    const clock = stamp(block?.time)
    if (clock !== '' && own.some((entry) => String(entry.text ?? '').trim() !== '')) {
      rows.push({ seq: Number(block.startSeq), text: `[${clock}]`, kind: 'stamp' })
    }
    rows.push(...own)
  }
  rows.push(...ctx.orphans)
  return rows
}

/** 把起点往右推到规则允许的最左位置（继承块边界 + 最新卡片）。 */
function settleStart(ctx, proposed) {
  const max = ctx.blocks.length
  let start = Math.max(0, Math.min(max, proposed))
  const firstOpen = ctx.blocks.findIndex((block, index) =>
    block.carried === undefined || (Number(block.carried) === 0 && ctx.buckets[index].length > 0))
  start = Math.max(start, firstOpen < 0 ? max : firstOpen)
  let freshCardAt = -1
  for (let i = 0; i < max; i += 1) {
    if (freshCardOf(ctx.blocks[i]) !== '') freshCardAt = i
  }
  if (freshCardAt >= start) start = freshCardAt + 1
  // 当前任务块必须留在近段；宁可多带几块原文，也不能把活跃块推到事实/界桩区。
  if (ctx.activeStartIndex !== undefined && start > ctx.activeStartIndex) start = ctx.activeStartIndex
  return start
}

function windowTopicWords(ctx, start) {
  const merged = ctx.blocks.slice(start).flatMap((block) => blockKeywords(block, 10))
  return [...new Set(merged)].slice(0, 24)
}

/** event 策略：先按近段预算估一个起点。 */
function guessEventStart(ctx) {
  const spare = Math.max(
    0,
    Math.floor(ctx.target * ctx.shares.near) - ctx.reserve - sumCost(ctx.meter, ctx.orphans),
  )
  let used = 0
  let start = ctx.blocks.length
  for (let i = ctx.blocks.length - 1; i >= 0; i -= 1) {
    const clock = stamp(ctx.blocks[i]?.time)
    const clockFee = clock === '' ? 0 : ctx.meter(`[${clock}]`)
    const rosterFee = sumCost(ctx.meter, ctx.buckets[i])
    if (start < ctx.blocks.length && used + clockFee + rosterFee > spare) break
    used += clockFee + rosterFee
    start = i
  }
  return start
}

/** legacy 策略：用成本规划器选最近 k 块原文。 */
function chooseLegacyKeep(ctx) {
  const { blocks, meter, buckets, frozen, factCap, keywordCap, farWords } = ctx
  const price = (index, tier) => {
    const block = blocks[index]
    const saved = frozen.get(Number(block.startSeq))
    if (tier === TIER_RAW) return sumCost(meter, buckets[index] ?? [])
    if (tier === TIER_FACT) {
      const row = saved !== undefined ? saved.text : factLine(block, { withEnding: true })
      return meter(saved !== undefined ? saved.text : capLine(row, factCap, meter))
    }
    const words = blockKeywords(block, farWords)
    if (tier === TIER_POINTER) {
      const pointer = saved !== undefined
        ? saved.text
        : `${TAG} seq ${block.startSeq}-${block.endSeq - 1}] 原文按 seq 取回`
      return meter(pointer)
    }
    if (saved !== undefined) return meter(saved.text)
    if (words.length === 0) {
      const row = hasFactContent(block)
        ? factLine(block, { withEnding: true })
        : `${TAG} seq ${block.startSeq}-${block.endSeq - 1}] 原文按 seq 取回`
      return meter(capLine(row, factCap, meter))
    }
    return meter(capLine(keywordLine(block, words), keywordCap, meter))
  }
  const base = { blocks, target: ctx.target, indexCost: 0, factShare: ctx.factShare }
  const rough = planProjection({ ...base, costOf: price })
  const topicWords = [...new Set(
    blocks.slice(Math.max(0, blocks.length - rough.k)).flatMap((block) => blockKeywords(block, 10)),
  )].slice(0, 24)
  const refined = (index, tier) => {
    if (tier !== TIER_POINTER) return price(index, tier)
    const block = blocks[index]
    if (block === undefined) return 0
    if (tierOf(index, blocks.length, rough.k, block, topicWords) !== 1) return price(index, tier)
    return meter(capLine(factLine(block, { withEnding: true }), factCap, meter))
  }
  const finalPlan = planProjection({ ...base, costOf: refined })
  return finalPlan.k > 0 ? finalPlan.k : rough.k
}

/** event 策略的条目分档。 */
function stageEventItems(ctx, nearStart) {
  const { blocks, meter, target, farWords, keywordCap, factCap } = ctx
  const midCap = Math.floor(target * ctx.shares.mid)
  const keywordPoolCap = Math.floor(target * ctx.shares.keyword)
  const events = []
  const keywordRows = []

  const bodyFor = (block, fixedSummary) => {
    const inherited = carriedLineOf(block)
    if (Number(block.carried) === 1 && inherited !== '') return inherited
    const start = Number(block.startSeq)
    const finish = Number(block.endSeq) - 1
    const summary = fixedSummary === undefined
      ? (ctx.summaryOf(start, finish) || String(block.summary ?? ''))
      : fixedSummary
    if (summary !== '') {
      const row = summaryLineText(start, finish, summary)
      return [...row].length <= SUMMARY_MAX_CHARS ? row : clipSummaryLine(row, SUMMARY_MAX_CHARS - 1)
    }
    return ctx.cappedLine(block, factLine(block, { withEnding: true }), factCap)
  }

  for (let i = 0; i < nearStart; i += 1) {
    const item = blocks[i]
    const begin = Number(item.startSeq)
    const finish = Number(item.endSeq) - 1
    const card = firstCardOf(item)
    if (Number(item.carried) === 2) {
      const inherited = carriedLineOf(item)
      const words = Array.isArray(item.carriedKeywords) && item.carriedKeywords.length > 0
        ? item.carriedKeywords.map(String)
        : blockKeywords(item, farWords)
      keywordRows.push({
        seq: begin,
        endSeq: finish,
        text: inherited !== ''
          ? inherited
          : ctx.cappedLine(item, keywordLine(item, words), keywordCap),
        words,
        justDemoted: false,
        hasCard: card !== '',
      })
      continue
    }
    events.push({
      block: item,
      startSeq: begin,
      endSeq: finish,
      time: item.time,
      title: String(item.title ?? ''),
      tools: Array.isArray(item.tools) ? item.tools.filter((tool) => String(tool ?? '') !== '') : [],
      notes: Array.isArray(item.notes) ? item.notes.filter((note) => String(note ?? '') !== '') : [],
      opening: String(item.opening ?? ''),
      replySeq: Number(item.replySeq ?? 0),
      ending: String(item.ending ?? ''),
      text: bodyFor(item),
      hasCard: card !== '',
      summary: ctx.summaryOf(begin, finish),
      merges: 0,
      boundary: item.boundary === true,
    })
  }

  const fuse = (left, right) => {
    const tools = [...new Set([...left.tools, ...right.tools])].slice(0, 3)
    const notes = [...left.notes, ...right.notes].slice(-2)
    const summaryText = [left.summary, right.summary]
      .filter((piece) => piece !== '' && piece !== undefined)
      .join('；')
    const mergedBlock = {
      startSeq: left.startSeq,
      endSeq: right.endSeq + 1,
      time: left.time,
      title: left.title,
      tools,
      notes,
      opening: left.opening,
      ending: right.ending,
    }
    const override = ctx.mergedSummaries.get(`${left.startSeq}-${right.endSeq}`) ?? summaryText
    return {
      block: { ...mergedBlock, startSeq: left.block.startSeq, endSeq: right.block.endSeq },
      startSeq: left.startSeq,
      endSeq: right.endSeq,
      time: left.time,
      title: left.title,
      tools,
      notes,
      opening: left.opening,
      ending: right.ending,
      text: bodyFor({ startSeq: left.startSeq, endSeq: right.endSeq + 1 }, override),
      summary: summaryText,
      merges: Math.max(Number(left.merges ?? 0), Number(right.merges ?? 0)) + 1,
      hasCard: false,
    }
  }

  let active = events
  let activeCost = sumCost(meter, active)
  const demoted = []
  let loops = 0
  while (activeCost > midCap && active.length > 0 && loops < 2000) {
    loops += 1
    let fused = false
    for (let i = 0; i + 1 < active.length; i += 1) {
      const left = active[i]
      const right = active[i + 1]
      if (left.hasCard || right.hasCard) continue
      if (left.boundary || right.boundary) continue
      if (Number(left.merges ?? 0) >= 1 || Number(right.merges ?? 0) >= 1) continue
      if (Number(left.endSeq) + 1 !== Number(right.startSeq)) continue
      if (ctx.mergeKeys === null) continue
      const leftKey = `${Number(left.startSeq)}-${Number(left.endSeq)}`
      const rightKey = `${Number(right.startSeq)}-${Number(right.endSeq)}`
      const allowed = ctx.mergeKeys instanceof Map
        ? ctx.mergeKeys.get(leftKey) === rightKey
        : ctx.mergeKeys.has(leftKey)
      if (!allowed) continue
      const pair = fuse(left, right)
      activeCost -= meter(left.text) + meter(right.text)
      active.splice(i, 2, pair)
      activeCost += meter(pair.text)
      fused = true
      break
    }
    if (fused) continue
    const victimAt = active.findIndex((event) => event.boundary !== true && Number(event.block?.carried) === 1)
    if (victimAt < 0) {
      ctx.midOverflow = Math.max(0, activeCost - midCap)
      break
    }
    const [victim] = active.splice(victimAt, 1)
    if (victim === undefined) break
    demoted.push(victim)
    activeCost -= meter(victim.text)
  }

  const midItems = []
  for (const event of active) {
    midItems.push(event.hasCard || event.boundary
      ? { seq: event.startSeq, text: event.text, kind: 'handoff' }
      : { seq: event.startSeq, text: event.text })
  }
  const tierLog = []
  for (let i = 0; i < nearStart; i += 1) {
    const item = blocks[i]
    const carried = Number(item.carried)
    const note = {
      start: Number(item.startSeq),
      end: Number(item.endSeq) - 1,
      tier: carried === 2 ? 2 : 1,
      reason: item.boundary === true
        ? 'boundary'
        : (carried === 2
          ? 'carried-keyword'
          : (firstCardOf(item) !== '' ? 'handoff' : 'time')),
    }
    note.marks = hardMarks(item)
    tierLog.push(note)
  }
  for (const event of demoted) {
    const origin = event.block
    const words = blockKeywords(origin, farWords)
    keywordRows.push({
      seq: event.startSeq,
      endSeq: event.endSeq,
      text: ctx.cappedLine(
        origin,
        keywordLine(origin, words),
        keywordCap,
      ),
      words,
      justDemoted: Number(origin?.carried) === 1,
      hasCard: firstCardOf(origin) !== '',
    })
  }
  keywordRows.sort((a, b) => a.seq - b.seq)

  let keywordCost = sumCost(meter, keywordRows)
  const disappeared = []
  let dropRounds = 0
  while (keywordRows.length > 0 && keywordCost > keywordPoolCap && dropRounds < 5000) {
    dropRounds += 1
    let slot = keywordRows.findIndex((row) => row.justDemoted !== true && row.hasCard !== true)
    if (slot < 0) slot = keywordRows.findIndex((row) => row.justDemoted !== true)
    if (slot < 0) {
      ctx.bypassed = (ctx.bypassed ?? 0) + 1
      break
    }
    const [dropped] = keywordRows.splice(slot, 1)
    if (dropped === undefined) break
    keywordCost -= meter(dropped.text)
    if (dropped.hasCard !== true) disappeared.push(dropped.seq)
  }
  if (disappeared.length > 0) {
    const cutAt = keywordRows.length > 0
      ? keywordRows[0].seq
      : Number(blocks[0]?.startSeq ?? 0) + 1
    keywordRows.unshift({
      seq: Math.max(0, cutAt - 1),
      text: `${TAG} 更早的 ${disappeared.length} 块只在日志：seq < ${cutAt}，用 jiyu_recall 取回]`,
      synthetic: true,
    })
  }
  // event 策略以前固定返回空 Map，导致关键词索引行与 indexWords 统计恒为 0；
  // 用最终留下的关键词行重建索引，只给真实渲染出来的词记区间。
  const keywordIndex = new Map()
  for (const row of keywordRows) {
    if (row.synthetic === true) continue
    const end = Number.isFinite(Number(row.endSeq)) ? Number(row.endSeq) : Number(row.seq)
    for (const word of Array.isArray(row.words) ? row.words : []) {
      if (word === '') continue
      const marks = keywordIndex.get(word) ?? []
      marks.push([Number(row.seq), end])
      keywordIndex.set(word, marks)
    }
  }
  return { midItems, farItems: [...keywordRows], keywordIndex, tierLog }
}

/** legacy 策略的条目分档。 */
function stageLegacyItems(ctx, nearStart, queryWords, keep) {
  const { blocks, farWords, keywordCap, factCap } = ctx
  const midItems = []
  const farItems = []
  const keywordIndex = new Map()
  const tierLog = []
  for (let i = 0; i < nearStart; i += 1) {
    const item = blocks[i]
    const begin = item.startSeq
    const finish = item.endSeq - 1
    if (item.boundary === true) {
      midItems.push({ seq: begin, text: String(item.text ?? ''), kind: 'handoff' })
      tierLog.push({ start: begin, end: finish, tier: 1, reason: 'boundary', marks: [] })
      continue
    }
    const cause = () => explainTier(i, blocks.length, keep, item, queryWords)
    const record = (level) => {
      tierLog.push({ start: begin, end: finish, tier: level, reason: cause(), marks: hardMarks(item) })
    }
    let tier = tierOf(i, blocks.length, keep, item, queryWords)
    if (tier === 1) {
      const inherited = carriedLineOf(item)
      const row = Number(item.carried) === 1 && inherited !== ''
        ? inherited
        : factLine(item, { withEnding: true })
      midItems.push({ seq: begin, text: ctx.cappedLine(item, row, factCap) })
      record(tier)
      continue
    }
    const words = blockKeywords(item, farWords)
    if (words.length === 0 && Number(item.carried) !== 2) {
      const row = hasFactContent(item)
        ? factLine(item, { withEnding: true })
        : `${TAG} seq ${begin}-${finish}] 原文按 seq 取回`
      midItems.push({ seq: begin, text: ctx.cappedLine(item, row, factCap) })
      record(1)
      continue
    }
    const related = queryAffinity(item, queryWords) === 1 ? 1 : 0
    const work = isWorkBlock(item) ? 1 : 0
    const inherited = carriedLineOf(item)
    const keywordText = Number(item.carried) === 2 && inherited !== ''
      ? inherited
      : keywordLine(item, words)
    farItems.push({
      seq: begin,
      text: ctx.cappedLine(item, keywordText, keywordCap),
      priority: work * 10 + related,
    })
    record(2)
    for (const word of words) {
      const marks = keywordIndex.get(word) ?? []
      marks.push([begin, finish])
      keywordIndex.set(word, marks)
    }
  }
  return { midItems, farItems, keywordIndex, tierLog }
}

/** 预算取舍、指针补齐、档位回写、统计。 */
function finalizeProjection(ctx, frame) {
  const { blocks, meter, target, farShare } = ctx
  const {
    nearStart, nearEntries, midItems, farItems, keywordIndex, tierLog, keep,
  } = frame
  const midBillable = midItems.filter((entry) => entry.kind !== 'handoff')
  const farBillable = farItems.filter((entry) => entry.kind !== 'handoff')
  const nearCost = sumCost(meter, nearEntries)
  const midCost = sumCost(meter, midBillable)
  const farCost = sumCost(meter, farBillable)
  // 索引行也是从关键词预算里出：target 很小时按份额收紧词位，避免一行索引把关键词行挤光。
  const indexLimit = ctx.strategy === 'event' && target > 0
    ? Math.max(1, Math.min(INDEX_LIMIT, Math.floor((target * ctx.shares.keyword) / 14)))
    : INDEX_LIMIT
  const indexRow = buildIndexLine(keywordIndex, indexLimit)
  const indexCost = indexRow === null ? 0 : meter(indexRow.text)

  let chosen
  const farFits = target <= 0 || farCost <= Math.floor(target * farShare)
  if (target <= 0 || (nearCost + midCost + farCost + indexCost <= target && farFits)) {
    chosen = [...midItems, ...farItems, ...nearEntries]
    if (indexRow !== null) chosen.push(indexRow)
  } else if (nearCost + midCost + indexCost <= target) {
    const ranked = [...farItems].sort((a, b) =>
      (Number(b.priority ?? 0) - Number(a.priority ?? 0)) || (Number(b.seq) - Number(a.seq)))
    const allowance = Math.min(Math.floor(target * farShare), target - midCost - indexCost)
    const keptFar = []
    // 刚降下来的关键词行和卡片行是逐级退的承诺：宁可略超关键词份额，
    // 也不让它们在同一轮被预算直接吃掉（否则退化为界桩，卡片也会一起消失）。
    const mandatory = new Set(ranked.filter((item) => item.justDemoted === true || item.hasCard === true))
    let charged = 0
    for (const item of mandatory) {
      keptFar.push(item)
      charged += meter(item.text)
    }
    if (charged < FAR_FLOOR && keptFar.length === 0 && allowance >= FAR_FLOOR) {
      // 没有保护行时沿用旧口径：第一条放得下多少算多少。
    }
    for (const item of ranked) {
      if (mandatory.has(item)) continue
      const fee = meter(item.text)
      if (charged + fee > allowance) continue
      keptFar.push(item)
      charged += fee
    }
    keptFar.sort((a, b) => Number(a.seq) - Number(b.seq))
    chosen = [...midItems, ...keptFar, ...nearEntries]
    if (indexRow !== null) chosen.push(indexRow)
  } else if (nearCost + midCost <= target) {
    chosen = [...midItems, ...nearEntries]
  } else {
    chosen = [...nearEntries]
  }

  const nearGroup = new Set(nearEntries)
  const midGroup = new Set(midItems)
  const farGroup = new Set(farItems)
  const pointerRow = (block) =>
    ctx.frozenLine(block, `${TAG} seq ${block.startSeq}-${block.endSeq - 1}] 原文按 seq 取回`)
  const boundaryRow = (start, cut) =>
    `${TAG} seq ${start}-${cut - 1}] 【界桩】旧内容已折，原文按 seq 取回`

  // 淘汰循环与定档回写都会反复问同一批条目覆盖了哪些块；同一条目的归属是确定的，记下来。
  const ownersCache = new Map()
  const ownersOf = (entry) => {
    const cached = ownersCache.get(entry)
    if (cached !== undefined) return cached
    const span = blockSpanOf(String(entry?.text ?? ''))
    if (span === null) {
      const slot = ctx.locate(Number(entry.seq))
      const single = slot < 0 ? [] : [slot]
      ownersCache.set(entry, single)
      return single
    }
    const from = span.start
    const until = span.end - 1
    let low = 0
    let high = blocks.length - 1
    let first = blocks.length
    while (low <= high) {
      const pivot = (low + high) >> 1
      if (Number(blocks[pivot].startSeq) >= from) {
        first = pivot
        high = pivot - 1
      } else {
        low = pivot + 1
      }
    }
    const hit = []
    for (let i = Math.max(0, first - 1); i < blocks.length; i += 1) {
      const item = blocks[i]
      if (Number(item.endSeq) - 1 < from) continue
      if (Number(item.startSeq) > until) break
      hit.push(i)
    }
    ownersCache.set(entry, hit)
    return hit
  }

  const hits = new Array(blocks.length).fill(0)
  for (const entry of chosen) {
    // 索引行是全局索引，不代表它 seq 指向的第一块还留在上下文里。
    if (entry === indexRow) continue
    for (const slot of ownersOf(entry)) hits[slot] += 1
  }
  // 当前任务块里的条目是 pin 住的：预算淘汰不能拿它们开刀。
  const pinnedEntries = new Set()
  if (ctx.activeSlots !== undefined && ctx.activeSlots.size > 0) {
    for (const entry of nearEntries) {
      if (ownersOf(entry).some((slot) => ctx.activeSlots.has(slot))) pinnedEntries.add(entry)
    }
  }
  const fillers = []
  let fillerCost = 0
  const fillGaps = () => {
    for (let i = 0; i < blocks.length; i += 1) {
      if (hits[i] > 0 || fillers[i] !== undefined) continue
      fillers[i] = { seq: blocks[i].startSeq, text: pointerRow(blocks[i]) }
      fillerCost += meter(fillers[i].text)
    }
  }
  fillGaps()
  let chosenCost = sumCost(meter, chosen)
  while (target > 0 && chosenCost + fillerCost > target) {
    const removable = (entry) => entry.kind !== 'handoff'
      && entry.justDemoted !== true
      && entry.hasCard !== true
      && !pinnedEntries.has(entry)
    const present = new Set(chosen)
    const order = [...farItems, ...midItems, ...nearEntries]
      .filter((entry) => present.has(entry) && removable(entry))
    const removed = new Set()
    for (const victim of order) {
      if (chosenCost + fillerCost <= target) break
      if (removed.has(victim)) continue
      removed.add(victim)
      chosenCost -= meter(victim.text)
      for (const slot of ownersOf(victim)) {
        hits[slot] = Math.max(0, hits[slot] - 1)
        if (hits[slot] === 0 && fillers[slot] === undefined) {
          fillers[slot] = { seq: blocks[slot].startSeq, text: pointerRow(blocks[slot]) }
          fillerCost += meter(fillers[slot].text)
        }
      }
    }
    if (removed.size > 0) chosen = chosen.filter((entry) => !removed.has(entry))
    if (removed.size === 0) break
  }

  // 旧的零散界桩/被预算挤掉的块只留一条界桩：把最早的一段连续空缺槽位并成一个 seq 区间。
  // 不跨过仍留在上下文里的卡片/事实/关键词行——否则界桩会和这些行重叠，下一轮解析出两个覆盖同一范围的块。
  const boundaryBlocks = blocks.filter((block) => block.boundary === true)
  const candidateRun = []
  let runEndIndex = -1
  for (let i = 0; i < nearStart; i += 1) {
    const candidate = fillers[i] !== undefined || blocks[i].boundary === true
    if (!candidate) {
      if (candidateRun.length > 0) break
      continue
    }
    candidateRun.push(i)
    runEndIndex = i
  }
  const boundarySlots = new Set()
  let boundaryRange = null
  if (candidateRun.length > 0) {
    const firstSlot = candidateRun[0]
    const boundaryStart = Number(blocks[firstSlot].startSeq)
    // 连续候选块共用结束点：中间块一般首尾相接；若块之间有空洞，按最后一块 endSeq 覆盖。
    const boundaryCut = Math.max(...candidateRun.map((i) => Number(blocks[i].endSeq) || 0))
    for (const slot of candidateRun) boundarySlots.add(slot)
    const isOldPointer = (entry) => {
      const text = String(entry?.text ?? '')
      return text.includes('【界桩】')
        || text.startsWith(`${TAG} 更早的 `)
        || (text.startsWith(`${TAG} seq `) && text.endsWith('原文按 seq 取回'))
    }
    chosen = chosen.filter((entry) => {
      if (entry === indexRow) return true
      if (isOldPointer(entry)) {
        const owned = ownersOf(entry)
        if (owned.length === 0) return false
        return !owned.every((slot) => boundarySlots.has(slot))
      }
      // 界桩只覆盖候选槽位；仍被选中的卡片等条目的 seq 即便落在区间内也保留，
      // 这时边界槽位本身不含它（candidateRun 遇到占位条目就截止），不会重叠。
      return true
    })
    for (const slot of candidateRun) fillers[slot] = undefined
    const boundaryEntry = {
      seq: boundaryStart,
      text: boundaryRow(boundaryStart, boundaryCut),
      kind: 'handoff',
    }
    boundaryRange = { start: boundaryStart, end: boundaryCut - 1 }
    chosen.push(boundaryEntry)
    midGroup.add(boundaryEntry)
    midItems.push(boundaryEntry)
    for (const slot of ownersOf(boundaryEntry)) boundarySlots.add(slot)
  }
  for (const filler of fillers) {
    if (filler !== undefined) chosen.push(filler)
  }
  const finalSet = new Set(chosen)

  // 档位按最终落进上下文的「层」回写，而不是按行文本猜：
  // 1.5.7 起事实行是两行式（『用户』开头）、带摘要的事实行是 `[块 seq …] · …`，
  // 按前缀判会把原文块标成事实行、把事实行标成关键词，甚至标回原文。
  const slotByStart = new Map()
  for (let i = 0; i < blocks.length; i += 1) slotByStart.set(Number(blocks[i].startSeq), i)
  const layerAt = new Map()
  for (const entry of chosen) {
    const row = String(entry.text ?? '')
    // 界桩只是「更早的内容已折」的汇总指针，[块 更早的 N 块…] 也一样，不代表被覆盖的块还留在这一档。
    if (row.startsWith(`${TAG} 更早的 `)) continue
    if (entry.kind === 'handoff' && row.includes('【界桩】')) continue
    const layer = nearGroup.has(entry) ? 0 : midGroup.has(entry) ? 1 : farGroup.has(entry) ? 2 : -1
    if (layer < 0) continue
    for (const slot of ownersOf(entry)) {
      const prev = layerAt.get(slot)
      if (prev === undefined || layer < prev) layerAt.set(slot, layer)
    }
  }
  // 被界桩覆盖的块不再逐块列为档位行（它们已合并成一个前沿区间）；
  // 只补一条覆盖整个界桩区间的合成行，避免 stats.tiers 为空、也避免把被丢弃的块
  // 误报成仍然留在某一档。仍留在上下文里的块按最终落层逐行回写。
  const finalTiers = []
  let boundaryTierWritten = false
  for (const tierRow of tierLog) {
    const slot = slotByStart.get(Number(tierRow.start))
    const layer = slot === undefined ? undefined : layerAt.get(slot)
    if (layer !== undefined) {
      tierRow.tier = layer
      finalTiers.push(tierRow)
      continue
    }
    if (slot !== undefined && boundarySlots.has(slot) && boundaryRange !== null && !boundaryTierWritten) {
      boundaryTierWritten = true
      finalTiers.push({
        start: boundaryRange.start,
        end: boundaryRange.end,
        tier: 0,
        reason: 'boundary',
        marks: [],
      })
    }
  }

  chosen.sort((a, b) => Number(a.seq) - Number(b.seq))
  const finalCost = sumCost(meter, chosen)
  const rawSeqs = [...new Set(
    chosen.filter((entry) => nearGroup.has(entry)).map((entry) => Number(entry.seq)),
  )]
  const rawSpans = []
  for (let i = 0; i < blocks.length; i += 1) {
    const item = blocks[i]
    if (item.checkpointCard === true) continue
    const realRaw = ctx.buckets[i].some((entry) =>
      finalSet.has(entry)
      && nearGroup.has(entry)
      && entry.pointer !== true
      && entry.kind !== 'stamp'
      && entry.kind !== 'handoff')
    if (realRaw) rawSpans.push({ start: Number(item.startSeq), end: Number(item.endSeq) - 1 })
  }
  let keptBlocks = 0
  for (let i = nearStart; i < blocks.length; i += 1) {
    const item = blocks[i]
    const begin = Number(item.startSeq)
    const stop = Number(item.endSeq)
    if (rawSeqs.some((seq) => seq >= begin && seq < stop)) keptBlocks += 1
  }
  const costOfGroup = (group) => chosen
    .filter((entry) => group.has(entry))
    .reduce((sum, entry) => sum + meter(entry.text), 0)
  const rawCost = costOfGroup(nearGroup)
  const factCost = costOfGroup(midGroup)
  const keywordCost = costOfGroup(farGroup)
  const indexShown = indexRow !== null && chosen.includes(indexRow) ? meter(indexRow.text) : 0
  const carriedLines = chosen
    .filter((entry) => midGroup.has(entry) || farGroup.has(entry))
    .map((entry) => String(entry?.text ?? ''))
    .filter((row) => row.startsWith('[块 seq ') || row.startsWith('『用户』'))

  return {
    entries: chosen,
    carriedLines,
    stats: {
      tokens: finalCost,
      near: chosen.filter((entry) => nearGroup.has(entry)).length,
      mid: chosen.filter((entry) => midGroup.has(entry)).length,
      far: chosen.filter((entry) => farGroup.has(entry)).length,
      blocks: blocks.length,
      indexWords: indexRow !== null && chosen.includes(indexRow)
        ? Math.min(Number(indexRow.words ?? keywordIndex.size), INDEX_LIMIT)
        : 0,
      keep: keptBlocks,
      keepRequested: keep,
      demand: nearCost + midCost + farCost + indexCost,
      tierTokens: {
        raw: rawCost,
        fact: factCost,
        keyword: keywordCost,
        index: indexShown,
        pads: Math.max(0, finalCost - (rawCost + factCost + keywordCost + indexShown)),
      },
      bypassed: frame.bypassed ?? 0,
      nearRawBlocks: rawSpans,
      midOverflow: frame.midOverflow ?? 0,
      tiers: finalTiers,
    },
  }
}

function frameForEvent(ctx) {
  let proposed = ctx.blocks.length - ctx.nearBlocks
  if (ctx.target > 0) proposed = guessEventStart(ctx)
  let start = settleStart(ctx, proposed)
  let nearEntries = collectWindow(ctx, start)
  if (ctx.target > 0) {
    const cap = Math.max(
      0,
      Math.floor(ctx.target * ctx.shares.near) - ctx.reserve - sumCost(ctx.meter, ctx.orphans),
    )
    let guard = 0
    const floor = ctx.activeStartIndex === undefined ? ctx.blocks.length : ctx.activeStartIndex
    while (
      sumCost(ctx.meter, nearEntries) > cap
      && start < floor
      && start < ctx.blocks.length
      && guard <= ctx.blocks.length
    ) {
      start += 1
      nearEntries = collectWindow(ctx, start)
      guard += 1
    }
  }
  const queryWords = windowTopicWords(ctx, start)
  const staged = stageEventItems(ctx, start)
  return {
    nearStart: start,
    nearEntries,
    queryWords,
    keep: ctx.nearBlocks,
    ...staged,
    bypassed: ctx.bypassed ?? 0,
    midOverflow: ctx.midOverflow ?? 0,
  }
}

function frameForLegacy(ctx) {
  const keep = ctx.target > 0 ? chooseLegacyKeep(ctx) : ctx.nearBlocks
  const start = settleStart(ctx, ctx.blocks.length - keep)
  const nearEntries = collectWindow(ctx, start)
  const queryWords = windowTopicWords(ctx, start)
  const staged = stageLegacyItems(ctx, start, queryWords, keep)
  return {
    nearStart: start,
    nearEntries,
    queryWords,
    keep,
    ...staged,
    bypassed: 0,
    midOverflow: 0,
  }
}

/** 主投影：条目 + 块 + 预算 → 三档输出与统计。 */
function runProjection(input) {
  const ctx = buildContext(input)
  if (ctx.blocks.length === 0) {
    const tokens = ctx.entries.reduce((sum, entry) => sum + ctx.meter(entry.text), 0)
    // 空区域也返回完整统计形状：调用方（检查点 source、报告）会直接读 nearRawBlocks / tiers 等字段。
    return {
      entries: ctx.entries,
      carriedLines: [],
      stats: {
        tokens,
        near: ctx.entries.length,
        mid: 0,
        far: 0,
        blocks: 0,
        indexWords: 0,
        keep: 0,
        keepRequested: 0,
        demand: tokens,
        tierTokens: { raw: tokens, fact: 0, keyword: 0, index: 0, pads: 0 },
        bypassed: 0,
        nearRawBlocks: [],
        midOverflow: 0,
        tiers: [],
      },
    }
  }
  indexBlocks(ctx)
  const frame = ctx.strategy === 'event' ? frameForEvent(ctx) : frameForLegacy(ctx)
  return finalizeProjection(ctx, frame)
}

export { runProjection as projectRegion }