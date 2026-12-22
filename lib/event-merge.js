/**
 * 事件合并（模型判，可选）。
 *
 * 分层做，不抢压缩的活：
 *   ① 先让模型把每块写成一句（block-summary.js）
 *   ② 事件层装不下时，把"事件行清单"交给模型，问哪相邻两条在说同一件事
 *   ③ 模型给出可合并的对，投影时按顺序并，直到装下
 *   ④ 一对都并不动（或并完还超），才降级最旧的到关键词层
 *
 * 为什么交给模型而不是词重合：词重合会把"都在聊压缩"的两件不同事并掉；
 * 而模型看得到句子的意思。代价是一次调用（事件行清单很短）。
 */

import { numbersMatch } from './block-summary.js'

export const MERGE_DEFAULTS = {
  provider: '',
  model: '',
  maxTokens: 400,
  timeoutMs: 15000,
}

export function normalizeMergeConfig(raw) {
  const cfg = raw !== null && typeof raw === 'object' ? raw : {}
  // 空串 / null / false 当缺省：Number('') 是 0，会被夹到下限（maxTokens 变 100、timeoutMs 变 1 秒）。
  // 与 block-summary.normalizeSummaryConfig 的 num() 同一口径。
  const num = (value, fallback) => {
    if (value === null || value === '' || value === false || value === undefined) return fallback
    const n = Number(value)
    return Number.isFinite(n) ? n : fallback
  }
  return {
    provider: String(cfg.provider ?? ''),
    model: String(cfg.model ?? ''),
    maxTokens: Math.max(100, Math.min(1000, num(cfg.maxTokens, MERGE_DEFAULTS.maxTokens))),
    timeoutMs: Math.max(1000, Math.min(60000, num(cfg.timeoutMs, MERGE_DEFAULTS.timeoutMs))),
  }
}

/** 事件行的键：区间即身份。 */
export function eventKey(startSeq, endSeq) {
  return `${Number(startSeq)}-${Number(endSeq)}`
}

function buildPrompt(lines) {
  const parts = lines.map((line, i) => `${i + 1}. [seq ${line.from}-${line.to}] ${line.text}`)
  return [
    '下面是一条时间线上的若干事件，每条一行，前面有序号。',
    '请找出**相邻两条在说同一件事**的，把它们的序号输出出来，格式：',
    '[merge 3 4]',
    '规则：',
    '1. 只合并相邻的两条（序号差 1）；',
    '2. 一个序号只能用一次；',
    '3. 判不准就不要合并 —— 合并会少一条边界，宁可让系统降级；',
    '4. 没有可合并的，就只输出 none。',
    '5. 只输出 [merge i j] 行或 none，别的什么都不要写。',
    '',
    ...parts,
  ].join('\n')
}

async function collectStream(stream) {
  let text = ''
  let stop = ''
  let failure = null
  for await (const chunk of stream) {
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

/** 解析 `[merge i j]`，只保留相邻、且每个序号只用一次的。 */
export function parseMerges(text, count) {
  const pairs = []
  const used = new Set()
  for (const line of String(text ?? '').split('\n')) {
    const m = /\[merge\s+(\d+)\s+(\d+)\]/.exec(line)
    if (m === null) continue
    const i = Number(m[1])
    const j = Number(m[2])
    if (!Number.isInteger(i) || !Number.isInteger(j)) continue
    if (i < 1 || j > count || j !== i + 1) continue
    if (used.has(i) || used.has(j)) continue
    used.add(i)
    used.add(j)
    pairs.push([i - 1, j - 1])
  }
  return pairs
}

/**
 * 问模型哪些相邻事件可以合并。
 * @returns {pairs: Array<[number, number]>, status, elapsedMs}
 * 失败不抛：返回空 pairs，调用方照常走降级。
 */
export async function mergeEvents(options = {}) {
  const { lines = [], config = {}, llm = undefined, signal = undefined } = options
  const cfg = normalizeMergeConfig(config)
  const startedAt = Date.now()
  if (lines.length < 2) return { pairs: [], status: 'skipped', reason: 'too-few' }
  if (!llm || typeof llm.stream !== 'function' || cfg.provider === '' || cfg.model === '') {
    return { pairs: [], status: 'skipped', reason: 'no-model' }
  }
  const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(cfg.timeoutMs)
    : undefined
  const signalIn = signal === undefined || signal === null
    ? timeoutSignal
    : (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal ?? new AbortController().signal]) : signal)
  try {
    const stream = llm.stream({
      provider: cfg.provider,
      model: cfg.model,
      system: '你只做一件事：判断相邻两条事件是不是在说同一件事，并按规定格式输出。',
      messages: [{ role: 'user', content: [{ type: 'text', text: buildPrompt(lines) }] }],
      maxTokens: cfg.maxTokens,
      temperature: 0,
      reasoningEffort: 'off',
      signal: signalIn,
    })
    const collected = await collectStream(stream)
    if (collected.failure !== null) {
      return { pairs: [], status: 'error', reason: String(collected.failure?.code ?? collected.failure?.message ?? 'failure').slice(0, 60), elapsedMs: Date.now() - startedAt }
    }
    const raw = collected.text
    const pairs = parseMerges(raw, lines.length)
    return { pairs, status: 'ok', raw: raw.slice(0, 200), elapsedMs: Date.now() - startedAt }
  } catch (error) {
    return { pairs: [], status: 'error', reason: String(error?.message ?? error).slice(0, 80), elapsedMs: Date.now() - startedAt }
  }
}

