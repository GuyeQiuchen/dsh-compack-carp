/**
 * 操作账本（2026-11-30）。
 *
 * 替代约束区：只记录本次压缩窗口里「实际做了什么」，不判断语义重要性。
 *   - 文件：写过/改过/删过哪些文件；
 *   - 命令：跑过什么，按可执行名聚合；
 *   - 失败：哪些工具结果真的报错；
 *   - 产物：生成了什么可下载/打包文件。
 *
 * 边界：不调模型、不继承、不读旧账本；没有工具调用就返回空串。
 *
 * 2026-11-30 修：窗口按 prepared.start/end 扫全部事件，不再拿
 * shadowedSeqs（surface 节点）当工具事件来源；失败只认 isError；
 * 6 行固定配额；md 只算文件。
 */
import { resultDigest } from './engine/api.js'

export const MAX_LEDGER_ROWS = 6
export const MAX_LEDGER_CHARS = 360
export const HARD_LEDGER_ROWS = 8
export const HARD_LEDGER_CHARS = 480

const MAX_ROW_CHARS = 80
const FILE_KEYS = new Set([
  'file_path', 'filePath', 'path', 'target', 'target_path', 'targetPath',
  'output', 'output_path', 'outputPath', 'save_path', 'savePath', 'dest', 'destination',
])
const COMMAND_KEYS = new Set(['command', 'cmd', 'script'])
const ARTIFACT_RE = /\.(?:tgz|tar\.gz|zip|png|jpe?g|webp|gif|pdf)$/i
const WRITE_TOOL_RE = /(write|edit|patch|create|save|delete|remove|apply|present|upload|copy|move|rename)/i
const READ_TOOL_RE = /(read|cat|view|grep|search|glob|find|list)/i
const NOISE_COMMANDS = new Set(['cd', 'set', 'export', 'echo', 'for', 'done', 'fi', 'then', 'else', 'if', 'while', 'true', 'false', ':'])
const SECRET_RE = /(token|key|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+/gi
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._-]+/gi
const FLAG_SECRET_RE = /(--?(?:token|key|secret|password|api[_-]?key)\s+)\S+/gi

function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

