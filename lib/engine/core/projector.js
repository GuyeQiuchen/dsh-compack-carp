/**
 * 新引擎 · 投影主流程（clean-room rewrite）
 *
 * projectRegion：按话题块把待压条目分到 原文 / 事实行 / 关键词行 三档，
 * 按事件策略把条目分成原文 / 事实行 / 关键词行；输出 entries + carriedLines + stats。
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
import { blockKeywords } from './words.js'
import {
  factLine,
  keywordLine,
  capLine,
  buildIndexLine,
  INDEX_LIMIT,
  DEFAULT_FAR_SHARE,
} from './render.js'

const TAG = '[块'
const STAMP_ROW = /^\[\d{2}-\d{2} \d{2}:\d{2}\]$/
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
  const factShare = Math.min(0.8, Math.max(0, finiteOr(input.factShare, 0.2)))
  return {
    entries: pointerize(Array.isArray(input.entries) ? input.entries : []),
    // ownersOf 二分查找与区间归属都假设 blocks 按 startSeq 升序；外部传入乱序时先排序副本，不改调用方数组。
    blocks: Array.isArray(input.blocks)
      ? [...input.blocks].sort((a, b) => Number(a?.startSeq ?? 0) - Number(b?.startSeq ?? 0))
      : [],
    meter: input.estimate ?? ((value) => String(value ?? '').length),
    target: nonNegativeOr(input.targetTokens, 0),
    nearBlocks: positiveIntOr(input.nearBlocks, 3),
    farWords: positiveIntOr(input.farWords, 6),
    farShare: rateOr(input.farShare, DEFAULT_FAR_SHARE),
    factShare,
    factCap: nonNegativeOr(input.factCap, 0),
    keywordCap: nonNegativeOr(input.keywordCap, 0),
    activeFromSeq: finiteOr(input.activeFromSeq, null),
    shares: {
      near: positiveOr(input.nearShare, 0.79),
      mid: positiveOr(input.midShare, 0.15),
      keyword: positiveOr(input.keywordShare, 0.05),
    },
  }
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
  let activeStartIndex
  for (const slot of ctx.activeSlots) {
    if (activeStartIndex === undefined || slot < activeStartIndex) activeStartIndex = slot
  }
  ctx.activeStartIndex = activeStartIndex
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

/** 把起点往右推到规则允许的最左位置（继承块边界 + 最新保留行）。 */
function settleStart(ctx, proposed) {
  const max = ctx.blocks.length
  let start = Math.max(0, Math.min(max, proposed))
  const firstOpen = ctx.blocks.findIndex((block, index) =>
    block.carried === undefined || (Number(block.carried) === 0 && ctx.buckets[index].length > 0))
  start = Math.max(start, firstOpen < 0 ? max : firstOpen)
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
    Math.floor(ctx.target * ctx.shares.near) - sumCost(ctx.meter, ctx.orphans),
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

/** event 策略的条目分档。 */
function stageEventItems(ctx, nearStart) {
  const { blocks, meter, target, farWords, keywordCap, factCap } = ctx
  const midCap = Math.floor(target * ctx.shares.mid)
  const keywordPoolCap = Math.floor(target * ctx.shares.keyword)
  const events = []
  const keywordRows = []

  const bodyFor = (block) => {
    const inherited = carriedLineOf(block)
    if (Number(block.carried) === 1 && inherited !== '') return inherited
    // 事实行在 factLine 内按 factCap 逐行收字（保留卸载标记与行尾 seq），不走 capLine 整串硬切；
    // 检查点已生成的冻结行仍按 ctx.frozenLine 原样保留。
    return ctx.frozenLine(block, factLine(block, { withEnding: true, cap: factCap, meter: ctx.meter }))
  }

  for (let i = 0; i < nearStart; i += 1) {
    const item = blocks[i]
    const begin = Number(item.startSeq)
    const finish = Number(item.endSeq) - 1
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
      merges: 0,
      boundary: item.boundary === true,
    })
  }

  let active = events
  let activeCost = sumCost(meter, active)
  const demoted = []
  let loops = 0
  while (activeCost > midCap && active.length > 0 && loops < 2000) {
    loops += 1
    // 事实区超额度时，按最旧优先逐块降到关键词。
    // 不能只看继承块：本轮新生成的事实同样占 15% 额度，超了也要让位。
    // 界桩已经是最后一档，不再动它。
    const victimAt = active.findIndex((event) => event.boundary !== true)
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
    midItems.push({ seq: event.startSeq, text: event.text })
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
          : 'time'),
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
    })
  }
  keywordRows.sort((a, b) => a.seq - b.seq)

  let keywordCost = sumCost(meter, keywordRows)
  let dropRounds = 0
  while (keywordRows.length > 0 && keywordCost > keywordPoolCap && dropRounds < 5000) {
    dropRounds += 1
    // 关键词档超额时同样按最旧优先逐块淘汰；包括本轮刚从事实降下来的关键词。
    // 不能因为“刚降级”就赖在关键词档，否则事实的超额会被留到下一次压缩。
    const [dropped] = keywordRows.splice(0, 1)
    if (dropped === undefined) break
    keywordCost -= meter(dropped.text)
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

function finalizeProjection(ctx, frame) {
  const { blocks, meter, target, farShare } = ctx
  const {
    nearStart, nearEntries, midItems, farItems, keywordIndex, tierLog, keep,
  } = frame
  const nearCost = sumCost(meter, nearEntries)
  const midCost = sumCost(meter, midItems)
  const farCost = sumCost(meter, farItems)
  // 索引行也是从关键词预算里出：target 很小时按份额收紧词位，避免一行索引把关键词行挤光。
  const indexLimit = target > 0
    ? Math.max(1, Math.min(INDEX_LIMIT, Math.floor((target * ctx.shares.keyword) / 14)))
    : INDEX_LIMIT
  let indexRow = buildIndexLine(keywordIndex, indexLimit)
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
    let charged = 0
    for (const item of ranked) {
      const fee = meter(item.text)
      if (charged + fee > allowance) continue
      keptFar.push(item)
      charged += fee
    }
    keptFar.sort((a, b) => Number(a.seq) - Number(b.seq))
    chosen = [...midItems, ...keptFar, ...nearEntries]
    if (indexRow !== null) chosen.push(indexRow)
  } else {
    // 近段和事实档都已经按各自份额压过；总目标还超，只说明索引行、活跃块或
    // 预留误差放不下。此时不能再把事实/原文直接删成逐块指针，否则就是
    // “越过降级处理”。保留近段和事实档，宁可略超本次目标。
    chosen = [...midItems, ...nearEntries]
    if (indexRow !== null) chosen.push(indexRow)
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
    // 总预算的最后兜底只淘汰关键词档（随后合并成界桩），不再动事实档和近段；
    // 事实档的超额已经在 stageEventItems 里降到关键词。
    const removable = (entry) => farGroup.has(entry) && !pinnedEntries.has(entry)
    const present = new Set(chosen)
    const order = [...farItems]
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

  // 总预算淘汰可能删掉一批甚至全部关键词行；索引必须按“最终还在的”关键词行重建，
  // 否则索引会继续指向已经变成界桩/原文的 seq，或者一行关键词都没有却还留着索引。
  const retainedIndex = new Map()
  const retainedSet = new Set(chosen)
  for (const entry of farItems) {
    if (!retainedSet.has(entry)) continue
    const end = Number.isFinite(Number(entry.endSeq)) ? Number(entry.endSeq) : Number(entry.seq)
    for (const word of Array.isArray(entry.words) ? entry.words : []) {
      if (word === '') continue
      const marks = retainedIndex.get(word) ?? []
      marks.push([Number(entry.seq), end])
      retainedIndex.set(word, marks)
    }
  }
  const rebuiltIndex = buildIndexLine(retainedIndex, indexLimit)
  if (indexRow !== null) chosen = chosen.filter((entry) => entry !== indexRow)
  indexRow = rebuiltIndex
  if (indexRow !== null) chosen.push(indexRow)

  // 旧的零散界桩/被预算挤掉的块只留一条界桩：把最早的一段连续空缺槽位并成一个 seq 区间。
  // 不跨过仍留在上下文里的事实/关键词行——否则界桩会和这些行重叠，下一轮解析出两个覆盖同一范围的块。
  // 所有被淘汰的旧块都按连续区间合并成界桩；中间若夹着仍保留的事实/关键词，
  // 就各自成为一段，不能为了让“整段连续”而越过还留着的行。
  const runs = []
  let currentRun = []
  for (let i = 0; i < nearStart; i += 1) {
    const candidate = fillers[i] !== undefined || blocks[i].boundary === true
    if (candidate) currentRun.push(i)
    else if (currentRun.length > 0) {
      runs.push(currentRun)
      currentRun = []
    }
  }
  if (currentRun.length > 0) runs.push(currentRun)
  const boundarySlots = new Set()
  const boundaryRanges = []
  const boundaryRangeBySlot = new Map()
  for (const run of runs) for (const slot of run) boundarySlots.add(slot)
  if (runs.length > 0) {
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
      // 界桩只覆盖候选槽位；仍被选中的其他条目的 seq 即便落在区间内也保留，
      // 这时边界槽位本身不含它（candidateRun 遇到占位条目就截止），不会重叠。
      return true
    })
    for (const run of runs) {
      const firstSlot = run[0]
      const boundaryStart = Number(blocks[firstSlot].startSeq)
      // 连续候选块共用结束点：中间块一般首尾相接；若块之间有空洞，按最后一块 endSeq 覆盖。
      let boundaryCut = 0
      for (const slot of run) boundaryCut = Math.max(boundaryCut, Number(blocks[slot].endSeq) || 0)
      for (const slot of run) fillers[slot] = undefined
      const boundaryEntry = {
        seq: boundaryStart,
        text: boundaryRow(boundaryStart, boundaryCut),
        kind: 'boundary',
      }
      const range = { start: boundaryStart, end: boundaryCut - 1 }
      boundaryRanges.push(range)
      for (const slot of run) boundaryRangeBySlot.set(slot, range)
      chosen.push(boundaryEntry)
      midGroup.add(boundaryEntry)
      midItems.push(boundaryEntry)
      for (const slot of ownersOf(boundaryEntry)) boundarySlots.add(slot)
    }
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
    if (entry.kind === 'boundary') continue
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
  const writtenBoundaryRanges = new Set()
  for (const tierRow of tierLog) {
    const slot = slotByStart.get(Number(tierRow.start))
    const layer = slot === undefined ? undefined : layerAt.get(slot)
    if (layer !== undefined) {
      tierRow.tier = layer
      finalTiers.push(tierRow)
      continue
    }
    const range = slot === undefined ? undefined : boundaryRangeBySlot.get(slot)
    if (range !== undefined && !writtenBoundaryRanges.has(range)) {
      writtenBoundaryRanges.add(range)
      finalTiers.push({ start: range.start, end: range.end, tier: 0, reason: 'boundary', marks: [] })
    }
  }

  chosen.sort((a, b) => Number(a.seq) - Number(b.seq))
  const finalCost = sumCost(meter, chosen)
  const rawSpans = []
  const rawSlots = new Set()
  for (const entry of chosen) {
    if (!nearGroup.has(entry)) continue
    for (const slot of ownersOf(entry)) rawSlots.add(slot)
  }
  for (let i = 0; i < blocks.length; i += 1) {
    const item = blocks[i]
    const realRaw = ctx.buckets[i].some((entry) =>
      finalSet.has(entry)
      && nearGroup.has(entry)
      && entry.pointer !== true
      && entry.kind !== 'stamp')
    if (realRaw) rawSpans.push({ start: Number(item.startSeq), end: Number(item.endSeq) - 1 })
  }
  let keptBlocks = 0
  for (let i = nearStart; i < blocks.length; i += 1) {
    if (rawSlots.has(i)) keptBlocks += 1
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
      Math.floor(ctx.target * ctx.shares.near) - sumCost(ctx.meter, ctx.orphans),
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
  const frame = frameForEvent(ctx)
  return finalizeProjection(ctx, frame)
}

export { runProjection as projectRegion }
