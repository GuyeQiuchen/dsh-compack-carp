/**
 * 工具输出小切。
 *
 * 1.5.8-next 起，Engine 挂的是 tools/post-execute，对每条工具结果逐条即时判断：
 * 文本 ≥ immediateMinTokens（默认 200）且替换后至少少 immediateMinSavedRatio（默认 25%）
 * 才换成 [已卸载] 短预览；legacy / event 两个模式都走这一入口。
 * 替换发生在结果写入会话日志之前，原文由 Engine 调用 lib/tool-archive.js 先落盘，
 * 预览带 回查：jiyu_recall id=<id>，供模型按关键词定位或分页读回全文。
 *
 * 文件后半部分保留了 1.5.8-next 之前的回合末整批采集函数（collect/select/apply），
 * 仅作兼容与回归测试用途，Engine 不再调用。mode=off 完全不动作；shadow 只计算不写；
 * on 才真正替换 tools/post-execute 返回的内容。
 */
import { estimateEntryTokens } from './compiler/tokens.js'
import { sessionEvents } from './engine/session-compat.js'
import { hasNoPruneMarker } from './no-prune-marker.js'

export const TOOL_PRUNE_DEFAULTS = {
  // 2026-12-11（主人定）：新策略（event）下小切单独走一套——按**整回合合计**判定：
  // 一回合里除"我的回答"和"快照"之外的内容加起来过门槛就整刀切，失败不看体积一律切。
  // 默认 false：只有在 strategy === 'event'（或显式 eventMode: true）时才启用，
  // legacy 行为一字不动。
  eventMode: false,
  // 2026-12-11（主人定）：event 模式下不再按工具白名单挑，改成"每回合按体积一刀切"——
  // 这一回合里成功的那批内容**合计**到这个 token 数，就整刀全切（小片段也一起切）；
  // 合计不到就不切。失败无论大小都切。
  eventModeMinTokens: 2000,
  // 1.5.8-next：大输出不再只留一行指针，而是短预览 + seq 回取入口。
  // legacy 默认开；event 模式为了保持「整回合一行」的极简形态默认不开，需要时显式 eventPreview: true。
  preview: true,
  eventPreview: false,
  previewHeadLines: 3,
  previewTailLines: 2,
  previewHeadChars: 220,
  previewTailChars: 120,
  // 分类型预览的硬上限；超出时保留完整头部，按预算少列条目并注明还有多少未列。
  previewMaxTokens: 900,
  previewMinSaved: 100,
  // 1.5.8-next（新时机）：tools/post-execute 逐条即时卸载的统一门槛。
  // 低于该 token 数不处理；处理后至少比原文少这个比例才替换。
  immediateMinTokens: 200,
  immediateMinSavedRatio: 0.25,
  // 同一回合其余被切结果留下的占位行样式（2026-12-11 主人定：可配）。
  // 支持 {seq} {tool} {action}；默认『QAQ』（原默认『〃』太像两点、不好看）。
  placeholder: '『QAQ』',
  // off | shadow | on。2026-12-10（主人定）：对外只有 on / off 两档；
  // shadow（只算不写，看"本来会切哪些"）仅供测试与诊断，面板与文档都不暴露它，
  // 别再把它加回面板或当成用户可选项。
  //
  // 2026-12-04：默认开。
  // 依据：本地 on 下连续 5 次真实应用（applied ≥ 1）、failed 全空、会话无 corruption；
  // 溯那边也已验证 on 不出问题。1.4.0 的写入位置 bug 已在 1.4.1 修到 agent/turn-stopping。
  // 不想用就配 toolPrune: { mode: 'off' }。
  mode: 'on',
  minTokens: 1500,
  // 每回合最多切几条：只对 legacy 生效。event 模式是"整回合一刀"，
  // 多少条都换（2026-12-11 主人定：几条小片段加起来过门槛就得一起斩）。
  maxResultsPerTurn: 12,
  maxTokensPerTurn: 30000,
  keepTurns: 0,
  // 只切这些工具；写成前缀时匹配 mcp__phone__*。
  // 2026-12-05：加入 read / grep——它们才是最大最冷的一类（本机实测 read 中位 6,328 token）。
  tools: ['bash', 'pwsh', 'web_fetch', 'web_search', 'read', 'grep', 'mcp__phone__screen', 'mcp__phone__collect', 'mcp__phone__scroll'],
  // 按工具覆盖 minTokens：read/grep 门槛 6,000。
  // 依据（2026-12-05 实测本机 23 次 read）：5,559–17,179 全是 /tmp 转储，
  // 4,509 以下才是源码和文档；6,000 正好卡在这条线中间，回放切中 10 条、省 9.5 万 token。
  // 门槛再高到 8,000 就几乎什么都切不到（中位数 6,328）。
  minTokensByTool: { read: 6000, grep: 6000 },
  // 即使名称再像，也永不切这些工具。
  protectedTools: ['write', 'edit', 'present', 'glob', 'todo_write', 'ask_user_question', 'skill'],
  // bash 里这些命令通常是“读证据”，先不切；只切跑脚本/网络/构建类的大输出。
  // 2026-12-06（主人定）：读文件类不再整体保护。依据：我读代码基本走 sed/grep，
  // 而即便结果还在上下文里，下一轮也会重新读盘上的文件——留着不构成记忆，只占窗口。
  // 本会话实测：sed/grep 类 >=800 token 的结果 101 条 / 160k token，全被这条保护挡着没切。
  fileReadCommands: ['sed', 'cat', 'head', 'tail', 'grep', 'rg', 'awk'],
  // 读文件类的门槛：3,000（比普通 bash 1,500 高，比 read 6,000 低）。
  bashFileReadMinTokens: 3000,
  // 2026-12-10（照溯的本机补丁同步）：允许「没有退出码」的 shell 结果参与裁剪。
  // 本地子进程路径（dsh-subprocess-local）不写 meta['dsh-go/companion-result']，
  // 于是 exitCode 恒为 undefined，pwsh/bash 全被下面 `isShell && exitCode === undefined` 挡住。
  // 打开后：仅在 isError !== true 时放行；非零退出码仍然拒绝。
  // 本机实测（197 个会话日志）：无退出码的结果 74 条，中位 21 token、最大 1,955，
  // 过 1,500 门槛的只有 1 条——所以这个开关影响很小，默认关。
  allowMissingExit: false,
  protectedCommands: ['find', 'ls', 'git diff', 'git show', 'npm test', 'pnpm test', 'node --test'],
  minSaved: 800,
  minSavedRatio: 0.35,
  minPrefixShare: 0.5,
  // 旧屏过期通道：当前回合读到了新屏时，更早的屏幕即使不大也可切。
  staleScreens: false,
  staleScreenMinTokens: 200,
  // bash 按“在干什么”分：查询/脚本输出可以比普通大输出更早切。
  bashQueryMinTokens: 1500,
  queryCommands: ['node', 'python3', 'python', 'gh', 'curl', 'wget', 'npm view', 'npm info', 'pnpm view'],
}

const PROTECTED_PREFIXES = ['mem_', 'schedule_', 'job_', 'chat_', 'subagent']

