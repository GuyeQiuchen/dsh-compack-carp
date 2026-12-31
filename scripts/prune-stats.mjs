#!/usr/bin/env node
// 统计鲫鱼小切：切除、取回、模型请求费用。
// 口径：小切用插件自己的 estimateEntryTokens；请求费用按 deepseek-flash 官方空闲价，
// 只计未缓存输入与输出，缓存命中另列但不计入。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import zlib from 'node:zlib'
import { parseArgs } from 'node:util'

const TZ = 'Asia/Shanghai'
const RETRIEVAL_TOOLS = new Set(['jiyu_recall', 'jiyu_search', 'jiyu_blocks', 'jiyu_find'])
const PRICES = {
  offpeak: { input: 1, output: 4, cache: 0.02 },
  peak: { input: 2, output: 8, cache: 0.04 },
}

// 与 lib/compiler/tokens.js 的 estimateEntryTokens 保持一致。
const WORD_RE = /[a-zA-Z]+|[0-9]+|[^\sa-zA-Z0-9]|\s+/g
const WIDE_RANGES = [
  [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xf900, 0xfaff],
  [0x3000, 0x303f], [0xff00, 0xffef], [0x3040, 0x30ff],
  [0x31f0, 0x31ff], [0xac00, 0xd7af], [0x1100, 0x11ff],
  [0x0e00, 0x0e7f], [0x0e80, 0x0eff], [0x0900, 0x097f],
  [0x0980, 0x09ff], [0x0a00, 0x0a7f], [0x0a80, 0x0aff],
  [0x0b00, 0x0b7f], [0x0b80, 0x0bff], [0x0c00, 0x0c7f],
  [0x0c80, 0x0cff], [0x0d00, 0x0d7f], [0x0d80, 0x0dff],
  [0x1000, 0x109f], [0x1780, 0x17ff],
]

const WEEKDAY_FMT = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' })
const HOUR_FMT = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' })
const LOCAL_DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
const LOCAL_TIME_FMT = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

function isWide(ch) {
  const code = ch.codePointAt(0)
  for (const [a, b] of WIDE_RANGES) if (code >= a && code <= b) return true
  return false
}

function estimateEntryTokens(text) {
  const s = String(text ?? '')
  let words = 0
  for (const token of s.match(WORD_RE) ?? []) if (token.trim() !== '') words += 1
  let wide = 0
  let narrow = 0
  for (const ch of s) {
    if (isWide(ch)) wide += 1
    else narrow += 1
  }
  return Math.max(words, Math.ceil((narrow * 3 + wide * 6) / 10))
}

