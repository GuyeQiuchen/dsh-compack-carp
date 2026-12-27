// 改这个包之前先读 docs/ORIENTATION.md（取向、四个不变量、什么情况该推翻）。边界见 docs/scope.md。
/**
 * dsh-compack-carp —— 线性投影压缩引擎。
 *
 * 引擎与编译器都在本包：`lib/engine/`（触发、保留区、事务、surface）与
 * `lib/compiler/`（条目渲染、词元、噪声、检查点）。内核最初搬自 dsh-compaction-vcc
 * （MIT），0.4.29 起由本包接管维护；不依赖任何外部压缩内核。
 *
 * 投影规则（lib/linear.js）：
 *   - 最近几块：原文逐条保留；
 *   - 中段：每块一条事实（没摘要=两行『用户』/↑『助手』各带 seq；有摘要=[块 seq a-b] + 一句）；
 *   - 远段：每块只剩关键词，外加一条「关键词 → seq」索引，供 search/recall 取回。
 * 旧检查点一律折成指针，避免上一次的检查点正文被原样重复（雪球的根）。
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { unknownTypesOf } from './lib/blocks.js'
import {
  assignBlocks, projectRegion, countCardsInEntries, buildIndexLine, parseCarriedBlocks, blockSpanOf, groupBlocksForFacts, resultDigest, compactFailure, stripReminders, sessionAlert, unknownAlert,
  DEFAULT_FAR_SHARE, DEFAULT_FACT_CAP, DEFAULT_KEYWORD_CAP,
} from './lib/engine/api.js'
// —— 决策报告（可删）：写一份 last-report.json，供 jiyu_inspect 读。
import { makeReport, writeReport, reportDir } from './lib/report.js'
import { buildContextDirectory, normalizeDirectoryConfig } from './lib/context-directory.js'
import { resolveActiveFromSeq, normalizeActiveProtection } from './lib/active-protection.js'
import { buildIndexFromEntries, saveBlockIndex } from './lib/block-index.js'
import { summarizeBlocks, normalizeSummaryConfig, eventShares, resolveModelTarget } from './lib/block-summary.js'
import { mergeEvents, mergeSentences, eventKey, normalizeMergeConfig } from './lib/event-merge.js'
import { countBlockCards, resolveCardBudget } from './lib/card-budget.js'
// —— 操作账本：只记本次压缩里做了什么，不继承、不判断重要性。
import { collectOperationLedger, prependEntry } from './lib/operation-ledger.js'
import { buildDialoguePool, generateCard, normalizeConfig, extractCard, estimateTokens as estimateHandoffTokens, HANDOFF_DEFAULTS, CARD_HEAD } from './lib/handoff.js'
// —— 工具结果即时小切（tools/post-execute；默认 on，shadow 只算不写，仅测试诊断用）。
import { pruneToolResultImmediate, resolveToolPruneConfig, CUT_PLACEHOLDER, isCutPlaceholder } from './lib/tool-prune.js'
import { saveToolOutput, removeToolOutput } from './lib/tool-archive.js'
// —— 暂缓模块（可删）：工具入口在 tool.js；这里只用状态判断。
import { isHeld, holdState } from './lib/hold.js'
// —— 搬运诊断：模块被执行时留个时间戳，用来区分「没被加载」和「加载了但没激活」。
// 写到本包目录，不用管运行时的家目录在哪。
function markAlive(text) {
  try {
    writeFileSync(path.join(import.meta.dirname, 'loaded.txt'), text, 'utf8')
  } catch {
    /* 写不了就算了 */
  }
}
markAlive(new Date().toISOString())

// —— 引擎与编译器的加载诊断：失败时先落盘再照常抛，
// 免得界面上只显示「没激活」，而磁盘上没有任何线索。
function recordLoadError(what, error) {
  try {
    // 和报告同口径：设了 DSH_HOME 就写到 DSH_HOME 下，否则 ~/.dsh。
    const home = String(process.env.DSH_HOME ?? '').trim() || path.join(homedir(), '.dsh')
    const dir = path.join(home, 'fish-jiyu')
    mkdirSync(dir, { recursive: true })
    const text = `[${new Date().toISOString()}] ${what}\n${String(error?.stack ?? error)}\n`
    writeFileSync(path.join(dir, 'load-error.txt'), text, 'utf8')
  } catch {
    /* 连诊断都写不进去就算了 */
  }
}

// 2026-11-25 修（溯报的 bug）：这两行原来是静态 import。ES 模块的静态 import
// 在模块体执行之前求值，所以只要引擎或编译器的依赖链断一环，整个模块直接抛错，
// 上面的 recordLoadError 定义了却永远轮不到调用——插件页只显示「未运行」，
// load-error.txt 不存在，零信息（溯为此耗了大半天）。
// 改成动态 import 并显式 throw：吞掉异常会让引擎静默不激活，比崩溃更难查。
// 2026-11-27：编译器和引擎都搬进本包（lib/compiler/、lib/engine/），不再有 lib/vcc。
// 两条链各自 try：坏哪条，load-error.txt 就写哪条。
let DefaultEngine
try {
  DefaultEngine = (await import('./lib/engine/base.js')).default
} catch (error) {
  recordLoadError('加载 lib/engine（引擎基类）失败', error)
  throw error
}

let COMPILER
try {
  COMPILER = await import('./lib/compiler/render.js')
} catch (error) {
  recordLoadError('加载 lib/compiler（编译器）失败', error)
  throw error
}

/** 词元估算：条目渲染与预算都走这一个尺子。 */
const { estimateEntryTokens: estimateTokens } = await import('./lib/compiler/tokens.js')

/** 检查点里写的后端名，验收时认这个。 */
const PROVIDER = 'dsh-compack-carp'
const MODEL = 'jiyu-v1'

/** 最近几块永远保原文，留给「刚才那段话」。 */
const DEFAULT_NEAR_BLOCKS = 3
/** 中段一行事实的最大字符数。 */
const DEFAULT_MID_MAX = 140
/** 远段每块最多几个关键词。 */
const DEFAULT_FAR_WORDS = 6
/** 检查点总量上限的兜底值（引擎自己没给时用）。 */
const DEFAULT_CAP = 65536
/** 近段逐条渲染的放宽尺度：比条目渲染的默认尺度宽，近段更接近原话。 */
const NEAR_TEXT_TOKENS = 2048
const NEAR_USER_TOKENS = 4096
/** 投影至少要压掉一成，否则不如直接交基类的结果。 */
const SHRINK_KEEP = 0.85
/** 读不到 thresholdRatio 时按这个算（2026-12-01 起包默认 0.5）。 */
const DEFAULT_THRESHOLD = 0.5
/** 目标取触发线的这一份：压完落在线下，才不会一压再压。 */
const TARGET_SHARE = 0.5

/**
 * 把比例夹在 (0, 1] 之间：配置写歪了也不能让目标变成负数或无穷。
 * @param value - 原始比例。
 * @returns 可用的比例。
 */
function clampRatio(value) {
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_THRESHOLD
  return value > 1 ? 1 : value
}

/**
 * 读数值型配置：空串 / null / 布尔值当「没写」，退回默认值。
 * 直接 Number('') 会变成 0——farShare 被夹到 0.1、factCap / keywordCap 变成 0（不封顶），
 * 与「没配置」的默认语义相反（与 handoff / blockSummary / toolPrune 的 numberOr 同口径）。
 * @param value - 配置原值。
 * @param fallback - 缺省值。
 * @returns 数值。
 */
function numberSetting(value, fallback) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

const EVENT_ARRAY_INDEX = new WeakMap()

/**
 * 按 seq 取一条会话事件，兼容新版访问器与旧的 events 数组。
 * 旧数组原来是每次 find，长会话里会退化成 O(事件数 × 待压数)；
 * 这里按数组引用和长度缓存索引，append-only 会话追加事件时会自动重建。
 * @param session - 会话对象。
 * @param seq - 事件序号。
 * @returns 事件对象或 undefined。
 */
function eventAt(session, seq) {
  if (session === null || session === undefined) return undefined
  if (typeof session.eventAt === 'function') {
    const event = session.eventAt(seq)
    return event === null ? undefined : event
  }
  const events = session.events
  if (!Array.isArray(events)) return undefined
  let cached = EVENT_ARRAY_INDEX.get(session)
  if (cached === undefined || cached.events !== events || cached.length !== events.length) {
    const bySeq = new Map()
    for (const item of events) {
      if (item === null || item === undefined || item.seq === undefined) continue
      if (!bySeq.has(item.seq)) bySeq.set(item.seq, item)
    }
    cached = { events, length: events.length, bySeq }
    EVENT_ARRAY_INDEX.set(session, cached)
  }
  return cached.bySeq.get(seq)
}