function numberOr(value, fallback) {
  // YAML 的空值（null）、空串和布尔值都不能当 0 用，否则门槛会反转。
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 合并配置，数组按用户值覆盖；不改变默认对象。
 *  非对象输入按空配置处理；空数组表示“这一类都不切”，不能回退成默认值。
 */
function positiveNumberOr(value, fallback) {
  const n = numberOr(value, fallback)
  return n > 0 ? n : fallback
}

function ratioOr(value, fallback) {
  return Math.min(1, Math.max(0, numberOr(value, fallback)))
}

export function resolveToolPruneConfig(config = {}) {
  const source = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {}
  // 2026-12-06 修：兜底原来写死 'off'，把 TOOL_PRUNE_DEFAULTS.mode='on' 变成死代码，
  // 更新日志宣称的"默认开"从未生效。改为跟随默认对象；未知/拼错的 mode 仍按 off（见下）。
  const rawMode = String(source.mode ?? TOOL_PRUNE_DEFAULTS.mode).trim()
  return {
    ...TOOL_PRUNE_DEFAULTS,
    ...source,
    // 显式 eventMode 优先；否则跟着策略走（strategy: 'event' 才启用）。
    eventMode: source.eventMode === true || (source.eventMode !== false && String(source.strategy ?? '') === 'event'),
    eventModeMinTokens: positiveNumberOr(source.eventModeMinTokens, TOOL_PRUNE_DEFAULTS.eventModeMinTokens),
    preview: source.preview !== false,
    eventPreview: source.eventPreview === true,
    previewHeadLines: positiveNumberOr(source.previewHeadLines, TOOL_PRUNE_DEFAULTS.previewHeadLines),
    previewTailLines: positiveNumberOr(source.previewTailLines, TOOL_PRUNE_DEFAULTS.previewTailLines),
    previewHeadChars: positiveNumberOr(source.previewHeadChars, TOOL_PRUNE_DEFAULTS.previewHeadChars),
    previewTailChars: positiveNumberOr(source.previewTailChars, TOOL_PRUNE_DEFAULTS.previewTailChars),
    previewMaxTokens: positiveNumberOr(source.previewMaxTokens, TOOL_PRUNE_DEFAULTS.previewMaxTokens),
    previewMinSaved: Math.max(0, numberOr(source.previewMinSaved, TOOL_PRUNE_DEFAULTS.previewMinSaved)),
    immediateMinTokens: positiveNumberOr(source.immediateMinTokens, TOOL_PRUNE_DEFAULTS.immediateMinTokens),
    immediateMinSavedRatio: ratioOr(source.immediateMinSavedRatio, TOOL_PRUNE_DEFAULTS.immediateMinSavedRatio),
    placeholder: String(source.placeholder ?? TOOL_PRUNE_DEFAULTS.placeholder),
    // 未知/大小写不符的 mode 一律按 off，绝不因为拼错而意外打开写入。
    mode: rawMode === 'shadow' || rawMode === 'on' ? rawMode : 'off',
    minTokens: positiveNumberOr(source.minTokens, TOOL_PRUNE_DEFAULTS.minTokens),
    minTokensByTool: { ...TOOL_PRUNE_DEFAULTS.minTokensByTool, ...(source.minTokensByTool ?? {}) },
    maxResultsPerTurn: positiveNumberOr(source.maxResultsPerTurn, TOOL_PRUNE_DEFAULTS.maxResultsPerTurn),
    maxTokensPerTurn: positiveNumberOr(source.maxTokensPerTurn, TOOL_PRUNE_DEFAULTS.maxTokensPerTurn),
    bashQueryMinTokens: positiveNumberOr(source.bashQueryMinTokens, TOOL_PRUNE_DEFAULTS.bashQueryMinTokens),
    staleScreenMinTokens: positiveNumberOr(source.staleScreenMinTokens, TOOL_PRUNE_DEFAULTS.staleScreenMinTokens),
    minSaved: Math.max(0, numberOr(source.minSaved, TOOL_PRUNE_DEFAULTS.minSaved)),
    minSavedRatio: ratioOr(source.minSavedRatio, TOOL_PRUNE_DEFAULTS.minSavedRatio),
    minPrefixShare: ratioOr(source.minPrefixShare, TOOL_PRUNE_DEFAULTS.minPrefixShare),
    tools: Array.isArray(source.tools) ? [...source.tools] : [...TOOL_PRUNE_DEFAULTS.tools],
    protectedTools: Array.isArray(source.protectedTools) ? [...source.protectedTools] : [...TOOL_PRUNE_DEFAULTS.protectedTools],
    fileReadCommands: Array.isArray(source.fileReadCommands) ? [...source.fileReadCommands] : [...TOOL_PRUNE_DEFAULTS.fileReadCommands],
    bashFileReadMinTokens: positiveNumberOr(source.bashFileReadMinTokens, TOOL_PRUNE_DEFAULTS.bashFileReadMinTokens),
    allowMissingExit: source.allowMissingExit === true,
    protectedCommands: Array.isArray(source.protectedCommands) ? [...source.protectedCommands] : [...TOOL_PRUNE_DEFAULTS.protectedCommands],
    queryCommands: Array.isArray(source.queryCommands) ? [...source.queryCommands] : [...TOOL_PRUNE_DEFAULTS.queryCommands],
  }
}

const EVENT_MODE_PROTECTED_TOOLS = new Set(['ask_user_question'])

function matchesTool(name, patterns) {
  const value = String(name ?? '')
  return patterns.some((pattern) => {
    const p = String(pattern ?? '')
    return p.endsWith('*') ? value.startsWith(p.slice(0, -1)) : value === p
  })
}

/** 共享保护判断：event 模式不再绕过 protectedTools / 固定前缀 / 必保护工具。 */
export function isProtectedToolName(name, config = TOOL_PRUNE_DEFAULTS) {
  const value = String(name ?? '')
  if (value === '') return true
  const resolved = resolveToolPruneConfig(config)
  if (EVENT_MODE_PROTECTED_TOOLS.has(value)) return true
  if (matchesTool(value, resolved.protectedTools)) return true
  return PROTECTED_PREFIXES.some((prefix) => value.startsWith(prefix))
}

/** 工具名是否允许小切。 */
export function isPrunableTool(name, config = TOOL_PRUNE_DEFAULTS) {
  const value = String(name ?? '')
  if (value === '') return false
  if (isProtectedToolName(value, config)) return false
  const resolved = resolveToolPruneConfig(config)
  return matchesTool(value, resolved.tools)
}

function contentText(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

/** 带图/附件/音频的结果一律不切；摘要只保留文本会把这些块丢掉。 */
function hasRichContent(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return content.some((block) => block?.type !== undefined && block.type !== 'text')
}

function commandOf(argumentsText) {
  try {
    const parsed = JSON.parse(String(argumentsText ?? ''))
    return typeof parsed?.command === 'string' ? parsed.command : ''
  } catch {
    return ''
  }
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isProtectedCommand(command, patterns) {
  const body = String(command ?? '').trim()
  if (body === '') return false
  return patterns.some((pattern) => {
    const p = String(pattern ?? '')
    if (p === '') return false
    if (p.includes(' ')) return body.includes(p)
    try {
      return new RegExp(`(^|[\\s;&|])${escapeRegExp(p)}(?=\\s|$)`).test(body)
    } catch {
      return body.includes(p)
    }
  })
}

/** 工具名是否属于“读手机屏幕”这一类。 */
const PHONE_READ_TOOLS = new Set(['mcp__phone__screen', 'mcp__phone__scroll', 'mcp__phone__collect'])

/** 把 bash 命令按连接符拆成段，便于判断“这一段在干什么”。 */
function commandSegments(command) {
  return String(command ?? '')
    .split(/&&|\|\||;|\n/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
}

/** bash 分类：read（保护）、file（读文件，3,000 起切）、query（查询/脚本，可更早切）、run（其他）。 */
export function classifyBashCommand(command, config = TOOL_PRUNE_DEFAULTS) {
  const resolved = resolveToolPruneConfig(config)
  if (isProtectedCommand(command, resolved.protectedCommands)) return 'read'
  const patterns = resolved.queryCommands.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
  const filePatterns = resolved.fileReadCommands.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
  let sawFile = false
  for (const segment of commandSegments(command)) {
    // 去掉开头的环境变量赋值和 sudo，再看第一个词。
    const body = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*/, '').replace(/^sudo\s+/, '')
    if (patterns.some((pattern) => body === pattern || body.startsWith(`${pattern} `))) return 'query'
    if (filePatterns.some((pattern) => body === pattern || body.startsWith(`${pattern} `))) sawFile = true
  }
  return sawFile ? 'file' : 'run'
}

/**
 * 收集“旧屏”：当前回合读到新屏后，更早的 screen/scroll/collect 结果即使不大也可切。
 * 只在当前回合确实有手机读屏结果时触发，避免每轮扫全日志。
 */
export function collectStaleScreenResults(session, turn, config = TOOL_PRUNE_DEFAULTS, range = undefined) {
  const resolved = resolveToolPruneConfig(config)
  if (resolved.staleScreens !== true) return []
  const targetTurn = Number(turn)
  if (!Number.isInteger(targetTurn)) return []
  const all = sessionEvents(session)
  const byId = callInfo(all)
  const surface = Array.isArray(session?.surface?.nodes) ? new Set(session.surface.nodes) : null
  const reads = []
  const diag = { emptyText: 0 }
  let currentTurnHasRead = false
  for (const event of all) {
    if (event?.type !== 'tool/result') continue
    const message = event?.data?.message
    const call = byId.get(String(message?.toolCallId ?? ''))
    if (call === undefined || !PHONE_READ_TOOLS.has(call.name)) continue
    // 旧屏通道也要遵守工具白名单；否则 tools/protectedTools 对它形同虚设。
    if (isProtectedToolName(call.name, resolved)) continue
    if (!isPrunableTool(call.name, resolved)) continue
    if (hasRichContent(message)) continue
    const text = contentText(message)
    if (text.trim() === '') { diag.emptyText += 1; continue }
    const tokens = Math.max(0, Math.ceil(estimateEntryTokens(text)))
    if (tokens < numberOr(resolved.staleScreenMinTokens, TOOL_PRUNE_DEFAULTS.staleScreenMinTokens)) continue
    if (surface !== null && !surface.has(event.seq)) continue
    reads.push({ seq: event.seq, turn: Number(event?.data?.turn), toolName: call.name, message, tokens, event })
    if (Number(event?.data?.turn) === targetTurn) currentTurnHasRead = true
  }
  if (!currentTurnHasRead || reads.length < 2) return []
  reads.sort((a, b) => a.seq - b.seq)
  const latest = reads.at(-1)
  return reads.filter((item) => item.seq < latest.seq).slice(-24).map((item) => {
    const digest = digestText({ seq: item.seq, toolName: item.toolName, exitCode: 0, tokens: item.tokens, reason: 'stale-screen', newerSeq: latest.seq })
    const digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(digest)))
    return {
      seq: item.seq,
      turn: item.turn,
      toolName: item.toolName,
      callId: '',
      exitCode: undefined,
      tokens: item.tokens,
      digest,
      digestTokens,
      saved: item.tokens - digestTokens,
      event: item.event,
      reason: 'stale-screen',
      newerSeq: latest.seq,
    }
  })
}

function callInfo(events) {
  const byId = new Map()
  for (const event of events) {
    if (event?.type !== 'assistant/message') continue
    for (const block of event.data?.message?.content ?? []) {
      if (block?.type !== 'tool-call' || typeof block.id !== 'string') continue
      byId.set(block.id, { name: String(block.name ?? ''), arguments: String(block.arguments ?? ''), command: commandOf(block.arguments), seq: event.seq })
    }
  }
  return byId
}

/**
 * 从工具结果之后的 assistant 回复里挑一句「我当时怎么说的」，给替换行当注解。
 *
 * 2026-12-05 主人提的：切完前缀别只写 `[tool]`，要
 * 指向「我回答主人的那句话」——看到自己的原话，自然就想得起这段是干什么的。
 *
 * 只挑一句，且必须是原文片段，不做改写。挑不到就退回旧格式。
 * @param events - 本回合事件（按 seq 递增）。
 * @param afterSeq - 工具结果的 seq。
 * @param turn - 回合号。
 * @returns `{ seq, quote }` 或 null。
 */
function replyQuoteFromEvent(event, turn) {
  if (event?.type !== 'assistant/message') return null
  if (Number(event.data?.turn) !== Number(turn)) return null
  const filler = /^(好的|好[，,]|嗯|我来看|让我|先看|马上|正在|收到|稍等|OK|Okay)/i
  const text = (event.data?.message?.content ?? [])
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n')
  for (const line of text.split('\n')) {
    const t = line.replace(/^[#>*\-\s]+/, '').trim()
    if (t.length < 8) continue
    if (filler.test(t)) continue
    return { seq: Number(event.seq), quote: t.length > 36 ? `${t.slice(0, 35)}…` : t }
  }
  return null
}

/**
 * 这次工具调用在干什么（写给人看的那一格）。
 * 主人 2026-12-11 定的口径：改代码就写「改代码」，看网页就写「看网页」，按类型写。
 * @param toolName - 工具名。
 * @param command - shell 命令（bash/pwsh 才有）。
 * @returns 类型短语。
 */
export function classifyToolAction(toolName, command = '') {
  const name = String(toolName ?? '')
  const cmd = String(command ?? '')
  if (/^(write|edit|apply_patch|multi_edit|notebook_edit)$/.test(name)) return '改代码'
  if (/^(web_fetch|web_search)$/.test(name)) return '看网页'
  if (/^(read|grep|glob)$/.test(name)) return '读文件'
  if (name.startsWith('mcp__phone__')) return '看手机'
  if (name === 'todo_write') return '记清单'
  if (name === 'present') return '交付文件'
  if (name === 'bash' || name === 'pwsh') {
    if (/\b(node --test|npm (run )?test|pnpm (run )?test|pytest|jest|vitest)\b/.test(cmd)) return '跑测试'
    if (/\b(git (commit|push|tag|checkout|rebase|reset)|npm (i|install|publish)|pnpm (i|install|publish))\b/.test(cmd)) return '改仓库'
    if (/\b(curl|wget|gh api)\b/.test(cmd)) return '查网络'
    if (/\b(sed|cat|head|tail|less|rg|grep|awk)\b/.test(cmd)) return '读文件'
    if (/\b(npm run build|pnpm build|make|tsc|cargo build)\b/.test(cmd)) return '构建'
    return '跑命令'
  }
  return '跑工具'
}

/** 小切替换行的正文（2026-12-11 主人定的格式）。 */
export function cutLineText(candidate) {
  const seq = Number(candidate?.seq ?? 0)
  const failed = candidate?.failed === true
  const action = String(candidate?.action ?? '跑工具')
  const quote = typeof candidate?.quote === 'string' && candidate.quote !== '' ? ` · 答「${candidate.quote}」` : ''
  if (failed) return `『已切』工具失败${quote} · seq ${seq}`
  return `『已切』工具成功 · ${action}${quote} · seq ${seq}`
}

/**
 * 一回合的一刀切汇总行（2026-12-11 主人定方案 C）：
 * 第一条写「几条、什么命令、落在哪个区间、我当时怎么说的」，其余只留占位。
 * @param input - `{ from, to, okCount, failCount, actions, quote }`。
 * @returns 汇总行文本。
 */
export function cutSummaryText(input) {
  const from = Number(input?.from ?? 0)
  const to = Number(input?.to ?? from)
  const okCount = Number(input?.okCount ?? 0)
  const failCount = Number(input?.failCount ?? 0)
  const counts = []
  if (okCount > 0) counts.push(`成功 ${okCount} 条`)
  if (failCount > 0) counts.push(`失败 ${failCount} 条`)
  const actions = Array.isArray(input?.actions) ? input.actions.filter((a) => String(a ?? '') !== '') : []
  const actionText = actions.length === 0 ? '' : ` · ${actions.slice(0, 3).join('/')}${actions.length > 3 ? ' 等' : ''}`
  const quote = typeof input?.quote === 'string' && input.quote !== '' ? ` · 答「${input.quote}」` : ''
  const range = from === to ? `seq ${from}` : `seq ${from}-${to}`
  return `『已切』${counts.join('/') || '工具'}${actionText}${quote} · ${range}`
}

/**
 * 同一回合其余被切结果留下的占位行（比整行便宜十倍）。
 * 2026-12-11（主人定）：样式可配——`toolPrune.placeholder`，支持 `{seq}` `{tool}` `{action}`，
 * 默认『QAQ』。压缩收集时按模板整体识别并整条丢弃。
 */
export const CUT_PLACEHOLDER = '『QAQ』'
const CUT_PLACEHOLDER_RE_CACHE = new Map()

function cutPlaceholderRegex(template) {
  const cached = CUT_PLACEHOLDER_RE_CACHE.get(template)
  if (cached !== undefined) return cached
  const source = template
    .split(/(\{seq\}|\{tool\}|\{action\})/g)
    .map((part) => {
      if (part === '{seq}') return '\\d+'
      if (part === '{tool}') return '\\S+'
      if (part === '{action}') return '.+?'
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join('')
  const re = new RegExp(`^${source}$`)
  if (CUT_PLACEHOLDER_RE_CACHE.size >= 32) CUT_PLACEHOLDER_RE_CACHE.delete(CUT_PLACEHOLDER_RE_CACHE.keys().next().value)
  CUT_PLACEHOLDER_RE_CACHE.set(template, re)
  return re
}

/** 占位行正文：把模板里的 {seq} / {tool} / {action} 换成真值。 */
export function placeholderOf(candidate, template = CUT_PLACEHOLDER) {
  const seq = Number(candidate?.seq ?? candidate?.event?.seq ?? 0)
  const tool = String(candidate?.toolName ?? candidate?.call?.name ?? 'tool')
  const action = String(candidate?.action ?? '')
  return String(template ?? CUT_PLACEHOLDER)
    .replace(/\{seq\}/g, String(seq))
    .replace(/\{tool\}/g, tool)
    .replace(/\{action\}/g, action)
}

/** 一行是不是占位行：按模板整体匹配，支持只有 `{seq}` 这类无字面前缀的配置。 */
export function isCutPlaceholder(text, template = CUT_PLACEHOLDER) {
  const value = String(text ?? '').trim()
  const tpl = String(template ?? CUT_PLACEHOLDER)
  if (value === '' || tpl === '') return false
  if (value === tpl) return true
  // 默认『QAQ』和纯字面量模板走字符串快路径，不编译/不跑正则。
  if (!tpl.includes('{')) {
    if (!value.includes('\n')) return value === tpl
    return value.split('\n').some((line) => line.trim() === tpl)
  }
  const re = cutPlaceholderRegex(tpl)
  // 编译后的工具结果可能带 `[tool]\n` 前缀；占位符本身始终是独立一行。
  return value.split('\n').some((line) => re.test(line.trim()))
}


export function replyQuoteAfter(events, afterSeq, turn) {
  for (const event of events) {
    if (Number(event?.seq) <= Number(afterSeq)) continue
    const reply = replyQuoteFromEvent(event, turn)
    if (reply !== null) return reply
  }
  return null
}

/** 一条结果被切成替换行后的文本。有「我当时的原话」就写成箭头指向它。 */
export function digestText(candidate) {
  const seq = candidate?.seq ?? 0
  const tool = candidate?.toolName || 'tool'
  const stale = candidate?.reason === 'stale-screen' ? ` · 旧屏，已被 seq ${candidate?.newerSeq ?? 0} 取代` : ''
  if (typeof candidate?.quote === 'string' && candidate.quote !== '') {
    const to = candidate?.answerSeq ? `答 ${candidate.answerSeq}` : '答'
    return `[已切] ${tool} → ${to}「${candidate.quote}」· 原文 seq ${seq}${stale}`
  }
  const status = candidate?.exitCode === 0 ? ' · exit 0' : ''
  const tokens = Math.max(0, Math.round(Number(candidate?.tokens ?? 0)))
  return `[tool] ${tool} · ok${status} · seq ${seq} · 输出 ${tokens} tokens，已裁${stale}`
}

function previewClip(text, max) {
  const chars = [...String(text ?? '')]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`
}

const DECL_RE = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function|class|interface|type|const|let|var|enum)\s+([A-Za-z_$][\w$]*)/
const METHOD_RE = /^(?:(?:public|private|protected|static|readonly|abstract|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\(/
const METHOD_CONTROL_RE = /^(?:if|for|while|switch|catch|return|throw|await|yield|this|super|new)\b/
const FIELD_RE = /^([A-Za-z_$][\w$]*)\s*:/

/** 源码索引和路径:行索引共用的声明/方法识别。 */
function declaredSymbol(code) {
  const declared = DECL_RE.exec(code)
  return declared === null ? '' : `${declared[1]} ${declared[2]}`
}

function methodNameOf(code) {
  if (METHOD_CONTROL_RE.test(code)) return ''
  const method = METHOD_RE.exec(code)
  return method === null ? '' : method[1]
}

/** [已卸载] 行头共用的状态片段。 */
function pruneToolStatus(candidate) {
  return candidate?.failed === true ? ' · failed' : candidate?.exitCode === 0 ? ' · exit 0' : ''
}

function previewHead(candidate, extra = '') {
  const rawSeq = Number(candidate?.seq)
  const hasSeq = Number.isInteger(rawSeq) && rawSeq > 0
  const seq = hasSeq ? rawSeq : 0
  const tool = String(candidate?.toolName || 'tool')
  const total = Math.max(0, Math.round(Number(candidate?.tokens ?? 0)))
  const status = pruneToolStatus(candidate)
  const quote = typeof candidate?.quote === 'string' && candidate.quote !== ''
    ? ` → ${candidate?.answerSeq ? `答 ${candidate.answerSeq}` : '答'}「${candidate.quote}」`
    : ''
  return `[已卸载] ${tool}${status}${hasSeq ? ` · seq ${seq}` : ''} · 原 ${total.toLocaleString('en-US')} tokens${extra}${quote}`
}

function previewLookup(candidate, queryHint) {
  const archiveId = typeof candidate?.archiveId === 'string' ? candidate.archiveId.trim() : ''
  if (archiveId !== '') return `回查：jiyu_recall id=${archiveId}，可加 query=<${queryHint}>；或 offset=0 maxChars=2000 分段读`
  const rawSeq = Number(candidate?.seq)
  if (Number.isInteger(rawSeq) && rawSeq > 0) return `回查：jiyu_recall from=${rawSeq} to=${rawSeq}`
  return ''
}

/** 在预算内尽量多保留同类条目；放不下的部分明确计入 omitted，不在中途静默截断。 */
function previewFitItems(head, items, tail, maxTokens) {
  let lo = 0
  let hi = items.length
  let best = ''
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const text = [...head, ...items.slice(0, mid), ...tail(items.length - mid)].join('\n')
    if (Math.ceil(estimateEntryTokens(text)) <= maxTokens) {
      best = text
      lo = mid + 1
    } else hi = mid - 1
  }
  return best
}

function previewSource(candidate, resolved) {
  const raw = String(candidate?.text ?? '').replace(/\r/g, '')
  const file = /^<path>([^\n]+)<\/path>/m.exec(raw)?.[1]?.trim()
  if (file === undefined || file === '') return null
  const lines = [...raw.matchAll(/^(\d+): (.*)$/gm)].map((m) => ({ n: Number(m[1]), s: String(m[2]) }))
  if (lines.length < 5) return null
  let purpose = ''
  let inDoc = false
  for (const line of lines) {
    const trimmed = line.s.trim()
    if (trimmed === '/**') { inDoc = true; continue }
    if (!inDoc) continue
    if (trimmed === '*/') break
    const text = trimmed.replace(/^\*\s?/, '').trim()
    if (text !== '') { purpose = text; break }
  }
  const outline = []
  let inClass = false
  for (const { n, s } of lines) {
    const trimmed = s.trim()
    if (inClass) {
      if (/^}/.test(s)) { inClass = false; continue }
      // 只认类体的一级缩进（恰好两格），避免把方法体里的调用误当成方法声明。
      if (/^  \S/.test(s)) {
        const name = methodNameOf(s.slice(2))
        if (name !== '') outline.push(`L${n} ${previewClip(trimmed.replace(/\s+/g, ' '), 110)}`)
      }
      continue
    }
    const decl = DECL_RE.exec(s)
    if (decl !== null) {
      if (decl[1] === 'class') inClass = true
      outline.push(`L${n} ${previewClip(trimmed.replace(/\s+/g, ' '), 110)}`)
    }
  }
  if (outline.length === 0) return null
  const totalMatch = /\(End of file - total (\d+) lines?\)/.exec(raw) ?? /\(Showing lines \d+-\d+ of (\d+)\./.exec(raw)
  const totalLines = totalMatch === null ? lines.length : Number(totalMatch[1])
  const lineInfo = totalLines > lines.length ? `本段 ${lines.length} 行 / 全文 ${totalLines} 行` : `${lines.length} 行`
  const head = [
    previewHead(candidate, ` · ${lineInfo}`),
    `文件：${file}`,
    `用途：${purpose || '文件头没有说明；看下面的声明索引'}`,
    '【结构索引】只列声明与签名，不保留正文；行号用于定位',
  ]
  const lookup = previewLookup(candidate, '符号名')
  const text = previewFitItems(head, outline, (omitted) => [
    omitted > 0
      ? `未展示：其余 ${omitted} 个声明/方法，以及函数体、常量原值和注释原文（全文 ${totalLines} 行）`
      : `未展示：函数体、常量原值和注释原文（全文 ${totalLines} 行）`,
    ...(lookup === '' ? [] : [lookup]),
  ], resolved.previewMaxTokens)
  return text === '' ? null : text
}

function previewGrep(candidate, resolved) {
  const raw = String(candidate?.text ?? '').replace(/\r/g, '')
  // DSH 原生 grep 未截断时是 "Found N matches"，超过内联上限时是 "Found N of M matches"。
  const header = /^Found (\d+)(?: of (\d+))? match(?:es)?\s*$/m.exec(raw)
  if (header === null) return null
  const listedCount = Number(header[1])
  const totalCount = header[2] === undefined ? listedCount : Number(header[2])
  let file = ''
  const hits = []
  for (const line of raw.split('\n')) {
    if (/^Found \d+(?: of \d+)? match(?:es)?\s*$/.test(line)) continue
    const hit = /^Line (\d+): (.*)$/.exec(line)
    if (hit !== null) { hits.push({ file, line: Number(hit[1]), text: hit[2] }); continue }
    const trimmed = line.trim()
    // 跳过空行与截断后的提示尾巴，别把提示句当成下一个文件路径。
    if (trimmed === '' || trimmed.startsWith('(')) continue
    file = trimmed
  }
  if (hits.length === 0) return null
  const files = [...new Set(hits.map((hit) => hit.file).filter(Boolean))]
  const countText = listedCount === totalCount
    ? `命中 ${totalCount} 处`
    : `命中 ${totalCount} 处（原文保留 ${listedCount} 处）`
  const head = [
    previewHead(candidate, ` · ${countText}，位置见下`),
    ...(files.length === 1 ? [`文件：${files[0]}`] : []),
    `摘录：每处只留行号和开头 ${96} 字；行号一个不少，放不下的明确标出`,
  ]
  let clipped = false
  const items = hits.map((hit) => {
    if ([...hit.text].length > 96) clipped = true
    return `${files.length > 1 ? `${hit.file}:` : ''}L${hit.line} ${previewClip(hit.text, 96)}`
  })
  const lookup = previewLookup(candidate, '关键词')
  const text = previewFitItems(head, items, (omitted) => [
    omitted > 0
      ? `未列出：其余 ${omitted} 处命中`
      : clipped ? '未展示：每条长行被截掉的余文' : '未展示：命中行的完整上下文',
    ...(lookup === '' ? [] : [lookup]),
  ], resolved.previewMaxTokens)
  return text === '' ? null : text
}

function previewPathLines(candidate, resolved) {
  const rawLines = String(candidate?.text ?? '').replace(/\r/g, '').split('\n').filter((line) => line.trim() !== '')
  const hits = []
  let firstHit = -1
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index]
    const m = /^(.+?):(\d+): (.*)$/.exec(line)
    if (m === null) continue
    const file = m[1]
    if (!/[\\/]|\.(?:[cm]?[jt]sx?|json|md|py|rs|go|java|c|h|cpp|hpp|cs|rb|php|sh|ps1|yml|yaml|txt|css|html|vue|svelte)$/i.test(file)) continue
    if (firstHit < 0) firstHit = index
    hits.push({ file, line: Number(m[2]), code: m[3] })
  }
  if (hits.length < 8) return null
  const preamble = rawLines.slice(0, firstHit).slice(0, 5).map((line) => previewClip(line.trim(), 110))
  const groups = new Map()
  for (const hit of hits) {
    if (!groups.has(hit.file)) groups.set(hit.file, { count: 0, shown: [] })
    const group = groups.get(hit.file)
    group.count += 1
    const code = hit.code.trimStart()
    let name = declaredSymbol(code)
    if (name === '') {
      const method = methodNameOf(code)
      if (method !== '') name = `${method}()`
      else {
        const field = FIELD_RE.exec(code)
        if (field !== null) name = field[1]
      }
    }
    if (name !== '') group.shown.push(`L${hit.line} ${name}`)
  }
  const head = [
    previewHead(candidate, ` · ${hits.length} 条路径:行命中，覆盖 ${groups.size} 个文件`),
    ...(preamble.length === 0 ? [] : [`运行信息：${preamble.join(' · ')}`]),
    '【命中索引】列符号名与行号；函数内普通语句只计条数',
  ]
  const items = [...groups].map(([file, group]) => `${file} [${group.count} 条] ${group.shown.join(' · ') || '（仅普通语句）'}`)
  const lookup = previewLookup(candidate, '符号名或文件名')
  const text = previewFitItems(head, items, (omitted) => [
    ...(omitted > 0 ? [`另有 ${omitted} 个文件的索引未列出；这次共 ${hits.length} 条命中`] : []),
    '未展示：具体实现、参数与上下文',
    ...(lookup === '' ? [] : [lookup]),
  ], resolved.previewMaxTokens)
  return text === '' ? null : text
}

function previewJson(candidate, resolved) {
  const raw = String(candidate?.text ?? '').trim()
  if (!/^[\[{]/.test(raw)) return null
  let value
  try { value = JSON.parse(raw) } catch { return null }
  const shape = (item) => {
    if (item === null) return 'null'
    if (Array.isArray(item)) return `array(${item.length})`
    if (typeof item === 'object') return `object(${Object.keys(item).length} keys)`
    if (typeof item === 'string') return `string(${item.length} chars)`
    return typeof item
  }
  const head = [previewHead(candidate, ` · JSON ${shape(value)}`)]
  if (Array.isArray(value)) {
    const fields = value.find((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    if (fields !== undefined) head.push(`元素字段：${Object.keys(fields).slice(0, 20).join(', ')}`)
    if (value.length > 0) {
      head.push(`首项：${previewClip(JSON.stringify(value[0]), 260)}`)
      if (value.length > 1) head.push(`末项：${previewClip(JSON.stringify(value[value.length - 1]), 260)}`)
    }
  } else {
    const keys = Object.keys(value ?? {})
    const picked = keys.length <= 18 ? keys : [...keys.slice(0, 15), ...keys.slice(-3)]
    const fields = []
    let length = 0
    for (const key of picked) {
      const field = `${key}: ${shape(value[key])}`
      if (fields.length > 0 && length + field.length > 700) break
      fields.push(field)
      length += field.length
    }
    const missing = keys.length - fields.length
    head.push(`顶层键：${fields.join(' · ')}${missing > 0 ? ` · 另省略 ${missing} 个` : ''}`)
  }
  const lookup = previewLookup(candidate, '字段名')
  const text = [...head, '未展示：完整字段值与数组正文', ...(lookup === '' ? [] : [lookup])].join('\n')
  return Math.ceil(estimateEntryTokens(text)) <= resolved.previewMaxTokens ? text : null
}

/**
 * 1.5.8-next：大输出卸载后的短预览。
 *
 * 先按输出类型保留能用于下一步判断的结构：源码留声明索引，搜索留命中位置，
 * 路径:行列表按文件归并，JSON 留字段形状。其余普通日志仍用开头/结尾兜底。
 * 原文不写在这里；jiyu_recall(id + query) 或 offset/maxChars 按需取回。
 */
export function previewText(candidate, config = TOOL_PRUNE_DEFAULTS) {
  const resolved = { ...resolveToolPruneConfig(config) }
  // 即时小切会传入按“至少省 25%”折算后的单次预算；直接调用 previewText 时不传则沿用全局配置。
  const localMax = Number(candidate?.previewMaxTokens)
  if (Number.isFinite(localMax) && localMax >= 1) resolved.previewMaxTokens = Math.floor(localMax)
  const raw = String(candidate?.text ?? '')
  if (raw.trim() === '') return digestText(candidate)
  for (const typed of [previewSource, previewGrep, previewPathLines, previewJson]) {
    const text = typed(candidate, resolved)
    if (text !== null) return text
  }

  const rawLines = raw.replace(/\r/g, '').split('\n').map((line) => line.replace(/[ \t]+$/, ''))
  while (rawLines.length > 0 && rawLines[0].trim() === '') rawLines.shift()
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') rawLines.pop()
  if (rawLines.length === 0) return digestText(candidate)
  const headLimit = Math.max(1, Math.floor(numberOr(resolved.previewHeadLines, TOOL_PRUNE_DEFAULTS.previewHeadLines)))
  const tailLimit = Math.max(0, Math.floor(numberOr(resolved.previewTailLines, TOOL_PRUNE_DEFAULTS.previewTailLines)))
  const headChars = Math.max(20, Math.floor(numberOr(resolved.previewHeadChars, TOOL_PRUNE_DEFAULTS.previewHeadChars)))
  const tailChars = Math.max(0, Math.floor(numberOr(resolved.previewTailChars, TOOL_PRUNE_DEFAULTS.previewTailChars)))
  const head = rawLines.slice(0, headLimit)
  let headText = previewClip(head.join('\n'), headChars)
  if (head.length < rawLines.length && !headText.endsWith('…')) headText += '…'
  let tailText = ''
  if (tailLimit > 0 && rawLines.length > head.length && tailChars > 0) {
    tailText = previewClip(rawLines.slice(Math.max(head.length, rawLines.length - tailLimit)).join('\n'), tailChars)
  }
  const parts = [previewHead(candidate, ` · ${rawLines.length} 行`)]
  const omitted = Math.max(0, rawLines.length - head.length - (tailText === '' ? 0 : tailLimit))
  if (omitted > 0) {
    const error = rawLines.findIndex((line) => {
      const marked = /\b(?:Error|Exception|FAIL(?:ED)?|FATAL|panic:|Traceback)\b|TS\d+|HTTP [45]\d\d/.test(line)
      const zeroSummary = /\b(?:fail(?:ed|ure)?|errors?)\s*[:=：]?\s*0(?:\b|$)/i.test(line)
      return marked && !zeroSummary
    })
    if (error >= head.length && error < rawLines.length - tailLimit) {
      parts.push(`关键错误：L${error + 1} ${previewClip(rawLines[error], 320)}`)
    }
  }
  if (headText !== '') parts.push(`开头：${headText}`)
  if (tailText !== '') parts.push(`结尾：${tailText}`)
  if (omitted > 0) parts.push(`未展示：中间 ${omitted} 行`)
  const lookup = previewLookup(candidate, '关键词')
  if (lookup !== '') parts.push(lookup)
  return parts.join('\n')
}

export function isOffloadedText(text) {
  return String(text ?? '').trim().startsWith('[已卸载]')
}

function commandFromArguments(args) {
  if (typeof args === 'string') return commandOf(args)
  if (args !== null && typeof args === 'object') {
    if (typeof args.command === 'string') return args.command
    if (typeof args.cmd === 'string') return args.cmd
  }
  return ''
}

function replaceTextBlocks(content, replacement) {
  let placed = false
  const out = []
  for (const block of content) {
    if (block?.type === 'text') {
      if (!placed) {
        out.push({ ...block, text: replacement })
        placed = true
      }
      continue
    }
    out.push(block)
  }
  if (!placed) out.push({ type: 'text', text: replacement })
  return out
}

function immediatePointerText(candidate) {
  const tool = String(candidate?.toolName || 'tool')
  const status = pruneToolStatus(candidate)
  const tokens = Math.max(0, Math.round(Number(candidate?.tokens ?? 0)))
  return `[已卸载] ${tool}${status} · 输出 ${tokens} tokens`
}

function immediateSkip(reason, extra = {}) {
  return { changed: false, reason, content: null, replacementText: '', ...extra }
}

/**
 * 1.5.8-next（post-execute）：逐条判断单条工具结果能否立即卸载为短预览。
 *
 * - 门槛：原文 >= immediateMinTokens（默认 200）且替换后至少少 immediateMinSavedRatio（默认 25%）。
 * - legacy / event 两个模式都走这里；event 普通文本仍保留原来的工具白名单豁免，
 *   但附带图片/附件/音频的结果两种模式都必须过工具白名单（替换时保留非文本块）。
 * - 原文此时还没写入会话日志；由 Engine 先写入磁盘归档并把 archiveId 传回来，
 *   预览才会带回查：jiyu_recall id=<id>（单测不传 archiveId 时用于纯门槛判断）。
 */
export function pruneToolResultImmediate(input = {}) {
  const resolved = resolveToolPruneConfig(input.config ?? {})
  if (resolved.mode === 'off') return immediateSkip('mode-off')
  const toolName = String(input.toolName ?? '')
  if (toolName === '') return immediateSkip('no-tool')
  if (toolName.startsWith('jiyu_')) return immediateSkip('internal-tool')
  if (isProtectedToolName(toolName, resolved)) return immediateSkip('protected-tool')

  const content = Array.isArray(input.content) ? input.content : []
  const message = { content }
  const text = contentText(message)
  if (text.trim() === '') return immediateSkip('empty-text')
  if (hasNoPruneMarker(text)) return immediateSkip('no-prune-marker')

  const companion = input.meta?.['dsh-go/companion-result']
  if (companion?.result === 'cancelled') return immediateSkip('cancelled')
  const rawExit = input.exitCode !== undefined ? input.exitCode : companion?.exitCode
  let exitCode
  if (rawExit === null || rawExit === undefined || rawExit === '' || typeof rawExit === 'boolean') {
    exitCode = undefined
  } else {
    exitCode = Number(rawExit)
    if (!Number.isFinite(exitCode)) exitCode = undefined
  }
  const isError = input.isError === true
  const failed = isError || (exitCode !== undefined && exitCode !== 0)
  const eventMode = resolved.eventMode === true
  const richContent = hasRichContent(message)

  // 附带图片的结果依然走工具白名单；普通文本在 event 模式保留原有豁免。
  if (richContent) {
    if (!isPrunableTool(toolName, resolved)) return immediateSkip('rich-not-whitelisted')
  } else if (!eventMode && !isPrunableTool(toolName, resolved)) {
    return immediateSkip('not-whitelisted')
  }

  const command = commandFromArguments(input.arguments ?? input.args)
  const isShell = toolName === 'bash' || toolName === 'pwsh'
  const commandClass = isShell ? classifyBashCommand(command, resolved) : undefined
  if (!eventMode) {
    if (isError) return immediateSkip('failed')
    if (exitCode !== undefined && exitCode !== 0) return immediateSkip('nonzero-exit')
    // post-execute 回调通常拿不到 exitCode；这里不能像扫旧事件那样把无退出码一律拒绝，
    // 否则默认配置下 bash/pwsh 会全部漏切；明确给了非零退出码或 isError 仍然拦截。
    if (commandClass === 'read') return immediateSkip('protected-command')
  }

  const tokens = Math.max(0, Math.ceil(estimateEntryTokens(text)))
  if (tokens < resolved.immediateMinTokens) {
    return immediateSkip('below-min-tokens', { tokens, minTokens: resolved.immediateMinTokens })
  }
  if (text.trim().startsWith('『已切』') || isOffloadedText(text) || isCutPlaceholder(text, resolved.placeholder)) {
    return immediateSkip('already-pruned', { tokens, minTokens: resolved.immediateMinTokens })
  }

  const archiveId = typeof input.archiveId === 'string' ? input.archiveId.trim() : ''
  let replacementText
  if (resolved.preview !== false) {
    // 预览预算与 25% 节省门槛联动：给预览的预算不超过 tokens*(1-门槛)，
    // 免得中等输出生成 800+ token 的“短预览”又被门槛整条跳过。
    const previewBudget = Math.max(1, Math.floor(tokens * (1 - resolved.immediateMinSavedRatio)))
    replacementText = previewText({
      toolName,
      exitCode,
      tokens,
      text,
      failed,
      archiveId,
      previewMaxTokens: Math.min(resolved.previewMaxTokens, previewBudget),
    }, resolved)
  } else {
    replacementText = immediatePointerText({ toolName, exitCode, tokens, failed })
    if (archiveId !== '') replacementText += `\n原文：jiyu_recall id=${archiveId}`
  }
  const outputTokens = Math.max(1, Math.ceil(estimateEntryTokens(replacementText)))
  const saved = tokens - outputTokens
  const savedRatio = tokens > 0 ? saved / tokens : 0
  if (saved <= 0 || savedRatio < resolved.immediateMinSavedRatio) {
    return immediateSkip('insufficient-savings', {
      tokens,
      minTokens: resolved.immediateMinTokens,
      outputTokens,
      saved,
      savedRatio,
    })
  }
  return {
    changed: true,
    reason: '',
    content: replaceTextBlocks(content, replacementText),
    replacementText,
    originalText: text,
    archiveId,
    tokens,
    minTokens: resolved.immediateMinTokens,
    outputTokens,
    saved,
    savedRatio,
    toolName,
    exitCode,
    failed,
    richContent,
  }
}

/**
 * 收益门槛：省得不够多、或切点太靠前时，整轮不切。
 * 目的是避免“省了 token，但尾巴重算更贵”。
 * @param coverage - savedTotal / tailTokens / prefixShare
 * @param config - 已解析的小切配置
 * @returns 是否允许真正替换
 */
export function toolPruneGainOk(coverage = {}, config = TOOL_PRUNE_DEFAULTS) {
  const resolved = resolveToolPruneConfig(config)
  const saved = Math.max(0, numberOr(coverage.savedTotal, 0))
  const tail = Math.max(0, numberOr(coverage.tailTokens, 0))
  const prefixShare = Math.min(1, Math.max(0, numberOr(coverage.prefixShare, 0)))
  const minSaved = Math.max(0, numberOr(resolved.minSaved, TOOL_PRUNE_DEFAULTS.minSaved))
  const minSavedRatio = Math.min(1, Math.max(0, numberOr(resolved.minSavedRatio, TOOL_PRUNE_DEFAULTS.minSavedRatio)))
  const minPrefixShare = Math.min(1, Math.max(0, numberOr(resolved.minPrefixShare, TOOL_PRUNE_DEFAULTS.minPrefixShare)))
  if (saved < minSaved) return false
  if (tail > 0 && saved < minSavedRatio * tail) return false
  if (prefixShare < minPrefixShare) return false
  return true
}

/** 从日志里收集某个回合内可考虑裁的 tool/result。 */
/**
 * 上一次采集的诊断：为什么收到/没收到候选。
 * 只在日志里用（tool-prune-shadow.jsonl 的 diag 字段），不影响返回值。
 * 2026-12-11 加：小切连续两轮 candidates=0，靠它定位是"没扫到"还是"被规则挡掉"。
 */
export const lastCollectDiag = {}

export function collectTurnToolResults(session, turn, config = TOOL_PRUNE_DEFAULTS, range = undefined) {
  const resolved = resolveToolPruneConfig(config)
  const fromSeq = Number.isInteger(range?.fromSeq) ? range.fromSeq : null
  const toSeq = Number.isInteger(range?.toSeq) ? range.toSeq : null
  const hasRange = fromSeq !== null && toSeq !== null && fromSeq <= toSeq && typeof session?.eventAt === 'function'
  let events = []
  if (hasRange) {
    // 只扫本回合：不随整个会话日志增长。
    for (let seq = fromSeq; seq <= toSeq; seq += 1) {
      const event = session.eventAt(seq)
      if (event !== undefined && event !== null) events.push(event)
    }
  }
  // 2026-12-11 修：本机宿主不暴露 session.events / snapshotEvents()，
  // sessionEvents() 直接返回空——于是"拿不到 turnStart 时"整轮扫不到东西，
  // 小切连续两天 candidates 恒 0（日志里 scanned=0 就是这条）。
  // surface.nodes 一定在，而且就是当前窗口里的 seq：按它逐条 eventAt 取回。
  if (!hasRange && events.length === 0) {
    const nodes = session?.surface?.nodes
    if (Array.isArray(nodes) && typeof session?.eventAt === 'function') {
      const seqs = nodes
        .map((node) => Number(typeof node === 'number' ? node : node?.seq))
        .filter((seq) => Number.isInteger(seq))
        .sort((a, b) => a - b)
      for (const seq of seqs) {
        const event = session.eventAt(seq)
        if (event !== undefined && event !== null) events.push(event)
      }
    }
  }
  if (!hasRange && events.length === 0) events = sessionEvents(session)
  const byId = callInfo(events)
  const targetTurn = Number(turn)
  const surface = Array.isArray(session?.surface?.nodes)
    ? new Set(session.surface.nodes
      .map((node) => Number(typeof node === 'number' ? node : node?.seq))
      .filter((seq) => Number.isInteger(seq)))
    : null
  const candidates = []
  const diag = { scanned: events.length, inTurn: 0, noCall: 0, offSurface: 0, rich: 0, emptyText: 0, stayed: 0, surface: surface === null ? 'none' : surface.size, turn: targetTurn }
  for (const event of events) {
    if (event?.type !== 'tool/result') continue
    if (Number(event.data?.turn) !== targetTurn) continue
    diag.inTurn += 1
    if (surface !== null && !surface.has(event.seq)) { diag.offSurface += 1; continue }
    const message = event.data?.message
    const callId = String(message?.toolCallId ?? '')
    const call = byId.get(callId)
    if (call === undefined) { diag.noCall += 1; continue }
    const eventMode = resolved.eventMode === true
    // 2026-12-11（主人定）：event 模式下一刀切——不再按工具白名单挑，按体积和成败：
    //   成功且 ≥ eventModeMinTokens（默认 2000）→ 切
    //   成功但更小 → 留着
    //   失败（isError 或非零退出码）→ 一律切
    // 也就是说：一回合里除了"我的回答"和"快照/注入"之外，凡是够大的工具内容都不留。
    if (!eventMode && !isPrunableTool(call.name, resolved)) continue
    if (eventMode && isProtectedToolName(call.name, resolved)) { diag.protectedTool = (diag.protectedTool ?? 0) + 1; continue }
    if (hasRichContent(message)) { diag.rich += 1; continue }
    const failedResult = message?.isError === true
    if (!eventMode && failedResult) continue
    const companion = event.data?.meta?.['dsh-go/companion-result']
    // 2026-12-11 修：dsh-go 的 companion 现在把每条 bash 都标成 result: 'unknown'，
    // 而这里原来把 'unknown' 当"不是成功"直接跳过——结果小切连续两天 candidates 恒 0。
    // 'unknown' 只表示"没判成功/失败"，不是失败：成败改由 isError / exitCode 判断。
    // 只有 'cancelled'（被取消，没有可信输出）才跳过。
    if (companion?.result === 'cancelled') continue
    const rawExit = companion?.exitCode
    let exitCode
    if (rawExit === null || rawExit === undefined || rawExit === '' || typeof rawExit === 'boolean') {
      exitCode = undefined
    } else {
      exitCode = Number(rawExit)
      if (!Number.isFinite(exitCode)) exitCode = undefined
    }
    const failedByExit = exitCode !== undefined && exitCode !== 0
    if (!eventMode && failedByExit) continue
    // 2026-12-06 修：保护规则原来只对 bash 生效，pwsh（Windows 桌面端的 shell）完全裸奔——
    // 测试输出/diff 被切、无退出码也切。把 bash 的门槛与命令分类同样套到 pwsh 上。
    const isShell = call.name === 'bash' || call.name === 'pwsh'
    // 2026-12-10：没退出码时按配置决定。失败仍然被上面的 isError 判断挡掉。
    if (!eventMode && isShell && exitCode === undefined && resolved.allowMissingExit !== true) continue
    const commandClass = isShell ? classifyBashCommand(call.command, resolved) : undefined
    if (!eventMode && commandClass === 'read') continue
    const text = contentText(message)
    if (text.trim() === '') continue
    if (hasNoPruneMarker(text)) continue
    // 2026-12-11 修（评审抓到的重入 bug）：上一批切完写回的『已切』汇总行/占位行
    // 也是 tool/result 形状，turn-stopping 二次触发时会被当成新结果再切一遍——
    // 结果是把上一批的汇总抹成占位、条数也算错（"5 条"里 2 条是它自己）。
    if (text.trim().startsWith('『已切』') || isOffloadedText(text) || isCutPlaceholder(text, resolved.placeholder)) {
      diag.alreadyCut = (diag.alreadyCut ?? 0) + 1
      continue
    }
    const tokens = Math.max(0, Math.ceil(estimateEntryTokens(text)))
    if (eventMode) {
      // 2026-12-11（主人定）：门槛按「一整回合」算，不是单条结果。
      // 一回合里除"我的回答"和"快照"之外的内容加起来超过 eventModeMinTokens → 全切，
      // 哪怕每条都只有几十几百 token，也一起斩。
      // 失败（isError / 非零退出码）不看体积，一律切。
      candidates.push({
        event, callId, call, exitCode, commandClass, tokens,
        failed: failedResult || failedByExit,
        action: classifyToolAction(call.name, call.command),
        text,
      })
      continue
    }
    const perTool = resolved.minTokensByTool?.[call.name]
    const minTokens = numberOr(perTool, 0) > 0
      ? perTool
      : (commandClass === 'query'
        ? numberOr(resolved.bashQueryMinTokens, TOOL_PRUNE_DEFAULTS.bashQueryMinTokens)
        : commandClass === 'file'
          ? numberOr(resolved.bashFileReadMinTokens, TOOL_PRUNE_DEFAULTS.bashFileReadMinTokens)
          : numberOr(resolved.minTokens, TOOL_PRUNE_DEFAULTS.minTokens))
    if (tokens < minTokens) continue
    candidates.push({ event, callId, call, exitCode, commandClass, tokens, text })
  }
  for (const key of Object.keys(lastCollectDiag)) delete lastCollectDiag[key]

  // 回合级门槛：这一回合里"成功且非白名单"的内容合计够不够一刀的量。
  if (resolved.eventMode === true) {
    const threshold = Math.max(1, numberOr(resolved.eventModeMinTokens, TOOL_PRUNE_DEFAULTS.eventModeMinTokens))
    const turnTotal = candidates
      .filter((candidate) => candidate.failed !== true)
      .reduce((sum, candidate) => sum + Math.max(1, candidate.tokens), 0)
    if (turnTotal < threshold) {
      // 合计不到门槛：成功的小内容留着（失败的不受影响，照切）。
      for (let i = candidates.length - 1; i >= 0; i -= 1) {
        if (candidates[i].failed !== true) candidates.splice(i, 1)
      }
    }
  }
  diag.kept = candidates.length
  Object.assign(lastCollectDiag, diag)

  const out = []
  const emit = (candidate, reply, shape = undefined) => {
    const { event, callId, call, exitCode, commandClass, tokens } = candidate
    if (resolved.eventMode === true) {
      const text = String(candidate.text ?? '')
      const digest = shape?.kind === 'placeholder'
        ? placeholderOf(candidate, resolved.placeholder)
        : shape?.kind === 'summary'
          ? cutSummaryText(shape)
          : cutLineText({
            seq: event.seq,
            failed: candidate.failed === true,
            action: candidate.action ?? classifyToolAction(call.name, call.command),
            ...(reply === null ? {} : { quote: reply.quote }),
          })
      const digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(digest)))
      out.push({
        seq: event.seq,
        turn: targetTurn,
        toolName: call.name,
        callId,
        action: candidate.action,
        failed: candidate.failed === true,
        exitCode: exitCode === undefined ? undefined : Number(exitCode),
        tokens: Math.max(0, Math.ceil(estimateEntryTokens(text))),
        text,
        digest,
        digestTokens,
        saved: Math.max(0, Math.ceil(estimateEntryTokens(text)) - digestTokens),
        event,
      })
      return
    }
    const pointer = digestText({
      seq: event.seq,
      toolName: call.name,
      exitCode,
      tokens,
      ...(reply === null ? {} : { quote: reply.quote, answerSeq: reply.seq }),
    })
    let digest = pointer
    if (resolved.preview === true && typeof candidate.text === 'string' && candidate.text !== '') {
      const preview = previewText({
        seq: event.seq,
        toolName: call.name,
        exitCode,
        tokens,
        text: candidate.text,
        ...(reply === null ? {} : { quote: reply.quote, answerSeq: reply.seq }),
      }, resolved)
      const previewTokens = Math.max(1, Math.ceil(estimateEntryTokens(preview)))
      if (tokens - previewTokens >= resolved.previewMinSaved && previewTokens < tokens) digest = preview
    }
    const digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(digest)))
    out.push({
      seq: event.seq,
      turn: targetTurn,
      toolName: call.name,
      callId,
      ...(commandClass === undefined ? {} : { commandClass }),
      exitCode: exitCode === undefined ? undefined : Number(exitCode),
      tokens,
      digest,
      digestTokens,
      saved: tokens - digestTokens,
      event,
    })
  }

  // 每个工具结果都重新扫一遍后续事件会退化成 O(结果数 × 事件数)。
  // 顺序会话只解析一次回复摘录，再用指针为每个结果找“后面第一条”，整体 O(E + R)。
  const eventsOrdered = events.every((event, i) => i === 0 || Number(events[i - 1]?.seq) <= Number(event?.seq))
  if (eventsOrdered) {
    const replies = []
    for (const event of events) {
      const reply = replyQuoteFromEvent(event, targetTurn)
      if (reply !== null) replies.push(reply)
    }
    let replyIndex = 0
    for (const candidate of candidates) {
      while (replyIndex < replies.length && replies[replyIndex].seq <= candidate.event.seq) replyIndex += 1
      emit(candidate, replies[replyIndex] ?? null)
    }
  } else {
    for (const candidate of candidates) emit(candidate, replyQuoteAfter(events, candidate.event.seq, targetTurn))
  }
  return out
}

/**
 * 选择本回合要裁的结果。按节省从大到小装预算，再按 seq 升序返回。
 * 只有确实省 token、且每轮预算不超时才选。
 */
export function selectTurnPrunings(session, turn, config = TOOL_PRUNE_DEFAULTS, range = undefined) {
  const resolved = resolveToolPruneConfig(config)
  const candidates = collectTurnToolResults(session, turn, resolved, range)
  const stale = collectStaleScreenResults(session, turn, resolved, range)
  if (stale.length > 0) {
    const seen = new Set(candidates.map((item) => item.seq))
    for (const item of stale) if (!seen.has(item.seq)) { candidates.push(item); seen.add(item.seq) }
  }
  const maxResults = Math.max(1, Math.floor(numberOr(resolved.maxResultsPerTurn, TOOL_PRUNE_DEFAULTS.maxResultsPerTurn)))
  const maxTokens = Math.max(1, Math.floor(numberOr(resolved.maxTokensPerTurn, TOOL_PRUNE_DEFAULTS.maxTokensPerTurn)))
  const selected = []
  let savedTotal = 0
  const eventMode = resolved.eventMode === true
  for (const candidate of [...candidates].sort((a, b) => b.saved - a.saved || a.seq - b.seq)) {
    // 2026-12-11（主人定）：event 模式是"整回合一刀"，不再按条数设上限——
    // 一回合里够格的多少条都换掉；12 条那种上限只留给 legacy 的挑着切。
    if (!eventMode && selected.length >= maxResults) break
    // event 模式下小切不看"省不省"——它的目的是把结果换成一行『已切』。
    if (!eventMode && candidate.saved <= 0) continue
    // 2026-12-11（主人定）：新策略小切不设上限——超过门槛就有多少切多少，
    // 条数上限和 token 总量上限都只留给 legacy（挑着切才需要刹车）。
    if (!eventMode && savedTotal + candidate.saved > maxTokens) continue
    selected.push(candidate)
    savedTotal += candidate.saved
  }
  selected.sort((a, b) => a.seq - b.seq)
  // 2026-12-11（主人定方案 C）：一刀切之后不逐条留整行——
  // 第一条写成"几条 · 什么命令 · 区间 · 我的答话"，其余压成占位符（默认『QAQ』）。
  if (eventMode && selected.length > 0) {
    const first = selected[0]
    const quote = /答「([^」]*)」/.exec(String(first.digest ?? ''))?.[1] ?? ''
    const actions = [...new Set(selected.map((item) => String(item.action ?? '跑工具')))]
    first.digest = cutSummaryText({
      from: first.seq,
      to: selected[selected.length - 1].seq,
      okCount: selected.filter((item) => item.failed !== true).length,
      failCount: selected.filter((item) => item.failed === true).length,
      actions,
      quote,
    })
    first.digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(first.digest)))
    first.saved = Math.max(0, first.tokens - first.digestTokens)
    for (const item of selected.slice(1)) {
      item.digest = placeholderOf(item, resolved.placeholder)
      item.digestTokens = Math.max(1, Math.ceil(estimateEntryTokens(item.digest)))
      item.saved = Math.max(0, item.tokens - item.digestTokens)
    }
    savedTotal = selected.reduce((sum, item) => sum + item.saved, 0)
    // 可选的 event 预览：默认不改变「整回合一行」；显式 eventPreview: true 时只给最大的一条留预览。
    if (resolved.eventPreview === true) {
      const top = selected.reduce((best, item) => (Number(item.tokens) > Number(best.tokens) ? item : best), selected[0])
      if (top !== undefined && typeof top.text === 'string' && top.text !== '') {
        const preview = previewText({
          seq: top.seq,
          toolName: top.toolName,
          exitCode: top.exitCode,
          tokens: top.tokens,
          text: top.text,
        }, resolved)
        const previewTokens = Math.max(1, Math.ceil(estimateEntryTokens(preview)))
        if (Number(top.tokens) - previewTokens >= resolved.previewMinSaved && previewTokens < Number(top.tokens)) {
          top.digest = preview
          top.digestTokens = previewTokens
          top.saved = Math.max(0, Number(top.tokens) - previewTokens)
          savedTotal = selected.reduce((sum, item) => sum + item.saved, 0)
        }
      }
    }
  }
  return { candidates, selected, savedTotal, maxResults, maxTokens }
}

function appendReplacement(session, candidate) {
  const original = candidate.event
  const message = original.data?.message
  if (message === null || typeof message !== 'object') throw new Error('tool/result has no message')
  if (typeof session?.surface?.nodes?.includes !== 'function' || !session.surface.nodes.includes(candidate.seq)) {
    throw new Error(`seq ${candidate.seq} is not on the current surface`)
  }
  const data = {
    ...original.data,
    message: {
      ...message,
      content: [{ type: 'text', text: candidate.digest }],
    },
  }
  return session.append('tool/result', data, {
    surfaceOp: { op: 'replace', startSeq: candidate.seq, endSeq: candidate.seq },
    sourceEventSeqs: [candidate.seq],
  })
}

/**
 * 执行选中的替换。单条失败只跳过该条，不影响其他替换。
 * @returns `{pruned, failed, savedTokens}`。
 */
export function applyPrunings(session, selected) {
  const pruned = []
  const failed = []
  let savedTokens = 0
  for (const candidate of Array.isArray(selected) ? selected : []) {
    try {
      const replacement = appendReplacement(session, candidate)
      pruned.push({ ...candidate, replacementSeq: replacement.seq })
      savedTokens += candidate.saved
    } catch (error) {
      failed.push({ seq: candidate.seq, reason: String(error?.message ?? error) })
    }
  }
  return { pruned, failed, savedTokens }
}
