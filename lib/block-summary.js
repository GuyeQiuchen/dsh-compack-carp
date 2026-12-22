/**
 * 块摘要（模型写的一句话），可选策略。
 *
 * 用途：不用模型时事件行只是「『用户』你那句（40 字）+ ↑『助手』我那句（80 字）」，
 * 三五个回合真正谈的内容进不去，检索也跟着只能命中标题词。
 * 这里让模型把一块（3~5 回合）压成一句，**带数字、决定、否决**，
 * 事件行用它替代原先的拼接，块检索索引也用它当语料。
 *
 * 三条边界（主人 2026-12-09 定）：
 *   1. 默认 off —— 不给想零模型的用户加调用；开了才有这一步
 *   2. 只写"一句话"，不回写原文，不替代原文分档，原文该留还留
 *   3. 任何失败都退回原来的拼接，不让压缩失败
 */

export const SUMMARY_DEFAULTS = {
  // 2026-12-11 主人定（后改）：中间事实不调模型了，句式统一成「『用户』…/↑『助手』…」。
  // 模型摘要只在显式 mode: 'on' 时才用（五合一也跟着它走）。
  mode: 'off', // off | on
  provider: '',
  model: '',
  maxTokens: 1200,
  timeoutMs: 20000,
  /** 一次调用塞几块。12 块 ≈ 8k 字符输入，flash 完全吃得下。 */
  batch: 12,
  /** 同时几条调用。压缩是同步的，并发是这里唯一能压时间的旋钮。 */
  concurrency: 3,
  /** 每块送进 prompt 的正文上限（字符）。 */
  textChars: 700,
  /** 几个回合并成一条事实（2026-12-11 主人定：五合一，规则合并不做了）。 */
  groupBlocks: 5,
}

export function normalizeSummaryConfig(raw) {
  const cfg = raw !== null && typeof raw === 'object' ? raw : {}
  // 空串 / null / false 当缺省：Number('') 是 0，会被夹到下限（timeoutMs 变 1 秒、batch 变 1）。
  // handoff.js 的 n() 修过同一类（审查 A4）。
  const num = (value, fallback) => {
    if (value === null || value === '' || value === false || value === undefined) return fallback
    const n = Number(value)
    return Number.isFinite(n) ? n : fallback
  }
  return {
    // 默认值取自 SUMMARY_DEFAULTS（当前为 off）；只有显式 on 才调模型。
    mode: cfg.mode === 'on' ? 'on' : SUMMARY_DEFAULTS.mode,
    provider: String(cfg.provider ?? ''),
    model: String(cfg.model ?? ''),
    maxTokens: Math.max(200, Math.min(4000, num(cfg.maxTokens, SUMMARY_DEFAULTS.maxTokens))),
    timeoutMs: Math.max(1000, Math.min(120000, num(cfg.timeoutMs, SUMMARY_DEFAULTS.timeoutMs))),
    batch: Math.max(1, Math.min(20, num(cfg.batch, SUMMARY_DEFAULTS.batch))),
    concurrency: Math.max(1, Math.min(6, num(cfg.concurrency, SUMMARY_DEFAULTS.concurrency))),
    textChars: Math.max(200, Math.min(2000, num(cfg.textChars, SUMMARY_DEFAULTS.textChars))),
    groupBlocks: Math.max(1, Math.min(20, num(cfg.groupBlocks, SUMMARY_DEFAULTS.groupBlocks))),
  }
}

/** 块的键：用区间表示，合并同类项时不会撞。 */
export function blockKey(startSeq, endSeq) {
  return `${Number(startSeq)}-${Number(endSeq)}`
}

/** 把块摘要渲染成事件行（和事实行同样的行头，取回时一眼能对区间）。 */
export function summaryLine(startSeq, endSeq, summary) {
  return `[块 seq ${Number(startSeq)}-${Number(endSeq)}] · ${String(summary ?? '').trim()}`
}

/** 解析模型输出：只认 `[seq a-b] 一句话` 这种行，别的丢掉。 */
export function parseSummaries(text, batchKeys) {
  const out = new Map()
  const allowed = batchKeys === undefined ? null : new Set(batchKeys)
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*\[seq (\d+)-(\d+)\]\s*(.+?)\s*$/.exec(line)
    if (m === null) continue
    const key = blockKey(m[1], m[2])
    if (allowed !== null && !allowed.has(key)) continue
    const sentence = m[3].replace(/^[·:：\-\s]+/, '').trim()
    if (sentence === '') continue
    out.set(key, sentence)
  }
  return out
}