/** 消息 → 纯文本，兼容字符串和文本块数组。 */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (typeof block.text !== 'string') continue
    // 2026-11-24 为什么用白名单：一段真实窗口里 reasoning 占 assistant 文本的 88%，
    // 折进检查点等于每轮把上一批思维过程再喂回来——那正是「做做做」这类循环的燃料。
    // 白名单比黑名单多一层保障：以后宿主新增什么类型，默认不进上下文。
    // 代价是未知类型会被静默丢掉，所以另一路用 unknownTypesOf 记账、由调用方上报。
    if (String(block.type ?? '') !== 'text') continue
    parts.push(block.text)
  }
  return parts.join('\n')
}


/**
 * 把待压区段的节点整理成块划分的输入。
 * @param prepared - 引擎基类传来的已计价快照。
 * @returns `{ seq, role, text, time, tool }[]`。
 */

/**
 * 文本里像不像一次失败（只在协议没给 `isError` 时用）。
 *
 * 只认「失败会长的样子」，不认关键词出现在哪都算——grep 出来的代码行里
 * 有 error/fail 是常态。2026-12-11 实测：旧正则把「ℹ fail 0」也判成失败。
 * @param text - 工具结果原文。
 * @returns 是否像失败。
 */
export function looksFailedResult(text) {
  const body = String(text ?? '')
  if (/ℹ\s*fail\s+0\b/.test(body)) return false
  if (/ℹ\s*fail\s+[1-9]\d*/.test(body)) return true
  if (/^\s*Traceback \(most recent call last\)/m.test(body)) return true
  if (/^\s*(?:Error\b|error:|FAIL\b|✗)/m.test(body)) return true
  if (/command not found|Permission denied|No such file or directory|ENOENT|EACCES|ECONNREFUSED/.test(body)) return true
  return false
}

/**
 * 扫一遍工具结果，记两套索引：
 *   - `byCall`：调用 id → 结果摘要，给块的「结果」用；
 *   - `byResult`：结果 seq → `{ digest, error }`，给近段的工具行补一句结果。
 * 结果原文不进上下文，摘要最长几十字，其余按 seq 取回。
 * @param prepared - 已计价快照。
 * @returns `{ byCall, byResult }`。
 */
function collectToolDigests(prepared) {
  const byCall = new Map()
  const byResult = new Map()
  for (const seq of prepared.shadowedSeqs) {
    let event
    try {
      event = eventAt(prepared.session, seq)
    } catch {
      continue
    }
    const type = String(event?.type ?? '')
    if (!type.includes('tool') || !type.includes('result')) continue
    const message = event?.data?.message ?? event?.data
    // 2026-12-10（主人定）：失败结果用紧凑摘要（类型 · 短语 · 文件:行），
    // 成功结果照旧用一行结果摘录，供事实行引用。
    // 2026-12-11：失败与否先看协议里的 isError，没有这个字段才看文本。
    // 原来只靠 /(error|fail|…)/ 猜，结果「ℹ fail 0」（5 次）和 grep 出来的
    // 含 error 的代码行都被当成失败，挂进了调用行（17 条「· 结果」里 6 条是假的）。
    const declared = typeof message?.isError === 'boolean' ? message.isError : null
    const raw = textOf(message)
    const error = declared !== null ? declared : looksFailedResult(raw)
    const digest = error ? compactFailure(raw) : resultDigest(raw)
    if (digest === '') continue
    const callId = String(message?.toolCallId ?? message?.source?.callId ?? '')
    if (callId !== '') byCall.set(callId, { digest, error })
    byResult.set(Number(seq), { digest, error })
  }
  return { byCall, byResult }
}

function collectNodes(prepared, digests = new Map(), unknown = null) {
  const out = []
  for (const seq of prepared.shadowedSeqs) {
    let event
    try {
      event = eventAt(prepared.session, seq)
    } catch {
      continue
    }
    if (event === undefined || event === null) continue
    const type = String(event?.type ?? '')
    const source = event?.data?.source ?? event?.source
    const kind = String(source?.kind ?? '')
    // 只有 source.kind === 'user' 才是人真正打的字；time-context、runtime-context、
    // skill-catalog、tool-jobs、compact-checkpoint 这些是注入的，不当话题块。
    const isUser = type.includes('user') && kind === 'user'
    // 旧检查点：正文默认不进投影（会被 pointerize 折成指针），但里面的 HANDOFF 卡片要捞出来，
    // 否则上一次注入的卡片永远读不到，C3 降级就不存在。
    if (kind === 'compact-checkpoint') {
      // 旧检查点：正文默认不投影（会被 pointerize 折成指针），但两样东西要带走——
      // ① HANDOFF 卡片；② 正文里的块行（逐级退要认出每行原来的档位，2026-12-11 主人定）。
      let body = ''
      try {
        body = textOf(prepared.session.deriveEventMessage(event))
      } catch {
        body = ''
      }
      const card = body === '' ? '' : extractCard(body)
      // cardSource 让 assignBlocks 知道"这张卡是真的"；统计卡数只认这些，
      // 免得工具输出里打印的卡片字样（测试 fixture）被当成活卡挤掉预留（2026-12-09 首压实测）。
      out.push({
        seq: Number(seq),
        role: 'other',
        text: card,
        time: event?.time,
        cardSource: 'checkpoint',
        carryText: body,
        carryOnly: card === '',
        // 新策略写进 source 的近段原文块范围；下一轮按范围从事件日志重建，不靠旧检查点正文。
        carryRawBlocks: Array.isArray(source?.jiyuRawBlocks) ? source.jiyuRawBlocks : [],
        // 新策略写进 source 的生成行（事实/关键词）。有这份就只解析它，不再扫正文，
        // 避免把近段原文里引用的块行样例当成可继承块（2026-12-14 修）。
        carryLines: Array.isArray(source?.jiyuCarriedLines)
          ? source.jiyuCarriedLines.filter((line) => typeof line === 'string')
          : null,
      })
      continue
    }
    const isAssistant = type.includes('assistant')
    let text = ''
    if (isUser || isAssistant) {
      try {
        const message = prepared.session.deriveEventMessage(event)
        unknownTypesOf(message, unknown ?? undefined)
        text = textOf(message)
      } catch {
        text = ''
      }
    }
    out.push({
      seq: Number(seq),
      role: isUser ? 'user' : isAssistant ? 'assistant' : 'other',
      text,
      time: event?.time,
      tool: type === 'tool/call' || type === 'tool-call'
        ? String(event?.data?.name ?? event?.data?.toolName ?? event?.data?.tool?.name ?? '')
        : '',
      // 2026-12-10（主人定）：成功结果连摘要都不留——正文里我已经写了做了什么，
      // 一行"结果 xxx"除了占预算没别的用。失败的留（一行 compactFailure，见 collectToolDigests）。
      note: (() => {
        if (type !== 'tool/call' && type !== 'tool-call') return ''
        const hit = digests.get(String(event?.data?.callId ?? event?.data?.id ?? ''))
        return hit !== undefined && hit.error ? hit.digest : ''
      })(),
    })
  }
  return out
}


/**
 * 去掉近段里的工具结果条目（2026-12-10 主人定：成功的连摘要都不留）。
 *
 * 为什么能删：结果原文都在会话日志里，按 seq 可取回；而"我做了什么"写在对话里。
 * 失败仍留一行 compactFailure——调用行现在也整条不进检查点，若只保留“孤儿失败”，
 * 被调用行引用过的失败会一起消失，反而丢掉唯一的故障线索。
 *
 * @param entries - 编译出来的近段条目。
 * @param byResult - 结果 seq → `{ digest, error }`。
 * @param referenced - 调用行里出现过的结果 seq（`-> result N`），仅用于记账。
 * @returns `{ entries, stats }`。
 */