function contentText(content) {
  return (Array.isArray(content) ? content : [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function localDay(d) {
  return LOCAL_DAY_FMT.format(d)
}

function localTime(ms) {
  return LOCAL_TIME_FMT.format(new Date(ms))
}

function parseWhen(value, now) {
  let s = String(value).trim()
  if (/^[0-9]{1,2}:[0-9]{2}(:[0-9]{2})?$/.test(s)) {
    const parts = s.split(':')
    const hh = parts[0].padStart(2, '0')
    const mm = parts[1]
    const ss = parts[2] ?? '00'
    s = `${localDay(now)}T${hh}:${mm}:${ss}+08:00`
  } else {
    s = s.replace(' ', 'T')
    if (!/(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(s)) s += '+08:00'
  }
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) throw new Error('无法解析时间: ' + value)
  return d
}

function ratesAt(ms) {
  const d = new Date(ms)
  const weekday = WEEKDAY_FMT.format(d)
  const hour = Number(HOUR_FMT.format(d))
  const peak = weekday !== 'Sat' && weekday !== 'Sun' && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))
  return peak ? PRICES.peak : PRICES.offpeak
}

function findSessionFile(dshHome, wanted) {
  const root = path.join(dshHome, 'sessions')
  if (!fs.existsSync(root)) throw new Error('找不到会话目录: ' + root)
  const matches = []
  for (const project of fs.readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const projectDir = path.join(root, project.name)
    for (const session of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue
      if (wanted && session.name !== wanted && session.name !== `session-${wanted}` && !session.name.includes(wanted)) continue
      const file = path.join(projectDir, session.name, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(file)) continue
      matches.push({ file, id: session.name, mtimeMs: fs.statSync(file).mtimeMs })
    }
  }
  if (matches.length === 0) throw new Error('找不到会话文件')
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return matches[0]
}

function emptyAgg() {
  return { count: 0, tokens: 0, outputTokens: 0, savedTokens: 0 }
}

function addAgg(agg, item) {
  agg.count += 1
  agg.tokens += item.tokens
  agg.outputTokens += item.outputTokens
  agg.savedTokens += item.savedTokens
}

function addRetrieval(map, name, content) {
  const tokens = Math.ceil(estimateEntryTokens(contentText(content)))
  const item = map.get(name) ?? { calls: 0, tokens: 0 }
  item.calls += 1
  item.tokens += tokens
  map.set(name, item)
}

async function scanSession(file, startMs, endMs) {
  const rootTools = new Set()
  const directCalls = new Map()
  const retrieval = new Map()
  const usage = { count: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, inputCost: 0, outputCost: 0, cacheCost: 0 }
  const requestLog = []
  const previewArchiveTurns = new Map()
  const retrievalRootIds = new Set()
  const retrievalResultSeqs = new Map()
  const stream = fs.createReadStream(file).pipe(zlib.createZstdDecompress())
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    const tm = Number(ev.time || 0)
    const data = ev.data || {}
    if (ev.type === 'tool/call') {
      if (data.callId && data.name) directCalls.set(data.callId, data.name)
      if (data.callId && data.name && RETRIEVAL_TOOLS.has(data.name)) retrievalRootIds.add(data.callId)
      if (tm >= startMs && tm < endMs && data.name) rootTools.add(data.name)
    } else if (ev.type === 'tool/result') {
      if (tm < startMs || tm >= endMs) continue
      const message = data.message || {}
      const preview = contentText(message.content)
      if (preview.startsWith('[已卸载]') && data.turn != null) {
        for (const match of preview.matchAll(/id=(t-[a-z0-9-]+)/g)) previewArchiveTurns.set(match[1], data.turn)
      }
      const callId = message.toolCallId || data.toolCallId
      if (callId && retrievalRootIds.has(callId)) {
        const seq = Number(ev.seq || 0)
        if (seq > (retrievalResultSeqs.get(callId) ?? -1)) retrievalResultSeqs.set(callId, seq)
      }
      const name = directCalls.get(callId)
      if (RETRIEVAL_TOOLS.has(name)) addRetrieval(retrieval, name, message.content || [])
    } else if (ev.type === 'tool/ptc-dispatch') {
      if (tm < startMs || tm >= endMs) continue
      if (RETRIEVAL_TOOLS.has(data.name)) {
        addRetrieval(retrieval, data.name, data.content || [])
        if (data.rootCallId) retrievalRootIds.add(data.rootCallId)
      }
    } else if (ev.type === 'assistant/message') {
      if (tm < startMs || tm >= endMs) continue
      const u = data.usage
      if (!u) continue
      const rates = ratesAt(tm)
      const input = Number(u.inputTokens || 0)
      const output = Number(u.outputTokens || 0)
      const cache = Number(u.cacheReadTokens || 0)
      const cacheWrite = Number(u.cacheWriteTokens || 0)
      usage.count += 1
      usage.inputTokens += input
      usage.outputTokens += output
      usage.cacheReadTokens += cache
      usage.cacheWriteTokens += cacheWrite
      usage.inputCost += input * rates.input / 1e6
      usage.outputCost += output * rates.output / 1e6
      usage.cacheCost += cache * rates.cache / 1e6
      requestLog.push({ seq: Number(ev.seq || 0), turn: data.turn, time: tm, usage: u })
    }
  }
  if (rootTools.size === 0) rootTools.add('run_code')
  return { rootTools, retrieval, usage, requestLog, previewArchiveTurns, retrievalResultSeqs }
}

async function readPruneLog(file, sessionId, startMs, endMs, rootTools) {
  const all = emptyAgg()
  const root = emptyAgg()
  const rootArchiveIds = new Set()
  let skipped = 0
  if (!fs.existsSync(file)) return { all, root, skipped, missing: true, rootArchiveIds }
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    if (o.session && o.session !== sessionId) continue
    const tm = Date.parse(o.at)
    if (!Number.isFinite(tm) || tm < startMs || tm >= endMs) continue
    if (o.applied === false) { skipped += 1; continue }
    const tokens = Number(o.tokens) || 0
    const outputTokens = Number(o.outputTokens) || 0
    const savedTokens = o.savedTokens == null ? Math.max(0, tokens - outputTokens) : (Number(o.savedTokens) || 0)
    const item = { tokens, outputTokens, savedTokens }
    addAgg(all, item)
    if (rootTools.has(o.tool)) {
      addAgg(root, item)
      if (o.archiveId) rootArchiveIds.add(String(o.archiveId))
    }
  }
  return { all, root, skipped, missing: false, rootArchiveIds }
}

function fmtInt(value) {
  return Math.round(Number(value) || 0).toLocaleString('en-US')
}

