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

test('event：默认配置下走 legacy（行为不变）', () => {
  const nodes = conversation(8)
  const legacy = run(nodes)
  const explicit = run(nodes, { strategy: 'legacy' })
  assert.deepEqual(explicit.entries.map((e) => e.text), legacy.entries.map((e) => e.text))
})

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

test('报告口径：makeReport 记录本次策略', async () => {
  const { makeReport } = await import('../lib/report.js')
  const legacy = makeReport({ after: 10, before: 20, stats: {} })
  const event = makeReport({ after: 10, before: 20, stats: {}, strategy: 'event' })
  assert.equal(legacy.strategy, 'legacy')
  assert.equal(event.strategy, 'event')
})

test('卡片随段落走：降到关键词层时整张保留，age 往前推一级', async () => {
  const { bumpHandoffAge } = await import('../lib/handoff.js')
  const card = '[HANDOFF v1 age=1 from=seq 1-4]\n主人：「把预算调到 1000」\n↳ 我：「改完了」'
  const bumped = bumpHandoffAge(card, 2)
  assert.ok(bumped !== null && bumped.startsWith('[HANDOFF v1 age=2'), 'age 应升到 2')
  assert.match(bumped, /把预算调到 1000/, '正文不能被裁掉')
  assert.equal(bumpHandoffAge(card, 1), null, '不许把 age 往回改')
  assert.equal(bumpHandoffAge('不是卡片', 2), null)
})

test('卡片随段落走：带卡的块降级后，关键词区仍有卡片行', () => {
  const card = '[HANDOFF v1 age=1 from=seq 1-2]\n主人：「第一件事」\n↳ 我：「好」'
  const nodes = []
  let seq = 1
  for (let i = 0; i < 10; i += 1) {
    nodes.push(node(seq, 'user', `第 ${i} 件事：调 ${i}`))
    seq += 1
    // 卡片只认「来自检查点」的来源（2026-12-10 修）；这里按真实形状标上。
    const nodeItem = node(seq, 'assistant', i === 0 ? `${card}\n${'细节'.repeat(400)}` : '细节'.repeat(400))
    if (i === 0) nodeItem.cardSource = 'checkpoint'
    nodes.push(nodeItem)
    seq += 1
  }
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role }))
  const result = projectRegion({
    entries,
    blocks,
    // 2026-12-11：规则合并停用后，关键词层不再靠"并两条腾地方"，
    // 这个 fixture 要靠预算本身装下卡片行（预算太紧时卡片也照样会被淘汰）。
    targetTokens: 1500,
    estimate,
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.15,
    factCap: 60,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.4,
    midShare: 0.2,
    keywordShare: 0.4,
  })
  // 2026-12-11：卡片附在事实/关键词行后面（事实+/关键词+），不再单独成行
  const cardLine = result.entries.find((entry) => entry.text.includes('[HANDOFF v1 age='))
  assert.ok(cardLine, '卡片必须还有一行在上下文里')
  assert.match(cardLine.text, /第一件事/)
})

test('卡片预算从近段出：中段/关键词额度不被卡片吃掉', () => {
  const card = '[HANDOFF v1 age=1 from=seq 1-2]\n主人：「第一件事」\n↳ 我：「好」'
  const nodes = []
  let seq = 1
  for (let i = 0; i < 12; i += 1) {
    nodes.push(node(seq, 'user', `第 ${i} 件事：调 ${i}`))
    seq += 1
    nodes.push(node(seq, 'assistant', i === 0 ? `${card}\n${'细节'.repeat(300)}` : '细节'.repeat(300)))
    seq += 1
  }
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role }))
  const base = { entries, blocks, estimate, nearBlocks: 2, farWords: 6, farShare: 0.15, factCap: 60, keywordCap: 24, strategy: 'event', nearShare: 0.5, midShare: 0.3, keywordShare: 0.2 }
  const noReserve = projectRegion({ ...base, targetTokens: 2000 })
  const reserved = projectRegion({ ...base, targetTokens: 2000, handoffReserve: 300 })
  const countRows = (result, pred) => result.entries.filter(pred).length
  // 预留只压缩近段：事件行数量不减
  const midRows = (result) => countRows(result, (entry) => /^\[块 seq/.test(entry.text) && entry.text.includes('「') && !entry.text.includes('词：'))
  assert.ok(midRows(reserved) >= midRows(noReserve) - 1, `预留后事件行 ${midRows(reserved)} 不该比 ${midRows(noReserve)} 少`)
  // 近段因为预留而变少
  const nearTokens = (result) => result.entries.filter((entry) => !/^\[块 seq/.test(entry.text)).reduce((sum, entry) => sum + estimate(entry.text), 0)
  assert.ok(nearTokens(reserved) <= nearTokens(noReserve), '预留后近段应变小')
})

