/**
 * 原文取回工具（可删的小模块）。
 *
 * 压缩把远段折成关键词，原文留在会话日志里——但「留在」不等于「拿得到」。
 * 这里补三个只读工具：
 *   jiyu_search  按关键词在被折掉的原文里找，返回命中的 seq 和摘录
 *   jiyu_recall  按 seq 区间把原文读回来，按字符分页，免得一次灌爆
 *   jiyu_blocks  列出最近一次压缩的块（档位、seq 区间、分档理由）
 *
 * 不碰投影、不碰压缩决策、不注册压缩后端。删掉本文件与 tool.js 里那几行即可回退。
 */
import { readReport, TIER_NAMES, TIER_REASONS } from './report.js'
import { queryBlockIndex, readBlockIndex } from './block-index.js'
import { readToolOutput, searchToolOutput } from './tool-archive.js'
import { NO_PRUNE_MARKER } from './no-prune-marker.js'

const DEFAULT_PAGE_CHARS = 6000
const SNIPPET_PAD = 60

/**
 * 从事件里抽正文。拿不到就返回空串。
 *
 * 宿主的真实形状是「事件包着消息」：
 *   assistant/message → data.message.content[]
 *   tool/result       → data.message.content[]
 *   tool/call         → data.name + data.arguments
 * 旧形状（data.content / data.text）留作兜底，测试 fixture 也有用。
 * reasoning 段不进检索：那是草稿，不是说过的话。
 */
// 2026-11-22 为什么：0.4.3 只认 data.content / data.text，拿真日志量过——
// 956 条 assistant/message 里 0 条可读、754 条 tool/result 里 0 条可读，
// 也就是 jiyu_search 实际只能搜到用户消息。修好后是 959/960、758/758。
// 验：用真实事件形状手工复测；当前 test/ 没有 recall 脚本。
export function textOfEvent(event) {
  const data = event?.data ?? {}
  const msg = data.message ?? data
  const parts = []
  const push = (value) => {
    if (typeof value === 'string' && value.trim() !== '') parts.push(value)
  }
  if (typeof msg.text === 'string') push(msg.text)
  if (typeof data.text === 'string') push(data.text)
  const content = msg.content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        push(part)
        continue
      }
      if (part === null || typeof part !== 'object') continue
      const type = String(part.type ?? '')
      // 2026-11-24：白名单。只认「说出口的话」和「工具进出」两类；
      // reasoning/thinking 以及以后宿主新增的类型，一律不进检索（它们没有价值，还会喂回循环）。
      if (type === 'text') {
        if (typeof part.text === 'string') push(part.text)
        continue
      }
      if (type === 'tool-call' || type === 'tool_use') {
        const name = String(part.name ?? part.toolName ?? 'tool')
        push(toolCallLine(name, part.input ?? part.arguments ?? part.args))
        continue
      }
      if (type === 'tool-result' || type === 'tool_result') {
        push(typeof part.content === 'string' ? part.content : '')
        continue
      }
    }
  }
  // tool/call 事件：名字和参数挂在 data 上，不在 content 里
  if (typeof data.name === 'string' && data.arguments !== undefined) {
    push(toolCallLine(data.name, data.arguments))
  }
  if (typeof data.result === 'string') push(data.result)
  return parts.join('\n').trim()
}

function toolCallLine(name, input) {
  let args = ''
  try {
    args = typeof input === 'string' ? input : JSON.stringify(input ?? {})
  } catch {
    args = ''
  }
  return `[调用 ${name}] ${args}`.trim()
}

/** 事件角色，给人看。 */
function roleOf(event) {
  const t = String(event?.type ?? '')
  if (t.startsWith('user/')) return '用户'
  if (t.startsWith('assistant/')) return '助手'
  if (t.startsWith('tool/')) return '工具'
  return t || '事件'
}