function fmtMoney(value) {
  return '¥' + Number(value).toFixed(4)
}

function summarizeRequests(requestLog, filter = () => true) {
  const turns = new Set()
  const summary = {
    count: 0,
    turns: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUncachedInput: 0,
    costOutput: 0,
    costUncachedBasis: 0,
    cacheCostReference: 0,
    costFullReference: 0,
  }
  for (const row of requestLog) {
    if (!filter(row)) continue
    const u = row.usage
    const rates = ratesAt(row.time)
    const input = Number(u.inputTokens || 0)
    const output = Number(u.outputTokens || 0)
    const cache = Number(u.cacheReadTokens || 0)
    if (row.turn != null) turns.add(row.turn)
    summary.count += 1
    summary.uncachedInputTokens += input
    summary.outputTokens += output
    summary.cacheReadTokens += cache
    summary.cacheWriteTokens += Number(u.cacheWriteTokens || 0)
    summary.costUncachedInput += input * rates.input / 1e6
    summary.costOutput += output * rates.output / 1e6
    summary.cacheCostReference += cache * rates.cache / 1e6
  }
  summary.turns = turns.size
  summary.costUncachedBasis = summary.costUncachedInput + summary.costOutput
  summary.costFullReference = summary.costUncachedBasis + summary.cacheCostReference
  return summary
}