function buildRewritePrompt(items) {
  const lines = items.map((item, i) => {
    const tag = `[${item.from}-${item.to}]`
    return `${i + 1}. ${tag} A：${item.a}\n        B：${item.b}`
  })
  return [
    '下面是若干组"同一件事"的相邻事件，每组有 A、B 两句。',
    '把每一组的 A、B 合成一句中文（80 字以内），要求：',
    '1. 两台句子里的数字、专有名词、决定、结论都要留下，一个都不能丢；',
    '2. 不要出现"两次""以及"这类连接词堆砌，写成像一句话的事实；',
    '3. 输出格式严格为：[a-b] 一句话（a-b 用这一组合并后的区间，即 A 起点到 B 终点）；',
    '4. 每组一行，只输出这些行。',
    '',
    ...lines,
  ].join('\n')
}

/** 解析合并后的句子：`[a-b] 一句话`，区间必须是给定的那组。 */
export function parseRewrites(text, expected) {
  const allowed = new Map(expected.map((item) => [`${item.from}-${item.to}`, item]))
  const out = new Map()
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*\[(\d+)-(\d+)\]\s*(.+?)\s*$/.exec(line)
    if (m === null) continue
    const key = `${Number(m[1])}-${Number(m[2])}`
    if (!allowed.has(key)) continue
    const sentence = m[3].replace(/^[·:：\-\s]+/, '').trim()
    if (sentence === '') continue
    out.set(key, sentence)
  }
  return out
}

/**
 * 让模型把每对事件重写成一句（同一件事，精度掉不了多少，但能省一个字）。
 * 失败不抛：拿不到就退回"A；B"直接拼接。
 * @returns {Map<string, string>, status, elapsedMs}
 */
export async function mergeSentences(options = {}) {
  const { items = [], config = {}, llm = undefined, signal = undefined } = options
  const cfg = normalizeMergeConfig(config)
  const startedAt = Date.now()
  if (items.length === 0) return { merged: new Map(), status: 'skipped', reason: 'none' }
  if (!llm || typeof llm.stream !== 'function' || cfg.provider === '' || cfg.model === '') {
    return { merged: new Map(), status: 'skipped', reason: 'no-model' }
  }
  const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(cfg.timeoutMs)
    : undefined
  const signalIn = signal === undefined || signal === null
    ? timeoutSignal
    : (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal ?? new AbortController().signal]) : signal)
  try {
    const stream = llm.stream({
      provider: cfg.provider,
      model: cfg.model,
      system: '你只做压缩转述：把同一件事的两句话合成一句，不改写事实，不丢数字。',
      messages: [{ role: 'user', content: [{ type: 'text', text: buildRewritePrompt(items) }] }],
      maxTokens: Math.max(400, cfg.maxTokens),
      temperature: 0,
      reasoningEffort: 'off',
      signal: signalIn,
    })
    const collected = await collectStream(stream)
    if (collected.failure !== null) {
      return { merged: new Map(), status: 'error', reason: String(collected.failure?.code ?? collected.failure?.message ?? 'failure').slice(0, 60), elapsedMs: Date.now() - startedAt }
    }
    const raw = collected.text
    const parsedRewrite = parseRewrites(raw, items)
    // F5：重写句里的数字必须在 A、B 两句里都能找到（同摘要那条一样的规则）。
    // 不通过就丢掉，调用方退回"A；B"拼接——那句话会成为检查点里唯一的记录，数字错了补不回来。
    const merged = new Map()
    for (const item of items) {
      const key = `${item.from}-${item.to}`
      const sentence = parsedRewrite.get(key)
      if (sentence === undefined) continue
      if (numbersMatch(sentence, `${item.a} ${item.b}`)) merged.set(key, sentence)
    }
    return { merged, status: merged.size === 0 ? 'error' : 'ok', rejected: parsedRewrite.size - merged.size, raw: raw.slice(0, 200), elapsedMs: Date.now() - startedAt }
  } catch (error) {
    return { merged: new Map(), status: 'error', reason: String(error?.message ?? error).slice(0, 80), elapsedMs: Date.now() - startedAt }
  }
}
