/**
 * 线性投影的单元测试：分块、分档、事实行、指针、索引。
 * 全部用合成数据，不依赖会话文件。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { short, stripReminders, assignBlocks, extractKeywords, blockKeywords, tierOf, keepSpans, hardMarks, factLine, hasFactContent, keywordLine, pointerize, projectRegion, buildIndexLine, parseIndex, matchIndex, DEFAULT_FACT_CAP } from '../lib/linear.js'
import { estimateEntryTokens } from '../lib/compiler/tokens.js'

/** 造一个节点。 */
const node = (seq, role, text, tool = '') => ({ seq, role, text, tool, time: 1795400000000 + seq })

test('分块：两条用户发言 → 两个块，区间连续', () => {
  const blocks = assignBlocks([
    node(1, 'user', '第一件事'),
    node(2, 'assistant', '好'),
    node(3, 'user', '第二件事'),
    node(4, 'assistant', '收到'),
  ])
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].startSeq, 1)
  assert.equal(blocks[1].startSeq, 3)
  assert.equal(blocks[0].endSeq, blocks[1].startSeq)
})

test('分块：标题取用户原话，不含助手话', () => {
  const [block] = assignBlocks([node(1, 'user', '修一下风扇曲线'), node(2, 'assistant', '好的我去看代码')])
  assert.match(block.title, /风扇/)
  assert.ok(block.quotes.every((quote) => !quote.includes('我去看代码')))
})

test('分块：工具调用记进块里', () => {
  const [block] = assignBlocks([
    node(1, 'user', '跑测试'),
    { seq: 2, role: 'assistant', text: '', tool: 'bash', time: 1795400000002 },
  ])
  assert.ok(block.tools.includes('bash'))
})

test('关键词：有上限、不重复', () => {
  const words = extractKeywords('风扇 风扇 曲线 温度 转速 阈值 测试 日志', 4)
  assert.ok(words.length <= 4)
  assert.equal(new Set(words).size, words.length)
})

test('块关键词：上限生效', () => {
  const [block] = assignBlocks([node(1, 'user', '风扇 曲线 温度 转速 阈值 日志 测试 结果 重跑')])
  assert.ok(blockKeywords(block, 3).length <= 3)
})

test('short：超长截断并加省略号', () => {
  assert.equal(short('一二三四五', 3), '一二…')
  assert.equal(short('短', 3), '短')
})

test('stripReminders：剥掉 system-reminder 包装', () => {
  const text = '前<system-reminder>这段是注入</system-reminder>后'
  assert.match(stripReminders(text), /^前\s*后$/)
})

test('keepSpans：抓路径、带单位数值、原因', () => {
  const spans = keepSpans({
    ending: '改完 C:\\app\\fan.cs 的阈值到 3558 rpm，因为 EC 有停转期',
    quotes: [],
  })
  assert.ok(spans.some((span) => span.includes('fan.cs')))
  assert.ok(spans.some((span) => span.includes('3558 rpm')))
})

test('hardMarks：四种硬信息标记', () => {
  const marks = hardMarks({ text: 'C:\\app\\fan.cs 用 curl 跑，阈值 3558 rpm，报错 ERR_TEST' })
  assert.ok(marks.includes('路'))
  assert.ok(marks.includes('令'))
  assert.ok(marks.includes('数'))
  assert.ok(marks.includes('错'))
})

test('hardMarks：普通闲聊不标', () => {
  assert.deepEqual(hardMarks({ text: '好的，那就先这样吧' }), [])
})



test('factLine：withEnding=false 时不写收尾', () => {
  const [block] = assignBlocks([node(1, 'user', '问'), node(2, 'assistant', '答')])
  assert.ok(!factLine(block, { withEnding: false }).includes('收尾'))
})

test('hasFactContent：空块为假，有标题为真', () => {
  assert.equal(hasFactContent({}), false)
  assert.equal(hasFactContent({ title: '有标题' }), true)
})