/** 把关键词切成词元：空格分开，中文不再拆。 */
function queryTerms(query) {
  return String(query ?? '')
    .split(/[\s,，、]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
}

/** 命中数：几个词出现在同一段文本里。 */
function hitCount(text, terms) {
  const s = String(text ?? '').toLowerCase()
  let n = 0
  for (const t of terms) if (s.includes(t)) n += 1
  return n
}

/** 截一段带上下文的摘录。 */
function snippet(text, term) {
  const s = String(text ?? '').replace(/\s+/g, ' ')
  const lower = s.toLowerCase()
  const at = lower.indexOf(String(term ?? '').toLowerCase())
  if (at < 0) return s.slice(0, SNIPPET_PAD * 2)
  const from = Math.max(0, at - SNIPPET_PAD)
  const to = Math.min(s.length, at + SNIPPET_PAD)
  return `${from > 0 ? '…' : ''}${s.slice(from, to)}${to < s.length ? '…' : ''}`
}

/**
 * 按 seq 区间读原文，按字符分页。
 *
 * offset 是「已经交付过的字符数」；下一页从它接着给。
 * 跳过和写入用同一口径累加，否则 offset 会错位、整条事件被静默丢掉。
 * @returns {{text: string, total: number, nextOffset: number|null, chars: number}}
 */
export function readRange(events, from, to, offset = 0, maxChars = DEFAULT_PAGE_CHARS) {
  const lo = Number(from)
  const hi = Number(to)
  const lines = []
  for (const ev of events) {
    const seq = Number(ev?.seq)
    if (!Number.isFinite(seq) || seq < lo || seq > hi) continue
    const text = textOfEvent(ev)
    if (text === '') continue
    lines.push(`[seq ${seq}] ${text}`)
  }
  const total = lines.length
  const full = lines.join('\n')
  const pageBudget = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : DEFAULT_PAGE_CHARS
  const rawOffset = Number(offset)
  const startOffset = Number.isFinite(rawOffset) ? Math.min(full.length, Math.max(0, Math.floor(rawOffset))) : 0
  if (total === 0 || startOffset >= full.length) {
    return { text: '', total, nextOffset: null, chars: 0 }
  }
  let end = Math.min(full.length, startOffset + pageBudget)
  // 窗口内能放下完整一行时优先在换行处收口，让下一页从新的 [seq N] 开头起读；
  // 单行本身超预算时直接按字符切开，保证任何一页都不超过 maxChars。
  if (end < full.length) {
    const lastNl = full.lastIndexOf('\n', end - 1)
    if (lastNl >= startOffset) {
      end = lastNl + 1
    } else {
      const tailCode = full.charCodeAt(end - 1)
      if (end - startOffset > 1 && tailCode >= 0xd800 && tailCode <= 0xdbff) end -= 1
    }
  }
  const text = full.slice(startOffset, end)
  const nextOffset = end >= full.length ? null : end
  return { text, total, nextOffset, chars: text.length }
}

/** blocks 里每块的 seq 范围。 */
function blockRange(block) {
  const m = /^(\d+)-(\d+)$/.exec(String(block?.seq ?? ''))
  if (m === null) return null
  return { from: Number(m[1]), to: Number(m[2]), tier: Number(block?.tier ?? 0) }
}

/** 判断某个 seq 是否落在最近一次压缩的范围内。 */
export function shadowedSet(report) {
  const set = new Set()
  const blocks = Array.isArray(report?.blocks) ? report.blocks : []
  for (const block of blocks) {
    const range = blockRange(block)
    if (range === null) continue
    // 报告可能被手改过；区间上限 20 万足够覆盖任何真实会话
    const to = Math.min(range.to, range.from + 200000)
    for (let s = range.from; s <= to; s += 1) set.add(s)
  }
  // 2026-11-27 修（审查 B8）：blocks 只列被折的块；最近那批「原文还在窗口里」的块
  // 不在表里，原来会被标成「在窗口内」——可它其实已经被这次压缩盖住了。
  // 报告的 shadowed 是本次压缩覆盖的完整区间，拿它兜底。
  const shadowed = report?.shadowed
  if (shadowed !== null && typeof shadowed === 'object') {
    const from = Number(shadowed.start ?? 0)
    const to = Number(shadowed.end ?? 0)
    // seq 从 0 开始也合法；blocks 与 shadowed 要合并，不能用「blocks 为空」才兜底。
    if (Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to >= from) {
      for (let s = from; s <= Math.min(to, from + 200000); s += 1) set.add(s)
    }
  }
  return set
}

/** 先找本会话的报告，找不到退回最近一份（单会话机器上通常是同一份）。 */
function reportFor(exec) {
  const id = String(exec?.agent?.session?.id ?? '')
  try {
    const own = readReport(0, id)
    if (own !== null && typeof own === 'object') return own
  } catch {}
  try {
    const any = readReport(0, '')
    if (any !== null && typeof any === 'object') return any
  } catch {}
  return null
}

function resolveSession(exec) {
  const session = exec?.agent?.session ?? exec?.session
  if (session === null || session === undefined) return null
  // 宿主给的是 Session 对象：snapshotEvents() 是公开读法，events 只是旧形状兜底
  try {
    if (typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    }
  } catch {}
  try {
    const events = session.events
    if (Array.isArray(events)) return events
  } catch {}
  return null
}

function textResult(name, description, parameters, run) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_args, result) => [{ type: 'text', text: result.text }],
    },
    async execute(args, exec) {
      try {
        const text = await run(args ?? {}, exec)
        return { text: name === 'jiyu_recall' ? `${NO_PRUNE_MARKER}\n${text}` : text }
      } catch (error) {
        return { text: `error: ${String(error?.message ?? error)}` }
      }
    },
  }
}