function buildPrompt(batch) {
  const parts = []
  for (const item of batch) {
    parts.push(`[seq ${item.from}-${item.to}]\n${item.text}`)
  }
  // 2026-12-11 主人定：别给模型加一堆限定，让它自己总结就够。
  // 只保留解析必需的一点格式：每条前面带 [seq 起-止]。
  return [
    '把下面每一段（连续的几个回合）总结成一段摘要。',
    '每段输出一行，前面带 [seq 起-止]。',
    '',
    ...parts,
  ].join('\n')
}

async function collectStream(stream) {
  let text = ''
  let stop = ''
  let failure = null
  for await (const chunk of stream) {
    // 宿主把适配器异常塞进 finish.reason.failure，流本身是正常结束的；
    // 不读这个字段，鉴权失败/超限都会表现成"模型没输出"（handoff.js 审查 A2 同源问题）。
    if (chunk?.type === 'finish' && typeof chunk?.reason?.kind === 'string') {
      stop = chunk.reason.kind
      if (chunk.reason.failure !== undefined && chunk.reason.failure !== null) failure = chunk.reason.failure
    } else if (chunk?.type === 'error') {
      failure = chunk?.error ?? chunk
      stop = 'error'
    } else if (typeof chunk?.text === 'string') {
      text += chunk.text
    }
  }
  return { text, stop, failure }
}

/**
 * 给一批块写一句话。返回 { summaries: Map, status, reason?, elapsedMs }。
 * 任何错误都不抛：调用方拿不到摘要就退回原拼接。
 */
export async function summarizeBlocks(options = {}) {
  const { blocks = [], config = {}, llm = undefined, signal = undefined } = options
  const cfg = normalizeSummaryConfig(config)
  const startedAt = Date.now()
  if (cfg.mode !== 'on') return { summaries: new Map(), status: 'skipped', reason: 'off' }
  if (!llm || typeof llm.stream !== 'function' || cfg.provider === '' || cfg.model === '') {
    return { summaries: new Map(), status: 'skipped', reason: 'no-model' }
  }
  const rows = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    // 2026-12-12（主人定）：继承块不进模型 —— 它的 text 已经是上一轮压成的行，
    // 再摘要就是"摘要的摘要"，措辞会逐轮漂。它的事实行由 eventBody 逐字节沿用。
    // 调用方已经筛过一遍，这里再挡一次，避免别的调用点漏筛。
    if (block?.carried !== undefined || block?.checkpointCard === true) continue
    const from = Number(block?.startSeq)
    const to = Number(block?.endSeq) - 1
    const full = String(block?.text ?? '').trim()
    if (!Number.isFinite(from) || !Number.isFinite(to) || full === '') continue
    // text 送进 prompt（截断），full 留给数字校验——块后半段的数字也要能找到（审计 F13）。
    // 五合一的组：每块各自截 textChars 再拼，否则组里第一块就能吃掉全部额度（2026-12-11）。
    const parts = Array.isArray(block?.parts) ? block.parts.map((part) => String(part ?? '').slice(0, cfg.textChars)) : null
    rows.push({ from, to, text: parts === null ? full.slice(0, cfg.textChars) : parts.join('\n'), full })
  }
  if (rows.length === 0) return { summaries: new Map(), status: 'skipped', reason: 'empty' }

  const summaries = new Map()
  let batches = 0
  let failed = ''
  const chunks = []
  for (let i = 0; i < rows.length; i += cfg.batch) chunks.push(rows.slice(i, i + cfg.batch))
  /** 一条调用；失败只记一个原因，不影响别的批。 */
  const runChunk = async (batch) => {
    const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(cfg.timeoutMs)
      : undefined
    // 外部取消 + 自身超时：压缩被 abort 时不必等满超时（审计 F9）。
    const merged = signal === undefined || signal === null
      ? timeoutSignal
      : (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal ?? new AbortController().signal]) : signal)
    try {
      const stream = llm.stream({
        provider: cfg.provider,
        model: cfg.model,
        system: '你负责把对话压缩成摘要。',
        messages: [{ role: 'user', content: [{ type: 'text', text: buildPrompt(batch) }] }],
        maxTokens: cfg.maxTokens,
        temperature: 0,
        reasoningEffort: 'off',
        signal: merged,
      })
      const collected = await collectStream(stream)
      if (collected.failure !== null) {
        failed = String(collected.failure?.code ?? collected.failure?.message ?? 'error').slice(0, 60)
        return
      }
      const parsed = parseSummaries(collected.text, batch.map((row) => blockKey(row.from, row.to)))
      for (const [key, sentence] of parsed) summaries.set(key, sentence)
    } catch (error) {
      failed = String(error?.message ?? error).slice(0, 60)
    }
  }
  // 并发跑：压缩是同步路径，串行 6 批要 60 秒以上，并发 3 批能压到二十几秒。
  let next = 0
  const worker = async () => {
    while (next < chunks.length) {
      const batch = chunks[next]
      next += 1
      batches += 1
      await runChunk(batch)
    }
  }
  await Promise.all(Array.from({ length: Math.min(cfg.concurrency, chunks.length) }, worker))
  const guarded = guardSummaries(summaries, rows)
  // 一条有效摘要都没有就是彻底失败（模型跑了但没解析出可用句子、或全部被数字校验打回）。
  const status = guarded.kept.size === 0 ? 'error' : (failed === '' ? 'generated' : 'partial')
  return {
    summaries: guarded.kept,
    rejected: guarded.rejected.length,
    status,
    reason: failed,
    batches,
    blocks: rows.length,
    written: guarded.kept.size,
    elapsedMs: Date.now() - startedAt,
  }
}

