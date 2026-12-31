// 逐级退（2026-12-11 主人定，对应 docs/CHANGES-1.5.0.md「降级链单向，每次压缩只在末尾降一级」）
// 之前没有任何测试钉住这条，代码只按距离重排，会一轮跳两档。
import assert from 'node:assert/strict'
import test from 'node:test'
import { assignBlocks, keywordLine, parseCarriedBlocks, projectRegion, tierOf } from '../lib/linear.js'

const mk = (seq, role, text) => ({ seq, role, text, time: '' })
const block = (extra = {}) => ({ startSeq: 100, endSeq: 105, title: '某件事', text: '某件事', carried: undefined, ...extra })

test('解析检查点块行：事件行原档 1、关键词行原档 2、旧逐块指针迁成一条界桩', () => {
  const parsed = parseCarriedBlocks([
    '[块 seq 100-104] · 「鲫鱼压缩比是多少」 · 动过 bash · 起手「单次 3.0–3.4 倍。」 · 原文按 seq 取回',
    '[块 seq 105-109] 「记忆体检索给节还是给页」 词：检索 节',
    '[块 seq 40-60] 原文按 seq 取回',
  ].join('\n'))
  assert.equal(parsed.length, 3, '旧逐块指针合成界桩，不逐块继承')
  assert.equal(parsed[0].boundary, true)
  assert.deepEqual(parsed.slice(1).map((b) => b.carried), [1, 2])
  assert.equal(parsed[1].title, '鲫鱼压缩比是多少')
  assert.equal(parsed[1].opening, '单次 3.0–3.4 倍。')
  assert.equal(parsed[2].opening, '')
  assert.equal(parsed[1].endSeq, 105, 'endSeq 是开区间')
})

test('继承块不许升档：原档 2 的块不会被排到近段或事实行', () => {
  // 把它放在最新位置（distance 最小），旧代码会直接给 0、无 carried 时给 1
  assert.equal(tierOf(4, 5, 0, block({ carried: 2 }), []), 2)
  assert.equal(tierOf(4, 5, 2, block({ carried: 2 }), []), 2, '近段也保持关键词档，不许提成事实行')
})

test('一轮最多降一级：原档 1 的块最远只能到关键词', () => {
  // 最远位置，rank 接近 1 → 自然给 2；再往前一轮它才会出局
  assert.equal(tierOf(0, 10, 2, block({ carried: 1 }), []), 2)
})

test('原档 1 的块如果排得靠前，仍留事实行而不是跳到关键词', () => {
  assert.equal(tierOf(8, 10, 2, block({ carried: 1 }), []), 1)
})

test('真实内容走一遍：继承事件行降成关键词行，不跳过', () => {
  const carried = parseCarriedBlocks('[块 seq 100-104] · 「鲫鱼压缩比是多少」 · 起手「单次 3.0–3.4 倍。」 · 原文按 seq 取回')
  const nodes = []
  for (let i = 0; i < 6; i += 1) {
    nodes.push({ seq: 200 + i * 2, role: 'user', text: `第 ${i} 句`, time: `2026-12-11T05:4${i}:00Z` })
    nodes.push({ seq: 201 + i * 2, role: 'assistant', text: `回 ${i}。`, time: `2026-12-11T05:4${i}:30Z` })
  }
  const blocks = [...carried, ...assignBlocks(nodes)]
  assert.equal(blocks[0].carried, 1)
  // 最远那一档给 2，但不会更远（出局由预算决定，不在 tierOf 里）
  assert.ok(tierOf(0, blocks.length, 6, blocks[0], []) <= 2)
})

// 关键词档（没有模型时的主力）：硬词优先、碎片不入索引（2026-12-11）。
import { blockKeywords } from '../lib/linear.js'

test('关键词是词不是数字：峰谷/时段这种能一看就想起事情（2026-12-11 主人定）', () => {
  const blocks = assignBlocks([
    { seq: 1, role: 'user', text: '我上次说错了峰谷时段，其实是9-12和14-18，其他时候谷', time: '2026-12-10T01:45:00Z' },
    { seq: 2, role: 'assistant', text: '记下了：峰时 9:00–12:00、14:00–18:00，其余谷时。', time: '2026-12-10T01:45:30Z' },
  ])
  const words = blockKeywords(blocks[0], 6)
  assert.ok(words.includes('峰谷'), `缺「峰谷」：${words.join(' ')}`)
  assert.ok(!words.includes('14-1'), '区间半截不许进词表')
  const line = keywordLine(blocks[0], words)
  assert.match(line, /「[^」]*峰谷[^」]*」/)
  assert.match(line, /词：峰谷/)
})