test('keywordLine：只有词与指针', () => {
  const line = keywordLine({ startSeq: 3, endSeq: 9, time: 0 }, ['风扇', '曲线'])
  assert.match(line, /\[块 seq 3-8/)
  assert.match(line, /词：风扇 曲线/)
})

test('pointerize：旧检查点折成指针，正文不再出现', () => {
  const [entry] = pointerize([{ seq: 100, kind: 'checkpoint', text: '一大段旧正文' }])
  assert.ok(!entry.text.includes('一大段旧正文'))
  assert.match(entry.text, /seq 100/)
})

test('索引行：词 → seq 区间，可被解析', () => {
  const map = new Map([
    ['风扇', [[1, 9]]],
    ['压缩', [[20, 30], [40, 49]]],
  ])
  const line = buildIndexLine(map)
  assert.match(line.text, /风扇→1-9/)
  assert.match(line.text, /压缩→20-30/)
  const parsed = parseIndex(line.text)
  assert.equal(parsed.length, 2)
})

test('索引匹配：命中词给块，未命中给空', () => {
  const line = buildIndexLine(new Map([['风扇', [[1, 9]]]]))
  const hit = matchIndex(line.text, '风扇')
  assert.equal(hit.length, 1)
  assert.equal(hit[0].word, '风扇')
  assert.deepEqual(matchIndex(line.text, '完全无关的词组'), [])
})

test('索引：超过上限的词会被丢掉', () => {
  const map = new Map()
  for (let i = 0; i < 40; i += 1) map.set(`词${i}`, [[i, i]])
  const line = buildIndexLine(map, 5)
  assert.ok(parseIndex(line.text).length <= 5)
})

test('投影：没有块时原样返回', () => {
  const entries = [{ seq: 1, text: '原文' }]
  const result = projectRegion({ entries, blocks: [] })
  assert.equal(result.entries.length, 1)
  assert.equal(result.stats.blocks, 0)
})

test('投影：预算充足时最近的块保原文', () => {
  const nodes = [node(1, 'user', '甲'), node(2, 'assistant', '乙'), node(3, 'user', '丙'), node(4, 'assistant', '丁')]
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((item) => ({ seq: item.seq, text: item.text, kind: 'text' }))
  const result = projectRegion({ entries, blocks, targetTokens: 10000, estimate: (text) => text.length })
  const near = result.entries.filter((entry) => entry.seq === 3)
  assert.ok(near.length >= 1)
  assert.equal(result.stats.near > 0, true)
})

test('投影：同一输入两次逐字节一致', () => {
  const nodes = [node(1, 'user', '甲'), node(2, 'assistant', '乙'), node(3, 'user', '丙')]
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((item) => ({ seq: item.seq, text: item.text, kind: 'text' }))
  const once = projectRegion({ entries, blocks, targetTokens: 12, estimate: (text) => text.length })
  const twice = projectRegion({ entries, blocks, targetTokens: 12, estimate: (text) => text.length })
  assert.deepEqual(once.entries.map((entry) => entry.text), twice.entries.map((entry) => entry.text))
})

test('投影：预算再紧，每个块也有落脚点', () => {
  const nodes = [node(1, 'user', '甲'), node(2, 'assistant', '乙'), node(3, 'user', '丙'), node(4, 'assistant', '丁')]
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((item) => ({ seq: item.seq, text: item.text, kind: 'text' }))
  const result = projectRegion({ entries, blocks, targetTokens: 1, estimate: (text) => text.length })
  const covered = new Set()
  for (const entry of result.entries) {
    const text = String(entry.text ?? '')
    const span = /^\[块 seq (\d+)(?:-(\d+))?\]/.exec(text)
    for (const block of blocks) {
      if (span !== null
        ? Number(span[1]) <= block.startSeq && Number(span[2] ?? span[1]) >= block.endSeq - 1
        : entry.seq >= block.startSeq && entry.seq < block.endSeq) covered.add(block.startSeq)
    }
  }
  assert.equal(covered.size, blocks.length)
})

test('分档：最近的块是近段', () => {
  const [block] = assignBlocks([node(1, 'user', '甲')])
  assert.equal(tierOf(0, 1, 3, block, []), 0)
})

test('时间戳：每个回合一行 [MM-DD HH:mm]，正文不含时间戳', () => {
  const nodes = [
    node(1, 'user', '甲'),
    node(2, 'assistant', '乙'),
    node(3, 'assistant', '丙'),
    node(4, 'user', '丁'),
  ]
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((item) => ({ seq: item.seq, text: item.text, kind: 'text' }))
  const result = projectRegion({ entries, blocks, targetTokens: 10000, estimate: (text) => text.length })
  // 时间戳是独立一行（正文逐字不变，重投影才稳）
  const stamps = result.entries.filter((entry) => /^\[\d{2}-\d{2} \d{2}:\d{2}\]$/.test(String(entry.text)))
  assert.equal(stamps.length, 2)
  const first = result.entries.find((entry) => entry.seq === 1 && String(entry.text) === '甲')
  const second = result.entries.find((entry) => entry.seq === 2)
  assert.equal(String(first.text), '甲')
  assert.equal(String(second.text), '乙')
  // 时间戳行紧贴在块首条之前
  const idx = result.entries.findIndex((entry) => /^\[\d{2}-\d{2} \d{2}:\d{2}\]$/.test(String(entry.text)))
  assert.equal(Number(result.entries[idx + 1].seq), 1)
})



test('事实行句式：『用户』四十字 + seq / ↑『助手』八十字 + seq', () => {
  const [block] = assignBlocks([node(7, 'user', '改阈值'), node(8, 'assistant', '改好了，阈值降到 1000。还有别的吗？')])
  const line = factLine(block, { withEnding: true })
  assert.match(line, /^『用户』改阈值 seq 7$/m)
  assert.match(line, /^  ↑『助手』改好了，阈值降到 1000。 seq 8$/m)
})

test('事实行：默认用户标题 40 字、助手起手 80 字，不提前裁短', () => {
  const [block] = assignBlocks([
    node(1, 'user', '甲'.repeat(60)),
    node(2, 'assistant', '乙'.repeat(100) + '。'),
  ])
  assert.equal([...block.title].length, 40)
  assert.equal(block.title, `${'甲'.repeat(39)}…`)
  assert.equal([...block.opening].length, 80)
  assert.equal(block.opening, `${'乙'.repeat(79)}…`)
  const [userLine, replyLine] = factLine(block, { withEnding: true }).split('\n')
  // 1.5.9-OC：省略号后标明「后 N 字已卸载」再跟 seq 指针；预览内容仍按 40 / 80 字取。
  assert.equal(userLine, `『用户』${'甲'.repeat(40)}…『后 20 字已卸载』 seq 1`)
  assert.equal(replyLine, `  ↑『助手』${'乙'.repeat(80)}…『后 21 字已卸载』 seq 2`)
})

test('事实行：默认 factCap 不会截掉 40+80 字两行及 seq', () => {
  const nodes = []
  for (let i = 0; i < 8; i += 1) {
    nodes.push(node(i * 2 + 1, 'user', '甲'.repeat(50)))
    nodes.push(node(i * 2 + 2, 'assistant', '乙'.repeat(100) + '。'))
  }
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role }))
  const out = projectRegion({
    entries,
    blocks,
    targetTokens: 6000,
    estimate: estimateEntryTokens,
    nearBlocks: 3,
    farWords: 6,
    farShare: 0.15,
    factCap: DEFAULT_FACT_CAP,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.1,
    midShare: 0.8,
    keywordShare: 0.1,
  })
  const facts = out.entries.filter((entry) => /^『用户』/.test(String(entry.text)))
  assert.ok(facts.length > 0, '应该至少有一条事实行')
  for (const entry of facts) {
    const lines = String(entry.text).split('\n')
    assert.equal(lines.length, 2, `两行事实不应被整行截断：${entry.text}`)
    assert.match(lines[0], / seq \d+$/)
    assert.match(lines[1], / seq \d+$/)
  }
})

test('助手那行走首句（断在句号），后半段补充不进来', () => {
  const [block] = assignBlocks([
    node(11, 'user', '峰谷几点'),
    node(12, 'assistant', '峰时是 9:00–12:00、14:00–18:00，其余谷时。另外打包那次算例外。'),
  ])
  const line = factLine(block)
  assert.match(line, /↑『助手』峰时是 9:00–12:00、14:00–18:00，其余谷时。/)
  assert.doesNotMatch(line, /另外打包那次/)
})