async function main() {
  const parsed = parseArgs({
    options: {
      since: { type: 'string', default: '00:00' },
      until: { type: 'string' },
      session: { type: 'string' },
      'dsh-home': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (parsed.values.help) {
    console.log('用法: node scripts/prune-stats.mjs [--since HH:MM] [--until HH:MM] [--session ID] [--dsh-home PATH] [--json]')
    return
  }
  const now = new Date()
  const since = parseWhen(parsed.values.since, now)
  const until = parsed.values.until ? parseWhen(parsed.values.until, now) : now
  if (since.getTime() >= until.getTime()) throw new Error('起始时间必须早于结束时间')
  const dshHome = parsed.values['dsh-home'] || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const sessionInfo = findSessionFile(dshHome, parsed.values.session)
  const startMs = since.getTime()
  const endMs = until.getTime()
  const scan = await scanSession(sessionInfo.file, startMs, endMs)
  const prune = await readPruneLog(path.join(dshHome, 'fish-jiyu', 'tool-prune-shadow.jsonl'), sessionInfo.id, startMs, endMs, scan.rootTools)
  const affectedTurns = new Set()
  for (const archiveId of prune.rootArchiveIds) {
    const turn = scan.previewArchiveTurns.get(archiveId)
    if (turn != null) affectedTurns.add(turn)
  }
  const retrieval = scan.retrieval
  const retrievalNames = [...RETRIEVAL_TOOLS].filter((name) => retrieval.has(name))
  const retrievalTokens = retrievalNames.reduce((sum, name) => sum + retrieval.get(name).tokens, 0)
  const netCutTokens = prune.root.savedTokens - retrievalTokens
  const allRequests = summarizeRequests(scan.requestLog)
  const affectedRequests = summarizeRequests(scan.requestLog, (row) => affectedTurns.has(row.turn))
  const otherRequests = summarizeRequests(scan.requestLog, (row) => !affectedTurns.has(row.turn))
  const requestsBySeq = [...scan.requestLog].sort((a, b) => a.seq - b.seq)
  const retrievalRequestSeqs = new Set()
  for (const resultSeq of scan.retrievalResultSeqs.values()) {
    const next = requestsBySeq.find((row) => row.seq > resultSeq)
    if (next) retrievalRequestSeqs.add(next.seq)
  }
  const retrievalRequests = summarizeRequests(scan.requestLog, (row) => retrievalRequestSeqs.has(row.seq))
  const result = {
    window: { since: since.toISOString(), until: until.toISOString(), timeZone: TZ },
    session: { id: sessionInfo.id, file: sessionInfo.file },
    rootTools: [...scan.rootTools].sort(),
    cut: { visible: prune.root, all: prune.all, skipped: prune.skipped, missingLog: prune.missing },
    retrieval: Object.fromEntries(retrieval),
    requests: { affected: affectedRequests, afterRetrieval: retrievalRequests, other: otherRequests, all: allRequests },
    affectedTurns: [...affectedTurns].sort((a, b) => a - b),
    netCutTokens,
  }
  if (parsed.values.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  const lines = []
  lines.push(`窗口: ${localTime(startMs)} → ${localTime(endMs)} (${TZ})`)
  lines.push(`会话: ${sessionInfo.id}`)
  lines.push('')
  lines.push('小切（模型可见，外层工具）')
  if (prune.missing) {
    lines.push('  未找到小切日志')
  } else {
    const pct = prune.root.tokens > 0 ? (prune.root.savedTokens / prune.root.tokens * 100).toFixed(1) : '0.0'
    lines.push(`  ${fmtInt(prune.root.count)} 条 · ${fmtInt(prune.root.tokens)} → ${fmtInt(prune.root.outputTokens)} · 切除 ${fmtInt(prune.root.savedTokens)} (${pct}%)`)
  }
  if (prune.all.count !== prune.root.count) {
    lines.push('小切（日志全部，含内层，仅参考）')
    lines.push(`  ${fmtInt(prune.all.count)} 条 · ${fmtInt(prune.all.tokens)} → ${fmtInt(prune.all.outputTokens)} · 切除 ${fmtInt(prune.all.savedTokens)}`)
  }
  lines.push('')
  lines.push('取回')
  if (retrievalNames.length === 0) {
    lines.push('  无')
  } else {
    for (const name of retrievalNames) {
      const item = retrieval.get(name)
      lines.push(`  ${name} ${fmtInt(item.calls)} 次 · ${fmtInt(item.tokens)} tokens`)
    }
  }
  lines.push('')
  lines.push(`取回后的请求（每次取回后紧跟的模型请求，${fmtInt(retrievalRequests.turns)} 个回合）`)
  lines.push(`  ${fmtInt(retrievalRequests.count)} 次 · 未缓存输入 ${fmtInt(retrievalRequests.uncachedInputTokens)} · 输出 ${fmtInt(retrievalRequests.outputTokens)}`)
  lines.push(`  费用（未缓存输入+输出）: ${fmtMoney(retrievalRequests.costUncachedBasis)}`)
  lines.push(`  其中 未缓存输入 ${fmtMoney(retrievalRequests.costUncachedInput)} · 输出 ${fmtMoney(retrievalRequests.costOutput)}`)
  if (retrievalRequests.cacheReadTokens > 0) {
    lines.push(`  缓存命中 ${fmtInt(retrievalRequests.cacheReadTokens)} tokens（未计入；若按缓存价另加 ${fmtMoney(retrievalRequests.cacheCostReference)}）`)
  }
  if (retrievalRequests.cacheWriteTokens > 0) lines.push(`  缓存写入 ${fmtInt(retrievalRequests.cacheWriteTokens)} tokens`)
  lines.push('')
  lines.push(`请求（小切处理过的回合，${fmtInt(affectedRequests.turns)} 个）`)
  lines.push(`  ${fmtInt(affectedRequests.count)} 次 · 未缓存输入 ${fmtInt(affectedRequests.uncachedInputTokens)} · 输出 ${fmtInt(affectedRequests.outputTokens)}`)
  lines.push(`  费用（未缓存输入+输出）: ${fmtMoney(affectedRequests.costUncachedBasis)}`)
  lines.push(`  其中 未缓存输入 ${fmtMoney(affectedRequests.costUncachedInput)} · 输出 ${fmtMoney(affectedRequests.costOutput)}`)
  if (affectedRequests.cacheReadTokens > 0) {
    lines.push(`  缓存命中 ${fmtInt(affectedRequests.cacheReadTokens)} tokens（未计入；若按缓存价另加 ${fmtMoney(affectedRequests.cacheCostReference)}）`)
  }
  if (affectedRequests.cacheWriteTokens > 0) lines.push(`  缓存写入 ${fmtInt(affectedRequests.cacheWriteTokens)} tokens`)
  if (otherRequests.count > 0) {
    lines.push(`其他回合（未触发小切，仅参考，${fmtInt(otherRequests.turns)} 个）`)
    lines.push(`  ${fmtInt(otherRequests.count)} 次 · 未缓存输入 ${fmtInt(otherRequests.uncachedInputTokens)} · 输出 ${fmtInt(otherRequests.outputTokens)} · 费用 ${fmtMoney(otherRequests.costUncachedBasis)}`)
    if (otherRequests.cacheReadTokens > 0) {
      lines.push(`  缓存命中 ${fmtInt(otherRequests.cacheReadTokens)} tokens（未计入；若按缓存价另加 ${fmtMoney(otherRequests.cacheCostReference)}）`)
    }
  }
  lines.push('')
  lines.push(`净切: ${fmtInt(prune.root.savedTokens)} - ${fmtInt(retrievalTokens)} = ${fmtInt(netCutTokens)} tokens`)
  console.log(lines.join('\n'))
}

main().catch((error) => {
  console.error('错误: ' + (error?.message ?? error))
  process.exit(1)
})