test('版本号不再抢占词位：内容词在时先给内容词', () => {
  const blocks = assignBlocks([
    { seq: 1, role: 'user', text: '1.5.0 那个包测了多少条', time: '2026-12-10T02:00:00Z' },
    { seq: 2, role: 'assistant', text: '测试 327/327 全过。', time: '2026-12-10T02:01:00Z' },
  ])
  const line = keywordLine(blocks[0], blockKeywords(blocks[0], 6))
  const wordsPart = line.slice(line.indexOf('词：'))
  assert.ok(!/1\.5\.0/.test(wordsPart), `词位不该是版本号：${line}`)
})

test('没有硬词时退回中文词，话题仍然在', () => {
  const blocks = assignBlocks([
    { seq: 1, role: 'user', text: '记忆体检索给节还是给页', time: '2026-12-10T03:00:00Z' },
    { seq: 2, role: 'assistant', text: '给命中的那一节，上限 600 字。', time: '2026-12-10T03:01:00Z' },
  ])
  const line = keywordLine(blocks[0], blockKeywords(blocks[0], 6))
  // 没硬词时退回中文词；碎片靠索引侧过滤，行上至少有个能看的词
  assert.match(line, /「记忆体检索给节还是给页」/)
  assert.match(line, /词：/)
})


test('关键词超额度：按最旧合并进界桩，不留逐块指针', () => {
  const carried = parseCarriedBlocks([
    '[块 seq 100-104] · 「峰谷时段是9-12和14-18」 · 起手「记下了：峰时 9:00–12:00。」 · 原文按 seq 取回',
    '[块 seq 105-109] · 「记忆体检索给节还是给页」 · 起手「给命中的那一节。」 · 原文按 seq 取回',
  ].join('\n'))
  const nodes = []
  for (let i = 0; i < 6; i += 1) {
    nodes.push({ seq: 200 + i * 2, role: 'user', text: `新对话第 ${i} 句，聊压缩比和阈值`, time: `2026-12-11T05:4${i}:00Z` })
    nodes.push({ seq: 201 + i * 2, role: 'assistant', text: `回应第 ${i} 句：单次 3.2 倍。`, time: `2026-12-11T05:4${i}:30Z` })
  }
  const blocks = [...carried, ...assignBlocks(nodes)]
  const entries = nodes.map((n) => ({ seq: n.seq, text: '正文'.repeat(80), kind: 'text' }))
  const out = projectRegion({
    entries, blocks, targetTokens: 600, estimate: (text) => Math.ceil(String(text ?? '').length / 1.7),
    strategy: 'event', nearShare: 0.79, midShare: 0.15, keywordShare: 0.05,
  })
  const lines = out.entries.map((entry) => String(entry.text))
  assert.ok(lines.some((line) => line.includes('【界桩】')), '关键词超额度后要合并成界桩')
  assert.ok(!lines.some((line) => /^\[块 seq \d+-\d+\] 原文按 seq 取回$/.test(line)), '不应再留逐块指针')
  assert.ok(!lines.some((line) => line.startsWith('[块 更早的 ')), '不应再生成合成关键词指针行')
})

test('事实超额度：本轮新块也要降到关键词，不能直接落界桩', () => {
  const nodes = []
  let seq = 1
  for (let i = 0; i < 6; i += 1) {
    nodes.push(mk(seq, 'user', `第 ${i} 件事`))
    nodes.push(mk(seq + 1, 'assistant', `改了第 ${i} 件。`))
    seq += 2
  }
  const result = projectRegion({
    entries: nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role })),
    blocks: assignBlocks(nodes),
    targetTokens: 120,
    estimate: (t) => Math.ceil(String(t ?? '').length / 1.7),
    strategy: 'event',
    nearShare: 0.2,
    midShare: 0.5,
    keywordShare: 0.3,
  })
  const keyword = result.entries.filter((entry) => String(entry.text).includes('词：'))
  assert.ok(keyword.length > 0, '事实区超额度时，新块也必须降级')
})

test('继承块可以降：上一轮已经是事实行的，这一轮降到关键词', () => {
  const nodes = []
  let seq = 1
  for (let i = 0; i < 4; i += 1) {
    nodes.push(mk(seq, 'user', `旧事 ${i}：阈值调成 0.35`))
    nodes.push(mk(seq + 1, 'assistant', `处理过 ${i}。`))
    seq += 2
  }
  const blocks = assignBlocks(nodes).map((block) => ({ ...block, carried: 1, tier: 1 }))
  const result = projectRegion({
    entries: nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role })),
    blocks,
    targetTokens: 200,
    estimate: (t) => Math.ceil(String(t ?? '').length / 1.7),
    strategy: 'event',
    nearShare: 0.1,
    midShare: 0.3,
    keywordShare: 0.6,
  })
  const keyword = result.entries.filter((entry) => {
    const text = String(entry.text)
    return text.startsWith('[块 seq') && !text.includes('原文按 seq 取回')
  })
  assert.ok(keyword.length > 0, '继承块允许降到关键词')
})