export function dropToolResultEntries(entries, byResult = new Map(), referenced = new Set(), placeholderTemplate = CUT_PLACEHOLDER) {
  const stats = {
    dropped: 0,
    keptFailed: 0,
    keptOrphanFailed: 0,
    keptReferencedFailed: 0,
    keptUnknown: 0,
    droppedChars: 0,
    cutLines: 0,
    droppedCalls: 0,
  }
  const list = Array.isArray(entries) ? entries : []
  const out = []
  for (const entry of list) {
    if (entry?.kind !== 'result') {
      // 2026-12-12（主人定）：工具调用行整个不进检查点。
      // 要回看那一步，按 seq 取日志原文即可。
      if (entry?.kind === 'tool') {
        stats.droppedCalls += 1
        stats.droppedChars += String(entry?.text ?? '').length
        continue
      }
      out.push(entry)
      continue
    }
    const text = String(entry?.text ?? '')
    // 小切留下的汇总行/占位行只属于当时的上下文，不是记忆。这里只检查 result，
    // 避免用户正文里偶然提到『已切』或『QAQ』时被误删。
    if (text.includes('『已切』') || text.includes('[已卸载]') || isCutPlaceholder(text, placeholderTemplate)) {
      stats.cutLines += 1
      stats.droppedChars += text.length
      continue
    }
    const seq = Number(entry?.seq)
    const info = byResult.get(seq)
    // 失败结果也不进检查点（2026-12-12 定）。
    // 理由三条：① 工具调用行已经整条不进检查点；② 某一步失败过，模型当时的回答里会写；
    // ③ 很久以前的一次报错，压缩后没人会回头翻，留一行「[结果 seq N] 失败 · TypeError」只占额度。
    // 代价要说清：压缩后的上下文里不会再有「这步失败过」的痕迹。
    // 想追某次报错，只能去宿主自己的会话原始日志里找那一步（本插件不再留指针）。
    if (info !== undefined && info.error) {
      stats.dropped += 1
      stats.droppedChars += String(entry?.text ?? '').length
      continue
    }
    if (info === undefined) {
      // 协议没给出成败字段时不能假定成功；保留原文，避免过滤层静默丢数据。
      stats.keptUnknown += 1
      out.push(entry)
      continue
    }
    stats.dropped += 1
    stats.droppedChars += text.length
  }
  return { entries: out, stats }
}

/**
 * 注入类消息的来源（user/message 的 source.kind）。
 * 这些内容每次都会重新注入，折进检查点只是重复占预算，所以压缩时整条丢掉。
 * 2026-12-10（主人定）：所有快照都过滤，旧的快照没有用。
 * 注意 compact-checkpoint 不在列：卡片要从里面捞。
 */
/**
 * 这个 source.kind 算不算注入类（压缩时整条丢掉）。
 * @param kind - 消息来源类型。
 * @returns 是否注入类。
 */
export function isInjectedSourceKind(kind) {
  return INJECTED_SOURCE_KINDS.has(String(kind ?? ''))
}

const INJECTED_SOURCE_KINDS = new Set([
  'runtime-context',
  'time-context',
  'skill-catalog',
  'agent-instructions',
  'tool-jobs',
  'daily-snapshot',
])

/**
 * 待压区段 → 编译器节点 `{ seq, message }`。
 * @param prepared - 已计价快照。
 * @returns 节点数组（按 seq 升序）。
 */
function collectCompileNodes(prepared) {
  const out = []
  for (const seq of prepared.shadowedSeqs) {
    const event = eventAt(prepared.session, Number(seq))
    if (event === undefined || event === null) {
      throw new Error(`surface seq ${seq} has no matching session event (corrupt surface)`)
    }
    let message = null
    try {
      message = prepared.session.deriveEventMessage(event)
    } catch {
      message = null
    }
    out.push({ seq: Number(seq), message, sourceKind: String(event?.data?.source?.kind ?? ''), turn: Number(event?.data?.turn ?? 0) })
  }
  return out
}

/**
 * 检查点 source 里记的原文块范围：去重、校验、按 seq 排好。
 * @param values - `[{ start, end }]`。
 * @returns 规范化后的范围。
 */
