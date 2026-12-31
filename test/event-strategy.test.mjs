/**
 * 事件策略（strategy='event'）的单元测试：三段份额、FIFO 降级、锚点过滤、单向降级。
 * 全部合成数据，不依赖会话文件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { assignBlocks, projectRegion } from '../lib/linear.js'

const estimate = (text) => Math.ceil(Array.from(String(text ?? '')).length / 2)
const node = (seq, role, text, tool = '') => ({ seq, role, text, tool, time: 1795400000000 + seq * 1000 })

/** 造 n 个回合：每回合用户一句 + 助手一段，助手文本可指定长度。 */
const conversation = (n, assistantChars = 1200) => {
  const nodes = []
  let seq = 1
  for (let i = 0; i < n; i += 1) {
    nodes.push(node(seq, 'user', `第 ${i} 件事：把 ${i} 号参数调成 ${i * 3}`))
    seq += 1
    nodes.push(node(seq, 'assistant', `好，改完了。${'细节'.repeat(Math.ceil(assistantChars / 2))}`))
    seq += 1
  }
  return nodes
}

const run = (nodes, extra = {}) => {
  const blocks = assignBlocks(nodes)
  const entries = nodes.filter((n) => n.text !== '').map((n) => ({ seq: n.seq, text: n.text, kind: n.role }))
  return projectRegion({
    entries,
    blocks,
    targetTokens: extra.targetTokens ?? 1200,
    estimate,
    nearBlocks: 3,
    farWords: 6,
    farShare: 0.15,
    factCap: 60,
    keywordCap: 24,
    ...extra,
  })
}