test('关键词行原词直接继承：标题为空也不会被兜底提回事实行', () => {
  const parsed = parseCarriedBlocks([
    '[块 seq 110-119] 词：阈值 压缩',
  ].join('\n'))
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].carried, 2)
  assert.deepEqual(parsed[0].carriedKeywords, ['阈值', '压缩'])
})

test('继承行原样冻结：事实/关键词没有降级时不重写、不二次裁剪', () => {
  const fact = '[块 seq 1-2] 「旧问题」 · 动过 bash · 起手「旧回答」'
  const keyword = '[块 seq 3-4] 「旧关键词」 词：阈值 压缩'
  const carriedFact = parseCarriedBlocks(fact)[0]
  const carriedKeyword = parseCarriedBlocks(keyword)[0]
  const out = projectRegion({
    entries: [],
    blocks: [carriedFact, carriedKeyword],
    targetTokens: 10000,
    estimate: (text) => Math.ceil(String(text ?? '').length / 1.7),
    strategy: 'event', nearShare: 0.79, midShare: 0.15, keywordShare: 0.05,
  })
  const lines = out.entries.map((entry) => String(entry.text))
  assert.ok(lines.includes(fact), '事实行逐字节保留')
  assert.ok(lines.includes(keyword), '关键词行逐字节保留')
})

test('event 策略：原档 2 的继承块永远留关键词，预算再宽也不回档', () => {
  const blocks = [{ startSeq: 1, endSeq: 3, title: '', text: '旧关键词行', carried: 2, carriedKeywords: ['阈值'] }]
  const out = projectRegion({
    entries: [], blocks, targetTokens: 10000, estimate: (text) => Math.ceil(String(text ?? '').length / 1.7),
    strategy: 'event', nearShare: 0.79, midShare: 0.15, keywordShare: 0.05,
  })
  const lines = out.entries.map((entry) => String(entry.text))
  assert.ok(lines.some((line) => line.includes('词：阈值')), lines.join('\n'))
  assert.ok(!lines.some((line) => line.startsWith('『用户』')), ' carried=2 不许回档成事实行')
})

test('event 策略：继承前缀不会因为近段预算宽松而整段消失', () => {
  const blocks = [
    { startSeq: 1, endSeq: 3, title: '旧问题', opening: '旧回答', replySeq: 2, text: '旧正文', carried: 1 },
    { startSeq: 3, endSeq: 5, title: '新问题', opening: '新回答', replySeq: 4, text: '新正文' },
  ]
  const out = projectRegion({
    entries: [{ seq: 3, kind: 'user', text: '新问题' }, { seq: 4, kind: 'assistant', text: '新回答' }],
    blocks, targetTokens: 10000, estimate: (text) => Math.ceil(String(text ?? '').length / 1.7),
    strategy: 'event', nearShare: 0.79, midShare: 0.15, keywordShare: 0.05,
  })
  const lines = out.entries.map((entry) => String(entry.text))
  assert.ok(lines.some((line) => line.includes('旧问题')), lines.join('\n'))
})

test('event 策略：carried=0 的原文块可以继续留在近段', () => {
  const blocks = [
    { startSeq: 1, endSeq: 3, time: '', title: '旧问题', opening: '旧回答', replySeq: 2, ending: '旧回答', text: '旧正文', carried: 0 },
    { startSeq: 10, endSeq: 12, time: '', title: '新问题', opening: '新回答', replySeq: 11, ending: '新回答', text: '新正文' },
  ]
  const entries = [
    { seq: 1, kind: 'user', text: '旧问题原文' },
    { seq: 2, kind: 'assistant', text: '旧回答原文' },
    { seq: 10, kind: 'user', text: '新问题原文' },
    { seq: 11, kind: 'assistant', text: '新回答原文' },
  ]
  const out = projectRegion({
    entries, blocks, targetTokens: 10000, estimate: (text) => Math.ceil(String(text ?? '').length / 1.7),
    nearShare: 0.79, midShare: 0.15, keywordShare: 0.05,
  })
  const lines = out.entries.map((entry) => String(entry.text))
  assert.ok(lines.includes('旧问题原文'), lines.join('\n'))
  assert.ok(lines.includes('旧回答原文'), lines.join('\n'))
})