function normalizeRawRanges(values) {
  const out = []
  const seen = new Set()
  for (const value of Array.isArray(values) ? values : []) {
    const start = Number(value?.start)
    const end = Number(value?.end)
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) continue
    const key = `${start}-${end}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ start, end })
  }
  return out.sort((a, b) => a.start - b.start)
}

/**
 * 把投影结果里仍留在近段的原文块收成 seq 范围，写进检查点 source。
 * @param strategy - 当前策略。
 * @param projectedFinal - 投影结果。
 * @returns `[{ start, end }]`，legacy 为空。
 */
export function checkpointRawBlocks(strategy, projectedFinal) {
  if (strategy !== 'event') return []
  const ranges = Array.isArray(projectedFinal?.stats?.nearRawBlocks) ? projectedFinal.stats.nearRawBlocks : []
  return ranges
    .map((range) => ({ start: Number(range?.start), end: Number(range?.end) }))
    .filter((block) => Number.isFinite(block.start) && Number.isFinite(block.end) && block.end >= block.start)
    .sort((a, b) => a.start - b.start)
}

/**
 * 从条目里找工具调用引用的结果 seq，用来给 `dropToolResultEntries` 记账。
 * @param entries - 编译条目。
 * @returns seq 集合。
 */
function referencedResultSeqs(entries) {
  const out = new Set()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const hit = /->\s*result\s+(\d+)/.exec(String(entry?.text ?? ''))
    if (hit !== null) out.add(Number(hit[1]))
  }
  return out
}

/**
 * 新策略上一轮留在近段的原文块：按 source 里的 seq 范围从事件日志重建。
 *
 * 不复制旧检查点正文——正文里同时有事实行、关键词行、卡片和账本，整条继承会把
 * 已经降档的内容重新带回近段。这里只取原事件，按原来的编译/过滤规则重编，再以
 * `carried: 0` 的原文块身份接回 FIFO。
 *
 * @param prepared - 当前已计价快照（只借 session）。
 * @param ranges - 上一轮检查点写的原文块范围。
 * @param options - `{ budget, cap, config, compileNodes, placeholder }`。
 * @returns `{ blocks, entries }`。
 */
export function collectCarriedRaw(prepared, ranges, options) {
  const { budget, cap, config, compileNodes, placeholder } = options
  const blockList = []
  const entryList = []
  for (const range of normalizeRawRanges(ranges)) {
    const seqs = []
    for (let seq = range.start; seq <= range.end; seq += 1) seqs.push(seq)
    if (seqs.length === 0) continue
    const slicePrepared = { ...prepared, shadowedSeqs: seqs }
    try {
      const rawNodes = collectCompileNodes(slicePrepared)
      const injected = new Set()
      for (const node of rawNodes) {
        if (INJECTED_SOURCE_KINDS.has(String(node.sourceKind ?? ''))) injected.add(Number(node.seq))
      }
      const digests = collectToolDigests(slicePrepared)
      const collected = collectNodes(slicePrepared, digests.byCall).filter((node) => !injected.has(Number(node.seq)))
      for (const block of assignBlocks(collected)) blockList.push({ ...block, carried: 0 })
      const compiled = compileNodes(rawNodes, { ...config, maxTokens: cap }, budget)
      const entries = Array.isArray(compiled?.entries)
        ? compiled.entries.filter((entry) => !injected.has(Number(entry?.seq)))
        : []
      const filtered = dropToolResultEntries(entries, digests.byResult, referencedResultSeqs(entries), placeholder)
      entryList.push(...filtered.entries)
    } catch {
      // source 里的范围可能对应已被清掉的旧事件；跳过这一段，别让压缩本身失败。
    }
  }
  return {
    blocks: blockList.sort((a, b) => a.startSeq - b.startSeq),
    entries: entryList,
  }
}

/**
 * 检查点总量上限：先问引擎自己的解析（基类会返回 checkpointCap），再退回配置，最后用默认。
 * @param engine - 引擎实例。
 * @param prepared - 已计价快照。
 * @returns cap（编译器 token）。
 */
function resolveCap(engine, prepared) {
  const inherited = Number(engine?.effectiveMaxTokens?.(prepared?.shadowedTokenCount) ?? 0)
  if (Number.isFinite(inherited) && inherited > 0) return inherited
  const configured = Number(engine?.config?.checkpointCap ?? 0)
  if (Number.isFinite(configured) && configured > 0) return configured
  return DEFAULT_CAP
}

/**
 * 从已计价快照里取会话 id；拿不到就空串（报告退回全局那份，不按会话分）。
 * @param prepared - 已计价快照。
 * @returns 会话 id。
 */
function sessionIdOf(prepared) {
  const session = prepared?.session
  const id = session?.id ?? session?.sessionId ?? prepared?.sessionId ?? ''
  return String(id ?? '')
}

/** 小切日志：shadow/on 都追加，永不改会话。 */
function toolPruneLogPath() {
  const home = String(process.env.DSH_HOME ?? '').trim() || path.join(homedir(), '.dsh')
  const dir = path.join(home, 'fish-jiyu')
  mkdirSync(dir, { recursive: true })
  return path.join(dir, 'tool-prune-shadow.jsonl')
}

function appendToolPruneLog(row) {
  try {
    appendFileSync(toolPruneLogPath(), `${JSON.stringify(row)}\n`, 'utf8')
  } catch {
    /* 日志写不进去不能影响主流程 */
  }
}


export class FishLinearEngine extends DefaultEngine {
  /** 设置面板另开一节，别和 vcc、fold 抢同一个键。 */
  static SETTINGS_NAMESPACE = 'compaction-jiyu'

  constructor(ctx, config = {}) {
    super(ctx, config)
    // 小切是附加功能：任何配置/监听失败都退回 off，绝不能连累鲫鱼启动。
    this.toolPruneConfig = { mode: 'off' }
    try {
      // strategy 一起传进去：new 策略（event）下小切走独立模式（『已切』行文），legacy 不变。
      // 小切自己有 strategy（legacy/event）；没写才跟压缩策略走。
      this.toolPruneConfig = resolveToolPruneConfig({
        ...(config?.toolPrune ?? {}),
        strategy: String(config?.toolPrune?.strategy ?? config?.strategy ?? 'legacy'),
      })
      this._installToolPrune(ctx)
    } catch (error) {
      this.toolPruneConfig = { mode: 'off' }
      try {
        console.warn(`compaction-jiyu: tool prune disabled: ${String(error?.message ?? error)}`)
      } catch {
        /* 没有 stderr 也不能挂 */
      }
    }
  }

  /**
   * 工具结果即时小切入口（1.5.8-next 新时机）。
   * 挂在 tools/post-execute：每条工具结果执行完、下一次模型请求前逐条判断，
   * 不再使用回合收尾的 agent/turn-stopping。shadow 只计算并写日志，on 才替换 content。
   */
  _installToolPrune(ctx) {
    const mode = String(this.toolPruneConfig.mode ?? 'off')
    if (mode !== 'shadow' && mode !== 'on') return
    if (typeof ctx?.on !== 'function') return
    const register = () => {
      const onPostExecute = ctx.on('tools/post-execute', async (exec, result, next) => {
        const decision = await next()
        return this._pruneToolResultPostExecute(exec, result, decision)
      })
      return () => {
        try { onPostExecute?.() } catch { /* 已释放 */ }
      }
    }
    if (typeof ctx?.effect === 'function') ctx.effect(register)
    else register()
  }

  /** 单条工具结果的后处理：按 200 token / 25% 节省门槛决定是否替换为短预览。 */
  _pruneToolResultPostExecute(exec, result, decision) {
    try {
      if (!decision || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
      const mode = String(this.toolPruneConfig?.mode ?? 'off')
      if (mode !== 'on' && mode !== 'shadow') return decision
      const toolName = String(exec?.name ?? exec?.toolName ?? '')
      if (toolName === '') return decision
      const content = Array.isArray(decision?.content)
        ? decision.content
        : (Array.isArray(result?.content) ? result.content : [])
      const meta = decision?.meta ?? result?.meta ?? exec?.meta
      const session = exec?.agent?.session ?? exec?.session
      const sessionId = String(session?.id ?? '')
      const input = {
        toolName,
        arguments: exec?.arguments ?? exec?.args,
        content,
        isError: result?.isError === true || decision?.isError === true,
        exitCode: result?.exitCode ?? decision?.exitCode,
        meta,
        config: this.toolPruneConfig,
      }
      let plan = pruneToolResultImmediate(input)
      let archive = null
      let archiveError = ''
      if (mode === 'on' && plan.changed === true) {
        try {
          // 替换发生在结果写日志前：必须先落盘原文，再带 archiveId 重新核对 25% 收益门槛。
          archive = saveToolOutput({ sessionId, text: plan.originalText ?? '' })
          if (archive === null) {
            plan = { ...plan, changed: false, reason: 'archive-empty' }
          } else {
            const finalPlan = pruneToolResultImmediate({ ...input, archiveId: archive.id })
            if (finalPlan.changed === true) {
              plan = finalPlan
            } else {
              removeToolOutput({ id: archive.id, sessionId })
              archive = null
              plan = finalPlan
            }
          }
        } catch (error) {
          archiveError = String(error?.message ?? error)
          if (archive !== null) {
            try { removeToolOutput({ id: archive.id, sessionId }) } catch {}
            archive = null
          }
          plan = { ...plan, changed: false, reason: 'archive-failed' }
        }
      }
      const minTokens = Number(this.toolPruneConfig?.immediateMinTokens ?? 200)
      const shouldLog = mode === 'shadow' || plan.changed === true || Number(plan.tokens ?? 0) >= minTokens
      if (shouldLog) {
        appendToolPruneLog({
          at: new Date().toISOString(),
          hook: 'tools/post-execute',
          event: 'toolPrune',
          session: sessionId,
          turn: Number.isInteger(exec?.turn) ? exec.turn : undefined,
          step: Number.isInteger(exec?.step) ? exec.step : undefined,
          mode,
          tool: toolName,
          tokens: plan.tokens ?? 0,
          outputTokens: plan.outputTokens ?? 0,
          savedTokens: plan.saved ?? 0,
          savedRatio: plan.savedRatio ?? 0,
          minTokens,
          minSavedRatio: Number(this.toolPruneConfig?.immediateMinSavedRatio ?? 0.25),
          richContent: plan.richContent === true,
          archiveId: archive?.id ?? '',
          archiveError,
          applied: mode === 'on' && plan.changed === true,
          reason: plan.reason ?? '',
        })
      }
      if (mode !== 'on' || plan.changed !== true) return decision
      return { ...decision, kind: 'accept', content: plan.content }
    } catch (error) {
      try {
        console.warn(`compaction-jiyu: tool prune post-execute skipped: ${String(error?.message ?? error)}`)
      } catch {
        /* 日志不可用也不能挂 */
      }
      return decision
    }
  }

  /**
   * 压力触发的自动压缩可以被暂缓（这就是那一次否决权）；溢出触发的不拦，那是救命。
   * 暂缓状态由 tool.js 那个独立入口写入。
   * @param agent - 压缩上下文。
   * @param trigger - `pressure` 或 `context-overflow`。
   * @param signal - 取消信号。
   * @returns 压缩结果；暂缓中返回 null。
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (trigger === 'pressure' && isHeld()) {
      const state = holdState()
      try {
        console.warn(
          `compaction-jiyu: 自动压缩暂缓中，还剩 ${state.remainMinutes} 分钟${state.reason === '' ? '' : `（${state.reason}）`}`,
        )
      } catch {
        /* 没有 stderr 也不能影响判断 */
      }
      return null
    }
    return super.compactIfNeeded(agent, trigger, signal)
  }

  /**
   * 投影一次压缩。
   *
   * 触发与通道来自基类（事务、surface 协议）；条目由本包编译器按放宽的尺度
   * 重新编，所以近段拿到的是接近原话的行，而不是被默认尺度截过一遍的产物。
   *
   * @param prepared - 已计价的选择快照。
   * @param agent - 签名位（本引擎不派模型调用）。
   * @param signal - 取消信号。
   * @returns 检查点条目、统计、后端来源。
   */
  async compile(prepared, agent, signal) {
    // 成功路径不再先跑一遍基类全量编译：它的 entries 用不上，只为了 baseTokens 和回退。
    // 需要回退（投影失败/确实没压小）时才补跑，别每次压缩都多编一遍（2026-12-14 修）。
    let base = null
    const getBase = async () => {
      if (base === null) base = await super.compile(prepared, agent, signal)
      return base
    }
    const result = { provider: PROVIDER, model: MODEL }
    // 2026-11-27：删掉 `typeof compileNodes !== 'function'` 的跳过分支——render.js 是
    // 静态 `export function compileNodes`，这条永远是 false，留着只会让「跳过压缩」
    // 看起来像一种可能的运行状态（审查 A10）。
    const compileNodes = COMPILER.compileNodes
    try {
      signal?.throwIfAborted()
      // 两套策略只在压缩这一刻读一次；后面重建近段原文、摘要和投影都要用。
      const strategy = this.config?.strategy === 'event' ? 'event' : 'legacy'
      const cap = resolveCap(this, prepared)
      const digests = collectToolDigests(prepared)
      const nodes = collectCompileNodes(prepared)
      // 注入类节点：整条不进投影（内容每次重注入，折进来只是重复占预算）。
      // 2026-12-10（主人定）：所有快照都过滤，旧的快照没有用。
      const injectedSeqs = new Set()
      let injectedTokens = 0
      for (const node of nodes) {
        if (!INJECTED_SOURCE_KINDS.has(String(node.sourceKind ?? ''))) continue
        injectedSeqs.add(Number(node.seq))
        try {
          injectedTokens += estimateTokens(textOf(node.message))
        } catch {
          /* 读不出来就不计 */
        }
      }
      // 近段条目里把注入类整条剔掉（同一批 seq，来源已在 collectCompileNodes 里标好）。
      const keptEntries = (list) => (Array.isArray(list) ? list.filter((entry) => !injectedSeqs.has(Number(entry?.seq))) : [])
      // 未知块类型单独记账：白名单把这些块挡在上下文外，但必须让它可见。
      const unknownTypes = new Map()
      const collected = collectNodes(prepared, digests.byCall, unknownTypes).filter((node) => !injectedSeqs.has(Number(node.seq)))
      // 上一份检查点若带 event 近段范围，按范围重建原文块；只认最新那份检查点，
      // 免得更早的检查点元数据把同一段原文再带一遍。
      const latestCheckpoint = collected
        .filter((node) => node.cardSource === 'checkpoint')
        .reduce((best, node) => (best === null || Number(node.seq) > Number(best.seq) ? node : best), null)
      // 切回 legacy 也照样读：source 里的近段原文范围是上一轮 event 留下的，
      // 不该因为本轮换了策略就把上一轮还在近段的原文整段丢掉（2026-12-14 修）。
      const rawRanges = normalizeRawRanges(latestCheckpoint?.carryRawBlocks)
      let blocks = assignBlocks(collected)
      // 逐级退（2026-12-11 主人定）：把上一份检查点里的块行按原档位接在最前面。
      // 它们只在预算允许时活下来，降到头就出局——总量仍由三段份额卡住，不会雪球。
      const carried = collected
        .flatMap((node) => {
          if (Array.isArray(node.carryLines)) return parseCarriedBlocks(node.carryLines.join('\n\n'))
          if (typeof node.carryText !== 'string') return []
          return parseCarriedBlocks(node.carryText, { rawRanges: normalizeRawRanges(node.carryRawBlocks) })
        })
        .filter((block) => block.startSeq < Number(blocks[0]?.startSeq ?? Infinity))
        .sort((a, b) => a.startSeq - b.startSeq)
      for (const block of carried) blocks.unshift(block)
      if (nodes.length === 0 || blocks.length === 0) {
        return { ...result, linear: { skipped: 'empty-region' } }
      }
      // 近段按放宽尺度逐条编：这样投影的输入是「更接近原话」的行。
      const budget = {
        textTokens: Math.max(Number(this.config?.textTokens ?? 0), NEAR_TEXT_TOKENS),
        userTextTokens: Math.max(Number(this.config?.userTextTokens ?? 0), NEAR_USER_TOKENS),
        toolCallTokens: Number(this.config?.toolCallTokens ?? 0) || 128,
        toolResultExcerptTokens: Number(this.config?.toolResultExcerptTokens ?? 0),
      }
      const generous = compileNodes(nodes, { ...this.config, maxTokens: cap }, budget)
      // 上一轮近段原文按 source 里的范围重建；块和条目都按 carried=0 接回，继续走 FIFO。
      const carriedRaw = rawRanges.length > 0
        ? collectCarriedRaw(prepared, rawRanges, {
          budget,
          cap,
          config: this.config,
          compileNodes,
          placeholder: this.toolPruneConfig?.placeholder ?? CUT_PLACEHOLDER,
        })
        : { blocks: [], entries: [] }
      if (carriedRaw.blocks.length > 0) {
        blocks = [...blocks, ...carriedRaw.blocks].sort((a, b) => Number(a.startSeq) - Number(b.startSeq))
      }
      // 1.5.8-next：当前任务保护（默认开）和上下文目录（默认开）都只依赖 seq/turn，不调模型。
      const activeConfig = normalizeActiveProtection(this.config?.activeProtection ?? {})
      const directoryConfig = normalizeDirectoryConfig(this.config?.contextDirectory ?? {})
      const activeFromSeq = resolveActiveFromSeq(nodes, blocks, activeConfig)
      const generousTokens = Number(generous?.stats?.tokens ?? 0)
      // 正常路径没有基类编译结果；基线用放宽编译的 token（同配置下两者一致，
      // 只有基类被 cap 裁过时才会更小）。需要真正返回基类时再 getBase()。
      const baseTokens = generousTokens
      // target = 这次压缩想压到多少个 token（投影的预算上限）。
      //
      // 基准用「上限 × 阈值」，不是「窗口 × 阈值」——这两个数不同源，别混：
      //   要不要压   base.js:273  thresholdTokens = contextWindow × thresholdRatio
      //              本机 1M × 0.5 = 500k，超了才触发压缩
      //   压到多小   本行        triggerTokens   = checkpointCap × thresholdRatio
      //              本机 393,216 × 0.5 = 196,608，再乘 TARGET_SHARE 得 target 98,304
      // 默认配置 cap == 窗口时两者等价；本机 cap(393,216) < 窗口(1M)，
      // 所以 target 比「按窗口算」小（98,304 而非约 25 万）→ 压得更紧，不是 bug。
      //
      // 为什么挂在阈值而不是上限上：上限的一半可能还高于触发线，压完仍在线上面，
      // 会反复压。取阈值的一半，压完才落回线下。
      const threshold = clampRatio(Number(this.config?.thresholdRatio ?? DEFAULT_THRESHOLD))
      const triggerTokens = cap * threshold
      const targetTokens = Math.max(
        1024,
        Math.floor(
          Math.min(triggerTokens * TARGET_SHARE, Math.max(generousTokens, baseTokens) * SHRINK_KEEP),
        ),
      )
      // —— 卡片预算（2026-12-09 B 方案，主人定）
      // 上下文里同时最多三张卡（原文/事件/关键词各一张）。已经在检查点里的卡，
      // 是块正文的一部分，token 已经被各自那一档算进去了；唯一"加在预算之上"的是
      // 这次新生成的那一张，所以按它预留 1,200，从 target 里先扣掉。
      const CARD_CAP = 3
      // 默认与 lib/handoff.js 的 HANDOFF_DEFAULTS.maxTokens（700）对齐，别各写一个数。
      const CARD_RESERVE = Math.max(0, Math.min(2000, Number(this.config?.handoff?.maxTokens ?? HANDOFF_DEFAULTS.maxTokens) || HANDOFF_DEFAULTS.maxTokens))
      const handoffConfig = normalizeConfig(this.config?.handoff ?? {})
      // 只数来自上一份检查点的卡；shadow 允许生成但不注入，所以不占预留。
      const initialCardBudget = resolveCardBudget(countBlockCards(blocks), {
        mode: handoffConfig.mode,
        cap: CARD_CAP,
        reserve: CARD_RESERVE,
      })
      let cardsLive = initialCardBudget.live
      let cardsToPay = initialCardBudget.paid
      let willGenerateCardFinal = initialCardBudget.canGenerate
      let reserveTokens = initialCardBudget.reserve
      let effectiveTarget = Math.max(1024, targetTokens - reserveTokens)
      // 2026-12-10（主人定）：成功的工具结果不再进近段——它只是"当时看到的输出"，
      // 我做了什么已经写在话里；失败由 dropToolResultEntries 留一行 compactFailure。
      // 结果原文都在会话日志里，按 seq 可取回，所以这不是丢数据，只是不重复背一遍。
      const referencedResults = new Set()
      for (const entry of keptEntries(generous.entries)) {
        const hit = /->\s*result\s+(\d+)/.exec(String(entry?.text ?? ''))
        if (hit !== null) referencedResults.add(Number(hit[1]))
      }
      // 2026-12-11（主人定）：小切管"回合内给上下文看的那一行"，投影管"检查点里留什么"。
      // 两件事分开：工具结果、快照、『已切』汇总行、占位行，一律不进检查点。
      const filtered = dropToolResultEntries(
        keptEntries(generous.entries),
        digests.byResult,
        referencedResults,
        this.toolPruneConfig?.placeholder ?? CUT_PLACEHOLDER,
      )
      const resultFilter = filtered.stats
      // 调用行已在 filter 中全部移除。
      const currentEntrySeqs = new Set(filtered.entries.map((entry) => Number(entry?.seq)))
      const carriedRawEntries = carriedRaw.entries.filter((entry) => !currentEntrySeqs.has(Number(entry?.seq)))
      const projectionEntries = [...filtered.entries, ...carriedRawEntries]
      // —— 块摘要（可选，默认 off）：让模型把每块压成一句，事件行与检索索引都用它。
      // 先估一遍近段，只把预计会掉出近段的新块送去摘要；留在近段的块不调模型，
      // 否则摘要不进检查点正文，下一轮重建也带不走（2026-12-14 修）。
      // 五合一（2026-12-11 主人定）：连续 5 个回合并成一条事实，交给模型写一句。
      const groupSize = Number(normalizeSummaryConfig(this.config?.blockSummary ?? {}).groupBlocks ?? 5)
      const carriedBlocks = blocks.filter((block) => block.carried !== undefined)
      const freshBlocks = blocks.filter((block) => block.carried === undefined)
      const summaryTarget = resolveModelTarget(this.config?.blockSummary ?? {}, this.config?.handoff ?? {})
      const summaryConfig = {
        ...normalizeSummaryConfig(this.config?.blockSummary ?? {}),
        ...summaryTarget,
      }
      let summaryInfo = { status: 'skipped', reason: 'off', grouped: false }
      let blockSummaries = new Map()
      let summaryInput = []
      let summaryCoverage = 0
      const projectionOptions = (reserve, shareSet, extra = {}) => ({
        entries: projectionEntries,
        blocks,
        targetTokens,
        handoffReserve: reserve,
        estimate: estimateTokens,
        nearBlocks: DEFAULT_NEAR_BLOCKS,
        midMax: DEFAULT_MID_MAX,
        farWords: DEFAULT_FAR_WORDS,
        farShare: numberSetting(this.config?.farShare, DEFAULT_FAR_SHARE),
        factCap: numberSetting(this.config?.factCap, DEFAULT_FACT_CAP),
        keywordCap: numberSetting(
          this.config?.keywordCap,
          extra.keywordCapFallback ?? DEFAULT_KEYWORD_CAP,
        ),
        strategy,
        summaries: extra.summaries ?? new Map(),
        mergeKeys: extra.mergeKeys ?? null,
        mergedSummaries: extra.mergedSummaries ?? new Map(),
        nearShare: shareSet.near,
        midShare: shareSet.mid,
        keywordShare: shareSet.keyword,
        activeFromSeq,
      })
      let shares = eventShares(false, this.config ?? {})
      let previewShares = null
      let previewNearStarts = new Set()
      if (summaryConfig.mode === 'on' && strategy === 'event') {
        previewShares = eventShares(true, this.config ?? {})
        // 只做一次投影估算（不调模型），拿到预计近段原文块。
        const preview = projectRegion(projectionOptions(reserveTokens, previewShares))
        previewNearStarts = new Set((preview.stats.nearRawBlocks ?? []).map((range) => Number(range.start)))
        const nearFreshBlocks = []
        const candidates = []
        for (const block of freshBlocks) {
          if (previewNearStarts.has(Number(block.startSeq))) nearFreshBlocks.push(block)
          else candidates.push(block)
        }
        const groupedCandidates = groupBlocksForFacts(candidates, groupSize)
        blocks = [...carriedBlocks, ...groupedCandidates, ...nearFreshBlocks]
        // 独立检查点卡片块不送模型；继承块本来就不在这里。
        summaryInput = groupedCandidates.filter((block) => block.checkpointCard !== true)
        try {
          const llmForSummary = typeof this.ctx?.get === 'function' ? this.ctx.get('llm') : undefined
          const out = await summarizeBlocks({ blocks: summaryInput, config: summaryConfig, llm: llmForSummary, signal })
          blockSummaries = out.summaries
          summaryInfo = {
            status: out.status,
            reason: out.reason ?? '',
            batches: out.batches ?? 0,
            written: out.written ?? 0,
            elapsedMs: out.elapsedMs ?? 0,
            grouped: true,
          }
        } catch (error) {
          summaryInfo = { status: 'error', reason: String(error?.message ?? error).slice(0, 120), grouped: true }
        }
        // 摘要挂到块上：分档、关键词提取、关键词行渲染都靠 block.summary 判断。
        for (const block of blocks) {
          const key = `${Number(block.startSeq)}-${Number(block.endSeq) - 1}`
          const said = blockSummaries.get(key)
          if (typeof said === 'string' && said !== '') block.summary = said
        }
        // 没拿到摘要的组拆回一回合一条；整批失败则全部回到原始 fresh 块。
        if (blockSummaries.size === 0) {
          blocks = [...carriedBlocks, ...freshBlocks]
          summaryInfo = { ...summaryInfo, grouped: false }
        } else {
          blocks = blocks.flatMap((block) => {
            if (block.grouped === undefined || block.summary !== undefined) return [block]
            return Array.isArray(block.members) && block.members.length > 0 ? block.members : [block]
          })
        }
        summaryCoverage = summaryInput.length === 0 ? 0 : blockSummaries.size / summaryInput.length
        shares = eventShares(summaryCoverage >= 0.5, this.config ?? {})
      }
      // —— 事件合并（分层：摘要之后、降级之前）。只把"有摘要的事件行"丢给模型判同题，
      // 它说能并的才并；它说没有/调用失败，投影就照常降级。见 lib/event-merge.js。
      let mergeInfo = { status: 'skipped', reason: 'off' }
      let mergeKeys = null
      let mergedSummaries = new Map()
      if (strategy === 'event' && blockSummaries.size >= 2 && typeof this.ctx?.get === 'function') {
        let mergeNearStarts = previewNearStarts
        // 模型失败时份额会从 69/20/10 退回 79/15/5，近段变大；重新估一次，
        // 别把已经回到近段的摘要再拿去合并（2026-12-14 修）。
        if (previewShares !== null && Number(shares.near) !== Number(previewShares.near)) {
          const nearPreview = projectRegion(projectionOptions(reserveTokens, shares))
          mergeNearStarts = new Set((nearPreview.stats.nearRawBlocks ?? []).map((range) => Number(range.start)))
        }
        const lines = []
        for (const block of blocks) {
          if (mergeNearStarts.has(Number(block.startSeq))) continue
          const from = Number(block.startSeq)
          const to = Number(block.endSeq) - 1
          const said = blockSummaries.get(`${from}-${to}`)
          if (typeof said !== 'string' || said === '') continue
          lines.push({ from, to, text: said, key: eventKey(from, to) })
        }
        if (lines.length >= 2) {
          try {
            const outMerge = await mergeEvents({
              // 只把"相邻且都有摘要"的段交给模型，避免让它串过没摘要的块。
              lines: lines.map((line) => ({ from: line.from, to: line.to, text: line.text })),
              config: { ...normalizeMergeConfig(this.config?.blockSummary ?? {}) },
              llm: this.ctx.get('llm'),
              signal,
            })
            // F4：模型跑通了就是"它说没得并"，要传空 Map 挡住词重合兜底；
            // 只有调用失败/没模型时才留 null（表示"这次没有模型判断"，退回老规则）。
            if (outMerge.status === 'ok') mergeKeys = new Map()
            if (outMerge.pairs.length > 0) {
              // 只认真正首尾相接的对：中间有块没摘要时，lines 里相邻的两条在实际事件里可能隔着东西，
              // 照模型给的序号并会把"没被批准的那一对"并掉（2026-12-09 自查发现）。
              const usable = outMerge.pairs.filter(([i, j]) => lines[j].from === lines[i].to + 1)
              // 存成 Map：投影不只认"前一条"，还要核对后一条正是模型给的那条（见 lib/linear.js）。
              mergeKeys = new Map(usable.map(([i, j]) => [
                eventKey(lines[i].from, lines[i].to),
                eventKey(lines[j].from, lines[j].to),
              ]))
              // 第二跳：让模型把每对合成一句（同类事件，精度掉不了多少，但省字）。
              // 失败就退回"A；B"直接拼，投影那边已经兜住了。
              const items = usable.map(([i, j]) => ({
                from: lines[i].from,
                to: lines[j].to,
                a: lines[i].text,
                b: lines[j].text,
              }))
              const outRewrite = await mergeSentences({
                items,
                config: normalizeMergeConfig(this.config?.blockSummary ?? {}),
                llm: this.ctx.get('llm'),
                signal,
              })
              mergedSummaries = outRewrite.merged
              mergeInfo.rewritten = outRewrite.merged.size
              mergeInfo.rewriteStatus = outRewrite.status
            }
            mergeInfo = { ...mergeInfo, status: outMerge.status, pairs: outMerge.pairs.length, elapsedMs: outMerge.elapsedMs ?? 0 }
          } catch (error) {
            mergeInfo = { status: 'error', reason: String(error?.message ?? error).slice(0, 80) }
          }
        }
      }
      const projectOnce = (reserve) => projectRegion(projectionOptions(reserve, shares, {
        summaries: blockSummaries,
        mergeKeys,
        mergedSummaries,
        // 2026-12-11（主人定）：用模型时关键词份额 10%，一行能放更多词——
        // 一行给 24 token 只够两个词，合并 5/10 回合的词会被裁掉。
        // 所以模型模式下按"更宽的一行"给（默认 60 token ≈ 8~10 个词），
        // 配置里显式写 keywordCap 仍然优先。
        keywordCapFallback: blockSummaries.size > 0 ? DEFAULT_KEYWORD_CAP * 2.5 : DEFAULT_KEYWORD_CAP,
      }))
      let projectedFinal = projectOnce(reserveTokens)
      // 先按来源估计投影一次，再按真渲染结果复核；预算变化时最多重投影一次。
      const rendered1 = countCardsInEntries(projectedFinal.entries)
      const budget1 = resolveCardBudget(rendered1, { mode: handoffConfig.mode, cap: CARD_CAP, reserve: CARD_RESERVE })
      cardsLive = budget1.live
      cardsToPay = budget1.paid
      willGenerateCardFinal = budget1.canGenerate
      if (budget1.reserve !== reserveTokens) {
        reserveTokens = budget1.reserve
        effectiveTarget = Math.max(1024, targetTokens - reserveTokens)
        projectedFinal = projectOnce(reserveTokens)
        const rendered2 = countCardsInEntries(projectedFinal.entries)
        const budget2 = resolveCardBudget(rendered2, { mode: handoffConfig.mode, cap: CARD_CAP, reserve: CARD_RESERVE })
        cardsLive = budget2.live
        cardsToPay = budget2.paid
        willGenerateCardFinal = budget2.canGenerate
        reserveTokens = budget2.reserve
        effectiveTarget = Math.max(1024, targetTokens - reserveTokens)
      }
      // —— 操作账本：只记本次压缩窗口里的文件/命令/失败/产物。
      // 不读旧账本、不继承、不判断重要性；没有工具调用就是空串。
      const ledger = strategy === 'event'
        ? { text: '', rows: [], stats: { files: 0, commands: 0, failures: 0, artifacts: 0 } }
        : collectOperationLedger(prepared)
      const ledgerText = ledger.text
      // —— 会话体量提醒：过 6 万条就顶一行，平时不占字。
      // 2026-11-24 为什么放在压缩时：体积没有天花板，真正的墙是日志解析与内存，
      // 而这个信号不会自己冒出来——每次压缩是唯一稳定能看到 seqTo 的时刻。
      const sessionMaxSeq = (() => {
        try {
          const live = prepared?.session
          const events = typeof live?.snapshotEvents === 'function' ? live.snapshotEvents() : live?.events
          if (Array.isArray(events)) {
            return events.reduce((m, event) => Math.max(m, Number(event?.seq ?? 0) || 0), 0)
          }
          const last = Number(live?.lastSeq ?? live?.seq ?? 0)
          return Number.isFinite(last) ? Math.max(0, last) : 0
        } catch {
          return 0
        }
      })()
      const maxSeq = Math.max(
        nodes.reduce((m, node) => Math.max(m, Number(node?.seq ?? 0) || 0), 0),
        sessionMaxSeq,
      )
      const alertText = sessionAlert(maxSeq) + unknownAlert(unknownTypes)
      // 顺序：提醒先进，账本再进，所以账本永远在最前。
      // 逐级退记账：继承块有几条、仍留原文几条、落成事实行/关键词行各几条、几条被界桩吃掉（2026-12-11）。
      // 2026-12-14：继承块包括上一轮原文重建的 carried=0 块，不能只统计正文解析出的 1/2 块。
      const demotionStats = (() => {
        const inheritedByStart = new Map()
        for (const block of [...carried, ...carriedRaw.blocks]) {
          const start = Number(block?.startSeq)
          if (!Number.isFinite(start) || inheritedByStart.has(start)) continue
          inheritedByStart.set(start, block)
        }
        const inherited = [...inheritedByStart.values()]
        if (inherited.length === 0) return null
        const out = { carried: inherited.length, asRaw: 0, asFact: 0, asKeyword: 0, evicted: 0 }
        const nearRawStarts = new Set((projectedFinal.stats.nearRawBlocks ?? []).map((range) => Number(range.start)))
        const classified = new Set()
        for (const block of inherited) {
          if (nearRawStarts.has(Number(block.startSeq))) {
            out.asRaw += 1
            classified.add(Number(block.startSeq))
          }
        }
        // 先认界桩：一条界桩覆盖的区间可能包含多个继承块，不能按 start 等值只记一个。
        for (const entry of projectedFinal.entries) {
          const text = String(entry?.text ?? '')
          if (!text.includes('【界桩】')) continue
          const span = blockSpanOf(text)
          if (span === null) continue
          for (const block of inherited) {
            const start = Number(block.startSeq)
            if (classified.has(start)) continue
            if (start >= span.start && start < span.end) {
              classified.add(start)
              out.evicted += 1
            }
          }
        }
        for (const entry of projectedFinal.entries) {
          const span = blockSpanOf(entry?.text)
          if (span === null || !inheritedByStart.has(span.start) || classified.has(span.start)) continue
          const text = String(entry.text)
          classified.add(span.start)
          if (text.includes('词：')) out.asKeyword += 1
          // 旧式纯指针不算事实行。
          else if (/^\[块 seq \d+(?:-\d+)?\] 原文按 seq 取回/.test(text.trim())) out.evicted += 1
          else out.asFact += 1
        }
        // 既没留原文、也没被任何输出行覆盖的继承块才算彻底出局；不反向覆盖上面已记的 evicted。
        for (const block of inherited) {
          const start = Number(block.startSeq)
          if (classified.has(start)) continue
          classified.add(start)
          out.evicted += 1
        }
        return out
      })()
      const withAlert = prependEntry(projectedFinal.entries, alertText, maxSeq, 'alert')
      const entries = prependEntry(withAlert, ledgerText, Number(prepared?.shadowedSeqs?.[0] ?? 0), 'ledger')
      const ledgerTokens = ledgerText === '' ? 0 : estimateTokens(ledgerText)
      const alertTokens = alertText === '' ? 0 : estimateTokens(alertText)
      // 1.5.8-next：上下文目录放在检查点最前，只展示最终仍保留的区间和档位。
      const directory = directoryConfig.mode === 'off'
        ? { text: '', rows: [], tokens: 0 }
        : buildContextDirectory({
          blocks,
          stats: projectedFinal.stats,
          activeFromSeq,
          config: directoryConfig,
          meter: estimateTokens,
        })
      const directoryTokens = directory.text === '' ? 0 : estimateTokens(directory.text)
      const withDirectory = directory.text === ''
        ? entries
        : prependEntry(entries, directory.text, Number(prepared?.shadowedSeqs?.[0] ?? 0), 'directory')
      // —— 边界 handoff（默认 off）：把本次被压区间的对话交给模型挑摘录，塞进新 checkpoint 末尾。
      // 实测（30 次真实压缩，29 次）区间第一条就是上一次的 checkpoint，所以"被压区间"≈"上次留下的近段"。
      // 只挑不改（每条必须是原文子串）；任何失败都退回"无 H"，不让压缩失败。
      let handoffInfo = { status: 'skipped', reason: 'off' }
      let entriesFinal = withDirectory
      let handoffTokens = 0
      if (handoffConfig.mode !== 'off' && !willGenerateCardFinal) {
        handoffInfo = { status: 'skipped', reason: 'card-cap' }
      } else if (handoffConfig.mode !== 'off') {
        try {
          const pool = buildDialoguePool(nodes)
          const ctx = this.ctx
          const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
          const shadowed = Array.isArray(prepared?.shadowedSeqs) ? prepared.shadowedSeqs : []
          const out = await generateCard({
            pool,
            fromSeq: Number(shadowed[0] ?? 0),
            toSeq: Number(shadowed[shadowed.length - 1] ?? 0),
            targetTokens,
            config: this.config?.handoff ?? {},
            llm,
            provider: String(this.config?.handoff?.provider ?? ''),
            model: String(this.config?.handoff?.model ?? ''),
            signal,
          })
          handoffInfo = { status: out.status, reason: out.reason ?? '', tokens: out.tokens ?? 0, dropped: out.dropped ?? 0, truncated: out.truncated === true }
          // 诊断：失败时留一段模型原样输出（≤200 字），shadow 阶段靠它定位。
          if (typeof out.raw === 'string' && out.raw !== '') handoffInfo.raw = out.raw
          // 2026-12-05：no-picks 两次都拿不到正文，加三项诊断看是"没想完"还是"没说话"。
          if (typeof out.elapsedMs === 'number') handoffInfo.elapsedMs = out.elapsedMs
          if (typeof out.outChars === 'number') handoffInfo.outChars = out.outChars
          if (out.aborted === true) handoffInfo.aborted = true
          if (typeof out.stop === 'string' && out.stop !== '') handoffInfo.stop = out.stop
          // 2026-12-05（审查 C1）：光看 status 分不清卡在预算还是池子，也看不到卡片质量。
          handoffInfo.mode = handoffConfig.mode
          handoffInfo.poolLines = pool.length
          if (typeof out.message === 'string' && out.message !== '') handoffInfo.message = out.message
          if (typeof out.picks === 'number') handoffInfo.picks = out.picks
          if (typeof out.rows === 'number') handoffInfo.rows = out.rows
          // shadow 不注入，但要把卡片正文留一份，否则"有没有出卡"之外什么都评不了。
          if (handoffConfig.mode === 'shadow' && out.status === 'generated' && out.text !== '') {
            handoffInfo.preview = String(out.text).slice(0, 500)
          }
          if (out.status === 'generated' && out.text !== '') {
            handoffTokens = estimateHandoffTokens(out.text)
            if (handoffConfig.mode === 'on') {
              // 内容对应的是区间最新边界，seq 就该用最新那条；原来挂最旧的，统计会偏。
              const anchorSeq = Number(shadowed[shadowed.length - 1] ?? shadowed[0] ?? 0)
              entriesFinal = [...withDirectory, { seq: anchorSeq, kind: 'handoff', text: out.text }]
            }
          }
        } catch (error) {
          handoffInfo = { status: 'error', reason: String(error?.message ?? error).slice(0, 120) }
        }
      }
      const after = projectedFinal.stats.tokens + ledgerTokens + alertTokens + directoryTokens + (handoffConfig.mode === 'on' ? handoffTokens : 0)
      // 压不掉还不如不压：只有真的接近基线时才补跑基类，交回它的原样结果。
      if (baseTokens > 0 && after >= baseTokens * 0.98) {
        const fallback = await getBase()
        return {
          ...fallback,
          provider: PROVIDER,
          model: MODEL,
          linear: { skipped: 'not-smaller', baseTokens: Number(fallback?.stats?.tokens ?? baseTokens), generousTokens, after },
        }
      }
      // 留一份决策报告给 jiyu_inspect 读：每块落在哪一档、为什么。
      // 顺带记下这次盖住的 seq 范围，被折掉的原文按区间回原始日志取。
      const seqs = projectedFinal.entries.map((entry) => Number(entry?.seq)).filter((n) => Number.isFinite(n) && n >= 0)
      writeReport(
        makeReport({
          session: sessionIdOf(prepared),
          provider: PROVIDER,
          cap,
          target: targetTokens,
          effectiveTarget,
          before: baseTokens,
          after,
          stats: projectedFinal.stats,
          strategy,
          cards: { live: cardsLive, paid: cardsToPay, cap: CARD_CAP, reserve: reserveTokens, generated: willGenerateCardFinal },
          // 2026-12-10：注入类消息（运行时上下文/记忆体快照/技能目录等）整条不进上下文，这里记账。
          filteredInjects: { count: injectedSeqs.size, tokens: injectedTokens },
          // 2026-12-10（主人定）：成功的工具结果不进近段、不进事实行，这里记账看省了多少。
          filteredToolResults: resultFilter,
          // 逐级退记账（2026-12-11）：继承块有几条、这一轮各降了几档、几条被界桩吃掉。
          demotions: demotionStats,
          // 四档之外的两块，单独记账：报告才能自己证明「四档 + 账本 + 提醒 = 压后」。
          ledgerTokens,
          alertTokens,
          directoryTokens,
          contextDirectory: {
            mode: directoryConfig.mode,
            rows: directory.rows.length,
            tokens: directoryTokens,
          },
          activeProtection: {
            mode: activeConfig.mode,
            turns: activeConfig.turns,
            activeFromSeq,
            blocks: activeFromSeq === null ? 0 : blocks.filter((block) => Number(block?.endSeq) > activeFromSeq).length,
          },
          // base.compile() 的返回里没有 shadowedRange（它由事务在提交后补上），
          // 所以这里用 prepared 上的真实值，别写一个恒 null 的字段。
          shadowed: {
            start: Number(prepared?.shadowedSeqs?.[0] ?? 0),
            end: Number(prepared?.shadowedSeqs?.[prepared?.shadowedSeqs?.length - 1] ?? 0),
            tokens: Number(prepared?.shadowedTokenCount ?? 0),
          },
          // 不用展开：条目上万时 Math.min(...seqs) 会爆调用栈
          // 2026-11-22 实测约 13 万条抛 RangeError，且会被 compile() 的 catch 吞掉，
          // 表现为「投影静默跳过」——没有任何报错，只是这一次没压。
          // 验：node -e "Math.min(...new Array(130000).fill(1))" 会抛，reduce 不会
          seqFrom: seqs.length ? seqs.reduce((a, b) => (a < b ? a : b)) : 0,
          seqTo: seqs.length ? seqs.reduce((a, b) => (a > b ? a : b)) : 0,
          sessionEvents: maxSeq,
          blockTypes: Object.fromEntries(unknownTypes),
          ledger: ledger.rows.length === 0 ? null : ledger,
          handoff: handoffInfo,
          blockSummary: { ...summaryInfo, shares, coverage: Number(summaryCoverage.toFixed(2)) },
          eventMerge: mergeInfo,
          // 旧字段保留为 null，兼容读 constraints 的旧读者。
          constraints: null,
          constraintTokens: 0,
        }),
      )
      // 块级检索索引：只落本机 side 文件，不进检查点（见 lib/block-index.js 头部实测）。
      // 放在报告之后：报告失败也不影响压缩，索引失败更不该影响。
      // 索引按"真发出去的行"建：合并后的行区间就是索引区间，取回才不会只拿到一半。
      saveBlockIndex(buildIndexFromEntries(projectedFinal.entries, blocks), sessionIdOf(prepared))
      // 新策略的近段原文块：把 seq 范围随检查点写进 source，下一轮按范围把原文块接回来。
      // 只存范围，不复制正文；正文下一轮从会话日志的原始事件重建。
      const rawBlocks = checkpointRawBlocks(strategy, projectedFinal)
      return {
        ...result,
        rawBlocks,
        carriedLines: Array.isArray(projectedFinal.carriedLines) ? projectedFinal.carriedLines : [],
        entries: entriesFinal,
        capped: after > cap,
        stats: { ...generous.stats, tokens: after, entries: entriesFinal.length },
        linear: {
          strategy,
          cardsLive,
          cardsToPay,
          reserveTokens,
          baseTokens,
          generousTokens,
          after,
          cap,
          targetTokens,
          blocks: blocks.length,
          near: projectedFinal.stats.near,
          mid: projectedFinal.stats.mid,
          far: projectedFinal.stats.far,
          indexWords: projectedFinal.stats.indexWords,
          ledger: ledger.rows.length,
          ledgerFiles: ledger.stats.files,
          ledgerCommands: ledger.stats.commands,
          ledgerFailures: ledger.stats.failures,
          ledgerArtifacts: ledger.stats.artifacts,
          ledgerTokens,
          directoryTokens,
          activeFromSeq,
          alert: alertText !== '',
        },
      }
    } catch (error) {
      // 投影失败不能连累压缩本身：退回基类的原样结果。
      // 2026-12-10：但"静默"本身就是事故源——01:25 与 17:47 两次投影都因一个 TDZ 引用悄悄跳过，
      // 报告没写、索引没写，只看数字根本发现不了。所以除了 stderr，再往本机落一行。
      const skipReason = String(error?.message ?? error)
      try {
        console.warn(`compaction-jiyu: projection skipped: ${skipReason}`)
      } catch {
        /* 没 stderr 也不能挂 */
      }
      try {
        const dir = reportDir()
        mkdirSync(dir, { recursive: true })
        appendFileSync(
          path.join(dir, 'skip.log'),
          `${new Date().toISOString()} | ${skipReason}\n`,
        )
      } catch {
        /* 写不进去也不能挂 */
      }
      try {
        const fallback = await getBase()
        return { ...fallback, provider: PROVIDER, model: MODEL }
      } catch {
        // 基类也失败（比如压缩已被取消）时，保留最初的投影错误，别把它盖掉。
        throw error
      }
    }
  }
}

/** 供离线测试直接引用（不经过宿主）。 */
export {
  assignBlocks,
  projectRegion,
  buildIndexLine,
  collectNodes,
  collectToolDigests,
  eventAt,
  estimateTokens,
  collectCompileNodes,
  resolveCap,
}

/**
 * 插件级 Config：宿主拿它校验 entry 里那段 config。
 * 之前只给了类的 static Config，模块没导出——loader 读不到 schema 就跳过整条 entry，
 * 表现成「开关是开的、引擎没激活」。这条必须留在模块顶层。
 */
export const Config = FishLinearEngine.Config

export default FishLinearEngine