/**
 * 挂三个只读取回工具。
 * @param ctx - 插件上下文。
 * @returns 注册了几个。
 */
export function registerRecallTools(ctx) {
  const tools = ctx?.tools ?? (typeof ctx?.get === 'function' ? ctx.get('tools') : undefined)
  if (tools === undefined || tools === null || typeof tools.register !== 'function') return 0
  const definitions = [
    textResult(
      'jiyu_search',
      '按关键词在被压缩过的原文里搜（只读会话日志，不触发压缩）。返回命中的 seq 和摘录，拿到 seq 后用 jiyu_recall 读回全文。词用空格分隔，命中越多越靠前',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          limit: { type: 'integer', minimum: 1, maximum: 30 },
          all: { type: 'boolean' },
        },
        required: ['query'],
      },
      (args, exec) => {
        const events = resolveSession(exec)
        if (events === null) return '拿不到当前会话的事件，无法检索'
        const terms = queryTerms(args.query)
        if (terms.length === 0) return 'query 为空'
        const limit = Number(args.limit) || 8
        const report = reportFor(exec)
        const shadowed = args.all === true ? new Set() : shadowedSet(report)
        const scored = []
        for (const ev of events) {
          const text = textOfEvent(ev)
          if (text === '') continue
          const hits = hitCount(text, terms)
          if (hits === 0) continue
          const seq = Number(ev?.seq)
          if (!Number.isFinite(seq)) continue
          scored.push({ seq, hits, faded: shadowed.has(seq), text })
        }
        if (scored.length === 0) return `没搜到：${terms.join(' ')}`
        scored.sort((a, b) => b.hits - a.hits || a.seq - b.seq)
        const lines = scored.slice(0, limit).map((row) => {
          const tag = row.faded ? '已折叠' : '在窗口内'
          return `seq ${row.seq} [${row.hits} 词, ${tag}] ${snippet(row.text, terms[0])}`
        })
        return `命中 ${scored.length} 条（显示前 ${lines.length}）：\n${lines.join('\n')}`
      },
    ),
    textResult(
      'jiyu_recall',
      '按 seq 区间把会话原文读回来，或按 id 读回被即时卸载的工具输出全文（只读）。会按字符分页，返回 nextOffset 时用同一个 from/to 或 id 加 offset 继续；传 id 时可用 query 先在归档内检索命中位置（不区分大小写），拿到命中 offset 再分页读那一小段',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          from: { type: 'integer', minimum: 0 },
          to: { type: 'integer', minimum: 0 },
          id: { type: 'string', minLength: 1, maxLength: 200 },
          query: { type: 'string', minLength: 1, maxLength: 200 },
          maxHits: { type: 'integer', minimum: 1, maximum: 20 },
          offset: { type: 'integer', minimum: 0 },
          maxChars: { type: 'integer', minimum: 500, maximum: 20000 },
        },
      },
      (args, exec) => {
        const maxChars = Number(args.maxChars) || DEFAULT_PAGE_CHARS
        const offset = args.offset ?? 0
        const query = typeof args.query === 'string' ? args.query.trim() : ''
        if (typeof args.id === 'string' && args.id.trim() !== '') {
          const id = args.id.trim()
          const sessionId = String(exec?.agent?.session?.id ?? exec?.session?.id ?? '')
          if (query !== '') {
            const found = searchToolOutput({ id, sessionId, query, maxHits: args.maxHits })
            if (found === null) return `找不到已归档的工具输出：id=${args.id}`
            if (found.total === 0) return `工具输出 id=${id}（共 ${found.chars} 字）没有找到：${query}`
            const lines = found.hits.map((hit, index) => `${index + 1}. offset=${hit.offset} · 行 ${hit.line}：${hit.snippet}`)
            const count = found.total > found.shown
              ? `命中 ${found.total} 处（显示前 ${found.shown} 处）`
              : `命中 ${found.total} 处`
            return `工具输出 id=${id}（共 ${found.chars} 字，${count}）\n${lines.join('\n')}\n继续读取：jiyu_recall id=${id} offset=${found.hits[0].offset} maxChars=2000`
          }
          const page = readToolOutput({ id, sessionId, offset, maxChars })
          if (page === null) return `找不到已归档的工具输出：id=${args.id}`
          if (page.text === '') return `工具输出 id=${args.id} 没有更多正文（共 ${page.total} 字）`
          const tail = page.nextOffset === null ? '（已到末尾）' : `\n还有更多：offset=${page.nextOffset}`
          return `工具输出 id=${args.id}（共 ${page.total} 字，本页 ${page.chars} 字）\n${page.text}${tail}`
        }
        if (query !== '') return '按 query 检索归档需要同时提供 id'
        if (!Number.isFinite(Number(args.from)) || !Number.isFinite(Number(args.to))) {
          return '需要 from/to 区间，或已卸载工具输出的 id'
        }
        const events = resolveSession(exec)
        if (events === null) return '拿不到当前会话的事件，无法取回'
        const page = readRange(events, args.from, args.to, offset, maxChars)
        if (page.text === '') return `seq ${args.from}-${args.to} 没有可读的正文`
        const tail = page.nextOffset === null ? '（已到末尾）' : `\n还有更多：offset=${page.nextOffset}`
        return `seq ${args.from}-${args.to}（${page.total} 条事件，本页 ${page.chars} 字）\n${page.text}${tail}`
      },
    ),
    textResult(
      'jiyu_blocks',
      '列出最近一次压缩的块：每块落在哪一档（原文/事实行/关键词）、seq 区间、为什么这么分。想知道「哪一段被折成关键词了」时用它，然后拿区间去 jiyu_recall',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          tier: { type: 'integer', minimum: 0, maximum: 2 },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
      (args, exec) => {
        const report = reportFor(exec)
        if (report === null) return '还没有压缩报告'
        const tier = Number.isInteger(args.tier) ? args.tier : null
        const limit = Number(args.limit) || 40
        const blocks = (Array.isArray(report.blocks) ? report.blocks : [])
          .filter((b) => tier === null || Number(b?.tier) === tier)
          .slice(0, limit)
        if (blocks.length === 0) return '这次压缩没有符合条件的块'
        const head = `压缩于 ${report.at ?? '?'}：${report.before ?? '?'} → ${report.after ?? '?'} tokens，覆盖 seq ${report.seqFrom}-${report.seqTo}`
        const lines = blocks.map((b) => `seq ${b.seq} · ${TIER_NAMES[Number(b.tier)] ?? b.tier} · ${TIER_REASONS[b.reason] ?? b.reason ?? ''}`)
        return `${head}\n${lines.join('\n')}`
      },
    ),
    textResult(
      'jiyu_find',
      '在最近一次压缩的块里找「哪一块说过 X」（只读本机索引，零模型调用）。返回几个块区间和摘录，拿到区间后用 jiyu_recall 读那几条原文——比按关键词猜 seq 区间便宜得多。适合查「那句话是在哪一块」「某个数字/决定是在哪」',
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          limit: { type: 'integer', minimum: 1, maximum: 10 },
        },
        required: ['query'],
      },
      (args, exec) => {
        const index = readBlockIndex(String(args.session ?? exec?.agent?.session?.id ?? ''))
        if (index === null) return '还没有块索引：要等一次压缩之后才会有（压缩时会写本机 side 文件）'
        const limit = Number(args.limit) || 3
        const hits = queryBlockIndex(index, args.query, { limit })
        if (hits.length === 0) return `块索引里没有命中：${args.query}`
        // 摘录要围绕命中词，而不是永远取开头 60 字：
        // 合并后的行正文有一两千字，取开头等于把命中的那句藏起来。
        const terms = String(args.query).split(/\s+/).filter((w) => w !== '')
        const around = (text) => {
          const flat = String(text).replace(/\s+/g, ' ')
          let at = -1
          for (const term of terms) {
            const found = flat.indexOf(term)
            if (found >= 0 && (at < 0 || found < at)) at = found
          }
          if (at < 0) return flat.slice(0, 60)
          const start = Math.max(0, at - 20)
          return (start > 0 ? '…' : '') + flat.slice(start, start + 60)
        }
        const lines = hits.map((hit) => {
          return `seq ${hit.from}-${hit.to}（分 ${hit.score.toFixed(1)}）${around(hit.text)}…`
        })
        return `索引用的是 ${index.at ?? '?'} 那次压缩的 ${index.blocks.length} 个块：\n${lines.join('\n')}`
      },
    ),
  ]
  let count = 0
  for (const definition of definitions) {
    try {
      // 注册要落在 effect 作用域里：插件卸载时宿主才能回收，重载也不会撞名
      if (typeof ctx?.effect === 'function') ctx.effect(() => tools.register(definition))
      else tools.register(definition)
      count += 1
    } catch (error) {
      console.warn(`compaction-jiyu: ${definition.name} skipped: ${String(error?.message ?? error)}`)
    }
  }
  return count
}