test('event：近段不超过 nearShare 预算', () => {
  const nodes = conversation(12)
  const target = 1500
  const result = run(nodes, { strategy: 'event', targetTokens: target, nearShare: 0.6, midShare: 0.3, keywordShare: 0.1 })
  const nearCap = target * 0.6
  // 近段 = 既不是块行（[块 seq / 『用户』 开头的两行式事实行）的行
  const nearTokens = result.entries
    .filter((entry) => !/^(\[块 seq|『用户』|  ↑『助手』)/.test(entry.text))
    .reduce((sum, entry) => sum + estimate(entry.text), 0)
  assert.ok(nearTokens <= nearCap + 1, `近段 ${nearTokens} 应 <= ${nearCap}`)
})

test('event：每块都有落脚点（原文/事件/关键词/指针之一）', () => {
  const nodes = conversation(10)
  const result = run(nodes, { strategy: 'event', targetTokens: 900, nearShare: 0.5, midShare: 0.35, keywordShare: 0.15 })
  const blocks = assignBlocks(nodes)
  // 落脚的判据是「被某一行覆盖」，不是「某一行从这块开始」——
  // 合并事件的行头是 `[块 seq 1-48]`，它一次盖住好几块（2026-12-09 审查 F1）。
  const covered = (block) => result.entries.some((entry) => {
    const text = String(entry.text)
    const span = /seq (\d+)-(\d+)/.exec(text)
    if (span !== null && text.startsWith('[块')) {
      const from = Number(span[1])
      const to = Number(span[2])
      return from <= block.endSeq - 1 && to >= block.startSeq
    }
    const seq = Number(entry.seq)
    return seq >= block.startSeq && seq < block.endSeq
  })
  for (const block of blocks) {
    assert.ok(covered(block), `块 seq ${block.startSeq}-${block.endSeq - 1} 没有任何一行`)
  }
})

test('event：块数变多时近段不变胖（有上限）', () => {
  const few = run(conversation(6), { strategy: 'event', targetTokens: 1200 })
  const many = run(conversation(24), { strategy: 'event', targetTokens: 1200 })
  const nearOf = (result) => result.entries
    .filter((entry) => !/^\[块 seq/.test(entry.text))
    .reduce((sum, entry) => sum + estimate(entry.text), 0)
  assert.ok(nearOf(many) <= 1200 * 0.79 + 1, `近段 ${nearOf(many)} 超了 79%`)
  assert.ok(few.entries.length > 0 && many.entries.length > 0)
})

test('event：事件行按时间升序（旧的在前）', () => {
  const result = run(conversation(14), { strategy: 'event', targetTokens: 1000, nearShare: 0.4, midShare: 0.45, keywordShare: 0.15 })
  const midSeqs = result.entries
    .filter((entry) => /^\[块 seq/.test(entry.text) && entry.text.includes('「') && !entry.text.includes('词：'))
    .map((entry) => Number(/seq (\d+)/.exec(entry.text)?.[1] ?? 0))
  const sorted = [...midSeqs].sort((a, b) => a - b)
  assert.deepEqual(midSeqs, sorted, '事件区必须按时间升序')
})

test('event：同一份输入投影两次逐字节一致', () => {
  const nodes = conversation(9)
  const a = run(nodes, { strategy: 'event', targetTokens: 1100 })
  const b = run(nodes, { strategy: 'event', targetTokens: 1100 })
  assert.deepEqual(a.entries.map((e) => e.text), b.entries.map((e) => e.text))
})

test('切换：上一份检查点在 event 投影下折成一行指针（不混排两种格式）', () => {
  const nodes = conversation(6)
  const blocks = assignBlocks(nodes)
  const entries = [
    // 模拟上一代 legacy 检查点：一条 kind=checkpoint 的条目
    { seq: 0, text: '上一代检查点正文（seq 1-12）', kind: 'checkpoint' },
    ...nodes.filter((n) => n.text !== '').map((n) => ({ seq: n.seq, text: n.text, kind: n.role })),
  ]
  const result = projectRegion({
    entries,
    blocks,
    targetTokens: 900,
    estimate,
    nearBlocks: 2,
    farWords: 6,
    farShare: 0.15,
    factCap: 60,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.5,
    midShare: 0.35,
    keywordShare: 0.15,
  })
  const pointer = result.entries.find((entry) => entry.text.includes('更早的检查点'))
  assert.ok(pointer, '旧检查点必须折成指针行')
  assert.equal(pointer.kind, 'text')
})

test('单块超过近段预算时，宁可不留原文也不塌成指针（审查 F10 回归）', () => {
  const nodes = [
    node(1, 'user', '唯一一块'),
    node(2, 'assistant', '细节'.repeat(5000)),
  ]
  const result = projectRegion({
    entries: nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role })),
    blocks: assignBlocks(nodes),
    targetTokens: 1200,
    estimate,
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.15,
    factCap: 60,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.5,
    midShare: 0.3,
    keywordShare: 0.2,
  })
  // 事件行本身也以「原文按 seq 取回」收尾（factLine 的固定结尾），所以要按"裸指针"判：
  // 裸指针形如 `[块 seq 1-2] 原文按 seq 取回`，除头和这句之外没有别的内容。
  const barePointer = (text) => /^\[块 seq [^\]]*\] 原文按 seq 取回$/.test(text)
  const readable = result.entries.filter((entry) => !barePointer(entry.text))
  assert.ok(readable.length > 0, '不能只剩裸指针行')
  assert.ok(result.entries.some((entry) => entry.text.includes('唯一一块')), '事件行必须能读出那件事')
})

test('注入类来源整条过滤：运行时上下文/快照/技能目录不算对话', async () => {
  const { isInjectedSourceKind } = await import('../index.js')
  for (const kind of ['runtime-context', 'time-context', 'skill-catalog', 'agent-instructions', 'tool-jobs', 'daily-snapshot']) {
    assert.equal(isInjectedSourceKind(kind), true, `${kind} 应被过滤`)
  }
  // 这些必须留着：人打的字、子代理回报、调度消息、旧检查点（卡片要从里面捞）
  for (const kind of ['user', 'agent-message', 'subagent-settled', 'schedule', 'compact-checkpoint', '']) {
    assert.equal(isInjectedSourceKind(kind), false, `${kind} 不许过滤`)
  }
})
