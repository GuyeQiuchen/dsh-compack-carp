/**
 * 1.5.9-OC 事实行卸载标注回归：
 *   - 超预览预算（40 / 80 字）或 factCap 时写成 `前若干字…『后 N 字已卸载』 seq N`；
 *   - 没截断时不加省略号和标记；
 *   - factCap 收字不切掉 seq 指针、不切出半个标记，行总 token 不超预算；
 *   - 新格式能被检查点继承解析原样读回，降级关键词时不混入标记文字。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { assignBlocks, factLine, parseCarriedBlocks, projectRegion } from '../lib/linear.js'
import { estimateEntryTokens } from '../lib/compiler/tokens.js'

const node = (seq, role, text) => ({ seq, role, text, time: 1795400000000 + seq * 1000 })

test('事实行卸载标注：预览留多少就写多少，后 N 字 = 压平全文码点数 − 实留码点数', () => {
  const [block] = assignBlocks([
    node(1, 'user', '甲'.repeat(60)),
    node(2, 'assistant', `${'乙'.repeat(100)}。第二句补充说明不要进来。`),
  ])
  const [ask, reply] = factLine(block).split('\n')
  assert.equal(ask, `『用户』${'甲'.repeat(40)}…『后 20 字已卸载』 seq 1`)
  // 首句是 100 个乙 + 句号 = 101 字；留 80 字，后 21 字卸载（不含第二句的 13 字）
  assert.equal(reply, `  ↑『助手』${'乙'.repeat(80)}…『后 21 字已卸载』 seq 2`)
  // 块自身的 title / opening 字段保持原格式（上下文目录、关键词行仍读它们）
  assert.equal(block.title, `${'甲'.repeat(39)}…`)
  assert.equal(block.opening, `${'乙'.repeat(79)}…`)
})

test('事实行卸载标注：未截断不加标记；emoji 按码点计、Markdown 记号与空白压平后计', () => {
  const [shortBlock] = assignBlocks([
    node(5, 'user', '短问题，不到四十字'),
    // 首句 10 字（>=8 字首句规则）且不超 80 字，后面第二句不进预览也不计卸载
    node(6, 'assistant', '短回答已经处理好了。后面第二句再长也不影响首句预览。'),
  ])
  assert.equal(
    factLine(shortBlock),
    '『用户』短问题，不到四十字 seq 5\n  ↑『助手』短回答已经处理好了。 seq 6',
  )

  const [emojiBlock] = assignBlocks([
    node(7, 'user', `**${'😀'.repeat(50)}**`),
    node(8, 'assistant', '收到。'),
  ])
  const [emojiAsk] = factLine(emojiBlock).split('\n')
  assert.equal(emojiAsk, `『用户』${'😀'.repeat(40)}…『后 10 字已卸载』 seq 7`)
  assert.doesNotMatch(emojiAsk, /\uFFFD/)
})

test('事实行卸载标注：factCap 超预算时两行、卸载标记闭合、seq 指针都在且总 token 不超', () => {
  const [block] = assignBlocks([
    node(10, 'user', '甲'.repeat(80)),
    node(11, 'assistant', `${'乙'.repeat(150)}。`),
  ])
  const meters = [
    { meter: estimateEntryTokens, caps: [140, 100, 80, 60] },
    { meter: (text) => String(text).length, caps: [180, 120, 80] },
  ]
  for (const { meter, caps } of meters) {
    for (const cap of caps) {
      const text = factLine(block, { cap, meter })
      const lines = text.split('\n')
      assert.equal(lines.length, 2, `factCap=${cap} 必须仍是两行：${text}`)
      assert.match(lines[0], /^『用户』/)
      assert.match(lines[1], /^ {2}↑『助手』/)
      assert.match(lines[0], / seq 10$/)
      assert.match(lines[1], / seq 11$/)
      for (const line of lines) {
        assert.ok(!line.includes('…『后') || /…『后 \d+ 字已卸载』 seq \d+$/.test(line), `标记被切坏：${line}`)
        assert.equal((line.match(/『/g) ?? []).length, (line.match(/』/g) ?? []).length, `书名号不配对：${line}`)
      }
      assert.ok(meter(text) <= cap, `factCap=${cap} 实占 ${meter(text)} 超预算`)
      if (cap <= 100) {
        // 小预算下确实发生了卸载，必须带字数说明
        assert.match(lines[0], /…『后 \d+ 字已卸载』 seq 10$/)
      }
    }
  }
})

test('事实行卸载标注：projectRegion 端到端输出与重复投影确定性', () => {
  const nodes = []
  for (let i = 0; i < 10; i += 1) {
    nodes.push(node(20 + i * 2, 'user', `第${i}个问题：` + '背景'.repeat(40)))
    nodes.push(node(21 + i * 2, 'assistant', `回答${i}：` + '方案'.repeat(80) + '。'))
  }
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role }))
  const run = () => projectRegion({
    entries,
    blocks,
    targetTokens: 1500,
    estimate: estimateEntryTokens,
    nearBlocks: 2,
    factCap: 80,
    keywordCap: 24,
    nearShare: 0.5,
    midShare: 0.35,
    keywordShare: 0.15,
    strategy: 'event',
  })
  const a = run()
  const b = run()
  assert.deepEqual(a.entries.map((e) => e.text), b.entries.map((e) => e.text))
  const facts = a.entries.filter((e) => String(e.text).startsWith('『用户』'))
  assert.ok(facts.length > 0, '应有事实行')
  for (const entry of facts) {
    const text = String(entry.text)
    assert.equal(estimateEntryTokens(text) <= 80, true, `事实行超 factCap：${text}`)
    const lines = text.split('\n')
    assert.equal(lines.length, 2)
    assert.match(lines[0], / seq \d+$/)
    assert.match(lines[1], / seq \d+$/)
  }
})

test('事实行卸载标注：继承行逐字节冻结、二次投影不叠标，降级关键词不带卸载字样', () => {
  const [block] = assignBlocks([
    node(1, 'user', `阈值调整方案确认，${'甲'.repeat(80)}`),
    node(2, 'assistant', `结论是把阈值调到 1200，${'乙'.repeat(120)}。第二句补充说明。`),
  ])
  const rendered = factLine(block, { cap: 90, meter: estimateEntryTokens })
  const [parsed] = parseCarriedBlocks(rendered)
  assert.equal(parsed.carried, 1)
  assert.equal(parsed.startSeq, 1)
  assert.equal(parsed.endSeq, 3)
  assert.equal(parsed.replySeq, 2)
  assert.equal(parsed.text, rendered)
  assert.doesNotMatch(parsed.title, /已卸载/)
  assert.doesNotMatch(parsed.opening, /已卸载/)

  // 宽预算继承：原样冻结，不把「已卸载」再标一遍
  const wide = projectRegion({
    entries: [],
    blocks: [parsed],
    targetTokens: 10000,
    estimate: estimateEntryTokens,
    nearBlocks: 0,
    factCap: 80,
    keywordCap: 24,
    nearShare: 0.2,
    midShare: 0.75,
    keywordShare: 0.05,
    strategy: 'event',
  })
  assert.ok(wide.entries.some((e) => e.text === rendered), `继承行应逐字节保留：${wide.entries.map((e) => e.text)}`)

  // 紧预算把继承块压到关键词档（多块场景避免单块保底落近段）：关键词行不能混入「已卸载」标记
  const extra = assignBlocks([
    node(3, 'user', '第二件事'),
    node(4, 'assistant', '第二件事回答'),
    node(5, 'user', '第三件事'),
    node(6, 'assistant', '第三件事回答'),
  ])
  const tight = projectRegion({
    entries: [],
    blocks: [parsed, ...extra],
    targetTokens: 200,
    estimate: estimateEntryTokens,
    nearBlocks: 1,
    factCap: 80,
    keywordCap: 24,
    nearShare: 0.5,
    midShare: 0.02,
    keywordShare: 0.48,
    strategy: 'event',
  })
  assert.ok(tight.stats.far >= 1, '紧预算下继承事实块应降到关键词档')
  for (const entry of tight.entries) {
    assert.doesNotMatch(String(entry.text), /字已卸载/)
  }
})