/** 三档分配：开摘要时事件层更可信，就少留原文（69/20/10）；关着维持 79/15/5。 */
export const SHARES_DEFAULT = { near: 0.79, mid: 0.15, keyword: 0.05 }
export const SHARES_WITH_SUMMARY = { near: 0.69, mid: 0.2, keyword: 0.1 }

/**
 * 按开关给出三档比例。配置里显式写了的键仍然优先。
 * @param summaryOn - blockSummary.mode === 'on'。
 * @param config - 插件配置（读 nearShare / midShare / keywordShare）。
 * @returns {near, mid, keyword}，三者相加 ≤ 1，余下留给索引行。
 */
export function eventShares(summaryOn, config = {}) {
  const base = summaryOn === true ? SHARES_WITH_SUMMARY : SHARES_DEFAULT
  const pick = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.min(1, n) : fallback
  }
  return {
    near: pick(config?.nearShare, base.near),
    mid: pick(config?.midShare, base.mid),
    keyword: pick(config?.keywordShare, base.keyword),
  }
}

/**
 * 摘要是模型写的，所以只信一半：**句子里出现的数字必须能在原文里找到**。
 * 数字抄错是最伤的一种（预算、阈值、版本号一旦错，后面全跟着错），
 * 而它是确定性可查的——查不到就丢这一块的摘要，退回原拼接。
 */
export function numbersMatch(sentence, source) {
  const norm = (text) => String(text ?? '').replace(/[,，\s]/g, '')
  const src = norm(source)
  const nums = String(sentence ?? '').match(/\d+(?:\.\d+)?/g) ?? []
  for (const num of nums) if (!src.includes(num)) return false
  return true
}

/** 逐块校验；不合格的摘要直接丢掉，由调用方退回原拼接。 */
export function guardSummaries(summaries, rows) {
  const byKey = new Map(rows.map((row) => [blockKey(row.from, row.to), row.full ?? row.text]))
  const kept = new Map()
  const rejected = []
  for (const [key, sentence] of summaries) {
    const source = byKey.get(key)
    if (source === undefined) continue
    if (numbersMatch(sentence, source)) kept.set(key, sentence)
    else rejected.push(key)
  }
  return { kept, rejected }
}

/**
 * provider/model 的取法：摘要没单独配就跟 H 卡片用同一对（主人 2026-12-09 定）。
 * 面板上「长记忆优先（用模型）」就只需要一个开关，不必再让用户挑模型。
 */
export function resolveModelTarget(summaryConfig = {}, handoffConfig = {}) {
  return {
    provider: String(summaryConfig?.provider ?? '') || String(handoffConfig?.provider ?? ''),
    model: String(summaryConfig?.model ?? '') || String(handoffConfig?.model ?? ''),
  }
}