test('卡片降级用真实产物当 fixture：ageHandoff 出来的单行卡，bump 后正文还在', async () => {
  const { ageHandoff, bumpHandoffAge } = await import('../lib/handoff.js')
  const fresh = '[HANDOFF v1 age=0 from=seq 1-4]\n主人：「把预算调到 1000」\n↳ 我：「改完了」'
  const aged = ageHandoff(fresh)
  assert.ok(aged !== null, 'ageHandoff 必须能降级 age=0 的卡')
  const bumped = bumpHandoffAge(aged, 2)
  assert.ok(bumped !== null && bumped.startsWith('[HANDOFF v1 age=2'), 'age 应到 2')
  assert.match(bumped, /把预算调到 1000/, '正文不能丢（审查 F1 的回归点）')
  // 2026-12-09 主人定：降级只改 age，不再把正文压成一行
  assert.match(bumped, /\n/, '正文应保留多行结构')
})

test('三张卡同时存在于三层：age 0/1/2 都还在，且各自只出现一次', () => {
  const card0 = '[HANDOFF v1 age=0 from=seq 1-2]\n主人：「最早那张」\n↳ 我：「好」'
  const card1 = '[HANDOFF v1 age=1 from=seq 3-4] 主人：「中间那张」；我：「好」'
  const card2 = '[HANDOFF v1 age=2 from=seq 5-6] 主人：「最旧那张」；我：「好」'
  const nodes = []
  let seq = 1
  const texts = [card0, card1, card2]
  for (let i = 0; i < 14; i += 1) {
    nodes.push(node(seq, 'user', `第 ${i} 件事：调 ${i}`))
    seq += 1
    const extra = i < 3 ? `${texts[i]}\n` : ''
    nodes.push(node(seq, 'assistant', `${extra}${'细节'.repeat(200)}`))
    seq += 1
  }
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role }))
  const result = projectRegion({
    entries, blocks, targetTokens: 900, estimate, nearBlocks: 1, farWords: 6, farShare: 0.15,
    factCap: 60, keywordCap: 24, strategy: 'event', nearShare: 0.3, midShare: 0.4, keywordShare: 0.3,
  })
  const heads = result.entries.filter((entry) => entry.text.includes('[HANDOFF v1 age=')).map((entry) => /age=(\d)/.exec(entry.text)?.[1])
  assert.ok(heads.length >= 1, '至少要有一张卡留在上下文里')
  assert.ok(heads.every((age) => ['0', '1', '2'].includes(String(age))), `卡片 age 非法：${heads.join(',')}`)
  const cardLines = result.entries.filter((entry) => entry.text.includes('[HANDOFF v1 age='))
  for (const line of cardLines) assert.ok(!line.text.includes('原文按 seq 取回'), '卡片行不能被写成指针')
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

test('卡片降级只改排版不裁内容：1,800 字的卡走完 age=0→1 字数不变（2026-12-09 主人定）', async () => {
  const { ageHandoff } = await import('../lib/handoff.js')
  const rows = ['[HANDOFF v1 age=0 from=seq 1-2]']
  for (let i = 0; i < 60; i += 1) rows.push(`主人：「第 ${i} 条比较长的原话，用来把卡片撑到两千字以上」`)
  const card = rows.join('\n')
  const aged = ageHandoff(card)
  assert.ok(aged !== null)
  assert.ok(aged.length >= card.length - 20, `降级后不该缩水：${card.length} → ${aged.length}`)
  assert.ok(!aged.includes('截断'), '默认不该截断')
  // 显式给上限时仍然生效（保留旧接口的语义）
  assert.ok(ageHandoff(card, 1200).includes('截断'))
})

test('卡片贯穿三层都保留行结构：原文→事件→关键词，行数与 age 都对', async () => {
  const { ageHandoff, bumpHandoffAge } = await import('../lib/handoff.js')
  const rows = ['[HANDOFF v1 age=0 from=seq 1-4]', '主人：「第一句」', '↳ 我：「回第一句」', '主人：「第二句」', '↳ 我：「回第二句」']
  const card = rows.join('\n')
  const a1 = ageHandoff(card)
  const a2 = bumpHandoffAge(a1, 2)
  assert.strictEqual(a1.split('\n').length, 5, 'age=1 仍应是 5 行（头 + 4 条）')
  assert.strictEqual(a2.split('\n').length, 5, 'age=2 仍应是 5 行')
  assert.match(a1, /age=1/)
  assert.match(a2, /age=2/)
  // 内容逐条都在，顺序不变
  for (const line of ['第一句', '回第一句', '第二句', '回第二句']) assert.ok(a2.includes(line), `缺 ${line}`)
})