function textOfContent(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function parseArgs(value) {
  if (value === null || value === undefined) return {}
  if (typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function collectValues(value, keys, out = [], depth = 0) {
  if (depth > 3 || value === null || value === undefined) return out
  if (Array.isArray(value)) {
    for (const item of value) collectValues(item, keys, out, depth + 1)
    return out
  }
  if (typeof value !== 'object') return out
  for (const [key, item] of Object.entries(value)) {
    if (keys.has(key) && typeof item === 'string' && item.trim() !== '') out.push(item.trim())
    else collectValues(item, keys, out, depth + 1)
  }
  return out
}

function shortPath(value) {
  const clean = String(value ?? '').replace(/\\/g, '/').replace(/[\u0000-\u001f]/g, '').trim()
  if (clean === '') return ''
  if (/^https?:\/\//i.test(clean)) return ''
  const parts = clean.split('/').filter(Boolean)
  return clip(parts.slice(-2).join('/'), 72)
}

function sanitize(value, max = 80) {
  return clip(String(value ?? '').replace(BEARER_RE, '$1***').replace(SECRET_RE, '$1=***').replace(FLAG_SECRET_RE, '$1***'), max)
}

function isArtifactPath(value) {
  return ARTIFACT_RE.test(String(value ?? '').replace(/[?#].*$/, ''))
}

function commandFamily(value) {
  let first = String(value ?? '').split(/\r?\n/)[0].trim()
  if (first === '') return ''
  // 去掉 set -e、cd ... &&、环境变量赋值，再取第一个可执行名。
  for (let i = 0; i < 4; i += 1) {
    first = first.replace(/^(?:set\s+-[a-z]+\s*;?\s*)/i, '')
    first = first.replace(/^cd\s+[^&;]+\s*(?:&&|;)\s*/i, '')
    first = first.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S+\s+/, '')
  }
  const match = first.match(/^([A-Za-z0-9_./-]+)/)
  const family = match === null ? '' : match[1]
  return NOISE_COMMANDS.has(family.toLowerCase()) ? '' : family
}

function eventLookup(session) {
  if (session === null || session === undefined) return () => undefined
  if (typeof session.eventAt === 'function') {
    return (seq) => {
      const event = session.eventAt(seq)
      return event === null ? undefined : event
    }
  }
  const events = Array.isArray(session.events) ? session.events : []
  const bySeq = new Map()
  for (const event of events) if (Number.isInteger(event?.seq)) bySeq.set(event.seq, event)
  return (seq) => bySeq.get(seq)
}

function eventCall(event) {
  const data = event?.data ?? {}
  const name = String(data.name ?? data.toolName ?? data.tool?.name ?? '')
  const args = parseArgs(data.arguments ?? data.args ?? data.input ?? data.tool?.arguments)
  const callId = String(data.callId ?? data.id ?? data.tool?.callId ?? '')
  return { name, args, callId }
}

function eventResult(event) {
  const data = event?.data ?? {}
  const message = data.message ?? data
  const text = textOfContent(message.content ?? data.content)
  const digest = sanitize(resultDigest(text))
  const callId = String(message.toolCallId ?? message.source?.callId ?? data.callId ?? data.toolCallId ?? '')
  const structuredError = message.isError === true || data.isError === true || (data.error !== undefined && data.error !== null && data.error !== false)
  return { digest, callId, error: structuredError }
}

function range(seqs) {
  const list = seqs.filter((seq) => Number.isInteger(seq) && seq >= 0).sort((a, b) => a - b)
  if (list.length === 0) return ''
  return list.length === 1 ? `seq ${list[0]}` : `seq ${list[0]}-${list[list.length - 1]}`
}

function windowRange(prepared) {
  const start = Number(prepared?.start ?? prepared?.shadowedSeqs?.[0] ?? 0)
  const end = Number(prepared?.end ?? prepared?.shadowedSeqs?.[prepared?.shadowedSeqs?.length - 1] ?? 0)
  if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start) return [start, end]
  const seqs = Array.isArray(prepared?.shadowedSeqs) ? prepared.shadowedSeqs.map(Number).filter((seq) => Number.isInteger(seq) && seq >= 0) : []
  if (seqs.length === 0) return [0, 0]
  let min = seqs[0]
  let max = seqs[0]
  for (const seq of seqs) {
    if (seq < min) min = seq
    if (seq > max) max = seq
  }
  return [min, max]
}

/**
 * 从一次压缩的待压区抽操作账本。
 * @param prepared - 已计价快照（含 start/end 或 shadowedSeqs / session）。
 * @param options - `{ maxRows, maxChars }`。
 * @returns `{ text, rows, stats, from, to }`；没有可记操作时 text 为空串。
 */
export function collectOperationLedger(prepared, options = {}) {
  const [from, to] = windowRange(prepared)
  const maxRows = Math.min(HARD_LEDGER_ROWS, Math.max(1, Number(options.maxRows ?? MAX_LEDGER_ROWS)))
  const maxChars = Math.min(HARD_LEDGER_CHARS, Math.max(80, Number(options.maxChars ?? MAX_LEDGER_CHARS)))
  const eventAt = eventLookup(prepared?.session)
  const calls = []
  const results = []
  if (from > 0 && to >= from) {
    for (let seq = from; seq <= to; seq += 1) {
      let event
      try {
        event = eventAt(seq)
      } catch {
        continue
      }
      if (event === null || event === undefined) continue
      const type = String(event.type ?? '')
      if (type === 'tool/call' || type === 'tool-call') calls.push({ seq, ...eventCall(event) })
      else if (type === 'tool/result' || type === 'tool-result') results.push({ seq, ...eventResult(event) })
    }
  }

  const files = new Map()
  const commands = new Map()
  const artifacts = new Map()
  let commandCalls = 0
  for (const call of calls) {
    for (const value of collectValues(call.args, COMMAND_KEYS)) {
      const family = commandFamily(value)
      if (family === '') continue
      const old = commands.get(family)
      commands.set(family, {
        name: family,
        count: (old?.count ?? 0) + 1,
        firstSeq: old?.firstSeq ?? call.seq,
        lastSeq: call.seq,
      })
      commandCalls += 1
    }

    const paths = collectValues(call.args, FILE_KEYS).map(shortPath).filter(Boolean)
    const writes = WRITE_TOOL_RE.test(call.name) && !READ_TOOL_RE.test(call.name)
    for (const file of paths) {
      if (isArtifactPath(file)) {
        if (writes) {
          const old = artifacts.get(file)
          if (old === undefined || call.seq > old.seq) artifacts.set(file, { path: file, seq: call.seq })
        }
        continue
      }
      if (writes) {
        const old = files.get(file)
        if (old === undefined || call.seq > old.seq) files.set(file, { path: file, seq: call.seq })
      }
    }
  }

  const failureByDigest = new Map()
  let failureCount = 0
  for (const result of results) {
    if (!result.error) continue
    failureCount += 1
    if (result.digest === '') continue
    const old = failureByDigest.get(result.digest)
    if (old === undefined || result.seq > old.seq) failureByDigest.set(result.digest, { seq: result.seq, digest: result.digest })
  }
  const failureRows = [...failureByDigest.values()]
    .sort((a, b) => b.seq - a.seq)
    .map((item) => ({ kind: 'failure', text: `失败：${item.digest}（seq ${item.seq}）`, seq: item.seq }))

  const artifactRows = [...artifacts.values()]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, 2)
    .map((item) => ({ kind: 'artifact', text: `产物：${item.path}（seq ${item.seq}）`, seq: item.seq }))

  const fileRows = []
  if (files.size > 0) {
    const list = [...files.values()].sort((a, b) => b.seq - a.seq)
    const names = list.slice(0, 4).map((item) => item.path).join('、')
    fileRows.push({ kind: 'files', text: `文件：${names}${list.length > 4 ? ` 等 ${list.length} 个` : ''}（${range(list.map((item) => item.seq))}）`, seq: list[0].seq })
  }

  const commandRows = []
  if (commands.size > 0) {
    const top = [...commands.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    const names = top.slice(0, 3).map((item) => `${item.name} ×${item.count}`).join('、')
    commandRows.push({ kind: 'command', text: `命令：${names}${top.length > 3 ? ` 等 ${top.length} 类` : ''}（共 ${commandCalls} 次）`, seq: top[0].lastSeq })
  }

  const rows = [...failureRows.slice(0, 2), ...artifactRows, ...fileRows, ...commandRows]
  const header = `[本次操作 · ${range([from, to])}]`
  const lines = [header]
  const renderedRows = []
  let chars = header.length
  for (const row of rows) {
    if (renderedRows.length >= maxRows) break
    const available = maxChars - chars - 3
    if (available < 8) break
    const text = clip(row.text, Math.min(MAX_ROW_CHARS, available))
    if (text === '') break
    const line = `- ${text}`
    lines.push(line)
    renderedRows.push({ kind: row.kind, text, seq: row.seq })
    chars += line.length + 1
  }

  return {
    text: renderedRows.length > 0 ? lines.join('\n') : '',
    rows: renderedRows,
    stats: {
      files: files.size,
      commands: commands.size,
      failures: failureCount,
      artifacts: artifacts.size,
    },
    from,
    to,
  }
}

/** 把一段文本插到检查点最前；空串不插。 */
export function prependEntry(entries, text, seq, kind = 'ledger') {
  if (String(text ?? '') === '') return Array.isArray(entries) ? entries : []
  return [{ seq: Number(seq) || 0, kind, text: String(text) }, ...(Array.isArray(entries) ? entries : [])]
}

/** 把账本插到检查点最前；空串不插。 */
export function prependOperationLedger(entries, text, seq) {
  return prependEntry(entries, text, seq, 'ledger')
}
