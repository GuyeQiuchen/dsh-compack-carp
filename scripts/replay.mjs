/**
 * 回放：拿真实会话日志跑一遍压缩流程，把检查点原样打出来（不接引擎、不调模型）。
 *
 * 用法：
 *   node scripts/replay.mjs <session.jsonl> [--from 42345] [--to 45506] [--target 68000] [--group 5] [--shares 69/20/10] [--passes 2]
 *
 * `--passes 2` 把第一遍产出的检查点当上一份检查点接回来，用来看逐级退（第二次压缩时怎么往下走）。
 *
 * 为什么要有它（2026-12-11）：主人连着说"方案这么清楚还是做成这样"——
 * 之前的验证全是单测（我自己出题自己判卷），没有一次在真实会话上把检查点打出来对照规格。
 * 这个脚本只做一件事：让规格能对着真实输出看。
 *
 * 读的是解压后的会话日志（session.v4.jsonl）；.zstd 先 zstd -dc 出来再喂进来。
 */
import { readFileSync } from 'node:fs'
import { assignBlocks, projectRegion, parseCarriedBlocks } from '../lib/linear.js'

const args = process.argv.slice(2)
const file = args.find((arg) => !arg.startsWith('--'))
if (file === undefined) {
  console.error('用法：node scripts/replay.mjs <session.jsonl> [--from N] [--to N] [--target N] [--group N]')
  process.exit(1)
}
const opt = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  if (at < 0) return fallback
  const raw = args[at + 1]
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}
const from = opt('from', 0)
const to = opt('to', Number.MAX_SAFE_INTEGER)
const target = opt('target', 68000)
const group = opt('group', 5)
const nearShare = opt('near', 0.79)
const midShare = opt('mid', 0.15)
const keywordShare = opt('keyword', 0.05)

const estimate = (text) => Math.ceil(String(text ?? '').length / 1.7)

/** 从一条 message 事件里抽出正文（只认 text 块）。 */
function textOf(data) {
  const content = data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

const nodes = []
for (const line of readFileSync(file, 'utf8').split('\n')) {
  if (line.includes('"user/message"') === false && line.includes('"assistant/message"') === false) continue
  let event
  try {
    event = JSON.parse(line)
  } catch {
    continue
  }
  const seq = Number(event?.seq)
  if (!Number.isFinite(seq) || seq < from || seq > to) continue
  const type = String(event?.type ?? '')
  const data = event?.data?.message !== undefined ? event.data.message : event?.data ?? {}
  const meta = event?.data ?? {}
  const kind = String(data?.source?.kind ?? '')
  // 注入类不进投影（和插件里同一份名单）
  if (['runtime-context', 'time-context', 'skill-catalog', 'agent-instructions', 'tool-jobs', 'daily-snapshot', 'compact-checkpoint'].includes(kind)) continue
  if (type === 'user/message' && kind === 'user') {
    const text = textOf(data)
    if (text !== '') nodes.push({ seq, role: 'user', text, time: new Date(Number(event?.time ?? 0)).toISOString() })
  } else if (type === 'assistant/message') {
    const text = textOf(data)
    if (text !== '') nodes.push({ seq, role: 'assistant', text, time: new Date(Number(event?.time ?? 0)).toISOString() })
  }
}

if (nodes.length === 0) {
  console.error('没抽到任何对话节点（检查 --from/--to 与文件）')
  process.exit(2)
}

// 工具结果整条不进（和 index.js 的过滤一致）
const entries = nodes.map((node) => ({ seq: node.seq, text: node.text, kind: node.role }))
const blocks = assignBlocks(nodes)
const out = projectRegion({
  entries,
  blocks,
  targetTokens: target,
  estimate,
  nearShare,
  midShare,
  keywordShare,
})

const passes = Math.max(1, opt('passes', 1))
if (passes > 1) {
  // 两遍回放：第一遍照常压，第二遍把第一遍的块行当作"上一份检查点"接回去。
  // 这是唯一能验证「逐级退」的办法——单遍投影里没有继承块。
  const split = Math.floor(nodes.length * 0.6)
  const first = nodes.slice(0, split)
  const second = nodes.slice(split)
  const render = (list, carried) => {
    const group1 = assignBlocks(list)
    const blocks1 = [...carried, ...group1]
    const entries1 = list.map((node) => ({ seq: node.seq, text: node.text, kind: node.role }))
    return projectRegion({ entries: entries1, blocks: blocks1, targetTokens: target, estimate, nearShare, midShare, keywordShare })
  }
  const pass1 = render(first, [])
  console.log(`# 第一遍 seq ${first[0].seq}-${first[first.length - 1].seq}：${pass1.stats.mid} 条事实 / ${pass1.stats.far} 条关键词`)
  for (const entry of pass1.entries) {
    const text = String(entry.text)
    if (/^\[块 seq/.test(text)) console.log('   ' + text.slice(0, 150))
  }
  const carried = parseCarriedBlocks(pass1.entries.map((entry) => String(entry.text)).join('\n'))
  console.log(`# 继承块解析出 ${carried.length} 条（原档：${carried.map((b) => b.carried).join(',')}）`)
  const pass2 = render(second, carried)
  console.log(`# 第二遍 seq ${second[0].seq}-${second[second.length - 1].seq}：near ${pass2.stats.near} / mid ${pass2.stats.mid} / far ${pass2.stats.far}`)
  for (const entry of pass2.entries) {
    const text = String(entry.text)
    if (/^\[块 seq|^\[关键词索引/.test(text)) console.log('   ' + text.slice(0, 150))
  }
  process.exit(0)
}
console.log(`# 回放 seq ${nodes[0].seq}-${nodes[nodes.length - 1].seq}：${nodes.length} 条消息 → ${blocks.length} 块`)
console.log(`# 档位：near ${out.stats.near} / mid ${out.stats.mid} / far ${out.stats.far}，输出 ${out.stats.tokens} token（target ${target}）`)
console.log('')
for (const entry of out.entries) console.log(String(entry.text))