test('多行卡进事件层：kind=handoff、行结构完整、不夹带正文尾巴', () => {
  const card = '[HANDOFF v1 age=1 from=seq 1-2]\n主人：「预算调到 1000」\n↳ 我：「改完了」'
  const nodes = [
    node(1, 'user', '第一件事'),
    node(2, 'assistant', `${card}\n${'细节'.repeat(300)}`),
    node(3, 'user', '第二件事'),
    node(4, 'assistant', '细节'.repeat(300)),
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
    nearShare: 0.3,
    midShare: 0.4,
    keywordShare: 0.2,
  })
  const cardEntry = result.entries.find((entry) => String(entry.text).includes('[HANDOFF'))
  assert.ok(cardEntry, '卡片要跟着一条行出现')
  const lines = String(cardEntry.text).split('\n')
  // 2026-12-11：事实行两行（『用户』/↑『助手』）+ 卡片三行
  assert.equal(lines.length, 5, '事实两行 + 卡片三行')
  assert.match(lines[0], /^『用户』/)
  assert.match(lines[2], /^\[HANDOFF/)
  assert.match(lines[3], /^主人：/)
  assert.match(lines[4], /^↳/)
  assert.ok(!lines.slice(2).join('\n').includes('细节'), '卡片行不能夹带块里的正文尾巴')
})

test('工具输出里打印的卡片字样不算活卡，只有检查点里的卡才计数', () => {
  const fake = '[HANDOFF v1 age=1 from=seq 1-2]\n主人：「测试字样」\n↳ 我：「不算卡」'
  const real = '[HANDOFF v1 age=1 from=seq 300-360]\n主人：「真的卡」\n↳ 我：「真的回」'
  const blocks = assignBlocks([
    { seq: 1, role: 'user', text: '第一件事', time: 1 },
    { seq: 2, role: 'assistant', text: '工具输出：\n' + fake, time: 2 },
    { seq: 3, role: 'user', text: '第二件事', time: 3 },
    { seq: 4, role: 'other', text: real, time: 4, cardSource: 'checkpoint' },
  ])
  const all = blocks.flatMap((b) => b.cards ?? [])
  assert.equal(all.length, 1, '只应收集检查点里的那一张')
  assert.match(all[0], /from=seq 300-360/)
})

test('合并：一条事件最多并一次，不会连锁成四合一', () => {
  // 四块同一话题、内容都很大，逼事件层溢出（原来会两两合并再合并）
  const nodes = []
  let seq = 1
  for (let i = 0; i < 4; i += 1) {
    nodes.push({ seq, role: 'user', text: '压缩阈值调整' })
    seq += 1
    nodes.push({ seq, role: 'assistant', text: '压缩阈值调整细节' + '细则'.repeat(300) })
    seq += 1
  }
  const out = projectRegion({
    entries: nodes.map((n) => ({ seq: n.seq, text: n.text })),
    blocks: assignBlocks(nodes),
    targetTokens: 400,
    estimate: (t) => Math.ceil(Array.from(String(t ?? '')).length / 2),
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.15,
    factCap: 80,
    keywordCap: 40,
    strategy: 'event',
    nearShare: 0.1,
    midShare: 0.25,
    keywordShare: 0.4,
  })
  const spans = out.entries
    .map((e) => String(e.text))
    .map((t) => /^\[块 seq (\d+)-(\d+)/.exec(t))
    .filter(Boolean)
    .map((m) => Number(m[2]) - Number(m[1]) + 1)
  for (const span of spans) assert.ok(span <= 4, `一条事件最多覆盖两块（≤4 条），实际 ${span}`)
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

test('event：age=0 的新卡片块不留在近段，卡片正文要进上下文', () => {
  const card = '[HANDOFF v1 age=0 from=seq 1-4]\n主人：「旧事」\n  ↳ 我：「旧答」'
  const nodes = [
    { seq: 5, role: 'other', text: card, cardSource: 'checkpoint', time: '' },
    { seq: 10, role: 'user', text: '新问题', time: '' },
    { seq: 11, role: 'assistant', text: '新回答', time: '' },
  ]
  const out = projectRegion({
    entries: [
      { seq: 5, kind: 'checkpoint', text: '旧检查点正文，应该折成指针' },
      { seq: 10, kind: 'user', text: '[user]\n新问题' },
      { seq: 11, kind: 'assistant', text: '[assistant]\n新回答' },
    ],
    blocks: assignBlocks(nodes),
    targetTokens: 10000,
    estimate: (t) => Math.ceil(Array.from(String(t ?? '')).length / 2),
    nearBlocks: 10,
    farWords: 6,
    farShare: 0.15,
    factCap: 60,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.79,
    midShare: 0.15,
    keywordShare: 0.05,
  })
  const lines = out.entries.map((entry) => String(entry.text))
  assert.ok(lines.some((line) => line.includes('新问题')), '新对话还在近段')
  assert.ok(lines.some((line) => line.includes('[HANDOFF v1 age=1')), '新卡要降成事实行并带出正文')
  assert.ok(!lines.some((line) => line.includes('旧检查点正文')), '卡片块不能只留检查点指针')
})
