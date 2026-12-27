/**
 * 检查点正文解析：近段原文里引用的块行/卡片样例不能变成可继承块或真卡片。
 * 2026-12-14 修：原文区从第一个角色头开始，解析到那里就停；卡片只认行首。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { keywordLine, parseCarriedBlocks } from '../lib/linear.js'
import { extractCard } from '../lib/handoff.js'
import { collectNodes } from '../index.js'

test('parseCarriedBlocks 只认原文之前的生成行，不扫角色头之后的原文', () => {
  const text = [
    '[块 seq 1-2] · 「标题」 · 起手「甲」 · 收尾「乙」 · 原文按 seq 取回',
    '',
    '[user]',
    '我的原文',
    '[块 seq 2-2] · 假事实',
    '『用户』假标题 seq 2',
    '↑『助手』假内容 seq 3',
  ].join('\n')
  const parsed = parseCarriedBlocks(text)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].startSeq, 1)
  assert.equal(parsed[0].title, '标题')
})

test('两行事实继承时保留助手行和完整 seq 范围', () => {
  const text = [
    '『用户』复核 diff 后提交或装到 profile，… seq 76806',
    '  ↑『助手』就是先看一眼我改了哪几行，确认没问题。 seq 76808',
    '',
    '『用户』也就是说，我现在重启这版就生效了对吧 seq 76815',
    '  ↑『助手』不对，重启不会生效。 seq 76826',
  ].join('\n')
  const parsed = parseCarriedBlocks(text)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].startSeq, 76806)
  assert.equal(parsed[0].endSeq, 76809)
  assert.equal(parsed[0].replySeq, 76808)
  assert.equal(parsed[0].title, '复核 diff 后提交或装到 profile，…')
  assert.equal(parsed[0].opening, '就是先看一眼我改了哪几行，确认没问题。')
  assert.match(parsed[0].text, /^『用户』[^\n]+\n  ↑『助手』[^\n]+$/)
  assert.equal(parsed[1].opening, '不对，重启不会生效。')
})

test('parseCarriedBlocks 跳过 source 已标明为近段原文的块范围', () => {
  const text = [
    '[块 seq 1] · 旧事实',
    '[块 seq 5] · 新事实',
  ].join('\n')
  const parsed = parseCarriedBlocks(text, { rawRanges: [{ start: 1, end: 2 }] })
  assert.deepEqual(parsed.map((block) => block.startSeq), [5])
})

test('extractCard 不认句子里的卡片样例', () => {
  const text = '句子里引用 [HANDOFF v1 age=0 from=seq 1-2]\n主人：「甲」\n  ↳ 我：「乙」'
  assert.equal(extractCard(text), '')
})

test('extractCard 认行首的真卡片', () => {
  const text = '[块 seq 1-2] 上文\n\n[HANDOFF v1 age=0 from=seq 1-2]\n主人：「甲」\n  ↳ 我：「乙」\n尾巴'
  const card = extractCard(text)
  assert.match(card, /^\[HANDOFF v1 age=0 from=seq 1-2\]\n主人：「甲」\n  ↳ 我：「乙」$/)
})

test('检查点 source 的生成行被读走，下一轮不用再扫正文', () => {
  const event = {
    seq: 9,
    type: 'user/message',
    data: {
      role: 'user',
      content: [{ type: 'text', text: '[user]\n原文里的样例 [块 seq 99] · 假事实' }],
      source: {
        kind: 'compact-checkpoint',
        jiyuCarriedLines: ['[块 seq 1] · 旧事实'],
      },
    },
  }
  const session = {
    events: [event],
    deriveEventMessage(ev) {
      return { role: ev.data.role, content: ev.data.content, source: ev.data.source }
    },
  }
  const node = collectNodes({ session, shadowedSeqs: [9] }).find((n) => n.cardSource === 'checkpoint')
  assert.ok(node)
  assert.deepEqual(node.carryLines, ['[块 seq 1] · 旧事实'])
  assert.equal(parseCarriedBlocks(node.carryLines.join('\n\n')).length, 1)
})

test('重复引号与截断的关键词行渲染后只留一层引号', () => {
  const cases = [
    ['[块 seq 7-8] 「「「到底怎么说」 词：a', '到底怎么说', '[块 seq 7-8] 「到底怎么说」'],
    ['[块 seq 9-10] 「「「那只能…', '那只能…', '[块 seq 9-10] 「那只能…」'],
  ]
  for (const [line, title, rendered] of cases) {
    const [block] = parseCarriedBlocks(line)
    assert.equal(block.title, title)
    assert.equal(keywordLine(block, []), rendered)
  }
})
