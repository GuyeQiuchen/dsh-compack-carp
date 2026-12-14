/**
 * event 策略的近段原文续接：检查点 source 只记 seq 范围，下一轮按范围从原事件重建。
 * 这组用例钉住三件事：范围从哪来、source 里怎么读、重建后还是 carried=0 的原文块。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { compileNodes } from '../lib/compiler/render.js'
import { assignBlocks, projectRegion } from '../lib/linear.js'
import { checkpointRawBlocks, collectCarriedRaw, collectNodes } from '../index.js'

const budget = { textTokens: 2048, userTextTokens: 4096, toolCallTokens: 128, toolResultExcerptTokens: 0 }
const estimate = (text) => Math.ceil(Array.from(String(text ?? '')).length / 2)

function messageEvent(seq, role, text, sourceKind = role) {
  return {
    seq,
    type: role === 'user' ? 'user/message' : 'assistant/message',
    data: {
      role,
      content: [{ type: 'text', text }],
      source: { kind: sourceKind },
    },
  }
}

function makeSession(events) {
  return {
    events,
    deriveEventMessage(event) {
      return {
        role: event.data.role,
        content: event.data.content,
        source: event.data.source,
      }
    },
  }
}

function fixture() {
  const events = [
    messageEvent(1, 'user', '旧问题一'),
    messageEvent(2, 'assistant', '旧回答一'),
    messageEvent(3, 'user', '旧问题二'),
    messageEvent(4, 'assistant', '旧回答二'),
    {
      seq: 9,
      type: 'user/message',
      data: {
        role: 'user',
        content: [{ type: 'text', text: '上一轮检查点：这里只该用来读卡片，不该当原文' }],
        source: {
          kind: 'compact-checkpoint',
          jiyuRawBlocks: [{ start: 1, end: 2 }, { start: 3, end: 4 }],
        },
      },
    },
  ]
  const session = makeSession(events)
  const prepared = { session, shadowedSeqs: events.map((event) => event.seq) }
  return { session, prepared }
}

test('检查点 source 写的是近段原文块范围：只收 nearRawBlocks，legacy 不写', () => {
  const projected = {
    stats: {
      nearRawBlocks: [
        { start: 13, end: 15 },
        { start: 20, end: 20 },
      ],
      tiers: [
        { tier: 1, start: 11, end: 13 },
        { tier: 0, start: 15, end: 17 },
      ],
    },
  }
  assert.deepEqual(checkpointRawBlocks('event', projected), [{ start: 13, end: 15 }, { start: 20, end: 20 }])
  assert.deepEqual(checkpointRawBlocks('legacy', projected), [])
})

test('下一轮从检查点 source 读到原文块范围', () => {
  const { prepared } = fixture()
  const checkpoint = collectNodes(prepared).find((node) => node.cardSource === 'checkpoint')
  assert.ok(checkpoint, '应该认出检查点节点')
  assert.deepEqual(checkpoint.carryRawBlocks, [{ start: 1, end: 2 }, { start: 3, end: 4 }])
})

test('按 source 范围重建原文块：block 是 carried=0，entry 是原话不是检查点正文', () => {
  const { prepared } = fixture()
  const raw = collectCarriedRaw(prepared, [{ start: 1, end: 4 }], {
    budget,
    cap: 1000,
    config: {},
    compileNodes,
    placeholder: '『已切』',
  })
  assert.equal(raw.blocks.length, 2)
  assert.ok(raw.blocks.every((block) => block.carried === 0), '重建块必须是 carried=0')
  assert.ok(raw.entries.some((entry) => String(entry.text).includes('旧问题一')))
  assert.ok(raw.entries.some((entry) => String(entry.text).includes('旧回答二')))
  assert.ok(!raw.entries.some((entry) => String(entry.text).includes('上一轮检查点')))
})

test('nearRawBlocks 不把只剩检查点指针的卡片块算成近段原文', () => {
  const blocks = [
    {
      startSeq: 5,
      endSeq: 6,
      title: '',
      opening: '',
      ending: '',
      text: '',
      time: '',
      count: 1,
      quotes: [],
      tools: [],
      notes: [],
      cards: ['[HANDOFF v1 age=1 from=seq 5-6]\n主人：「旧」'],
      checkpointCard: true,
    },
    {
      startSeq: 10,
      endSeq: 12,
      title: '新问题',
      opening: '新回答',
      ending: '新回答',
      text: '新问题\n新回答',
      time: '',
      count: 2,
      quotes: ['新问题'],
      tools: [],
      notes: [],
      cards: [],
    },
  ]
  const entries = [
    { seq: 5, kind: 'checkpoint', text: '旧检查点正文，应该折成指针' },
    { seq: 10, kind: 'user', text: '[user]\n新问题' },
    { seq: 11, kind: 'assistant', text: '[assistant]\n新回答' },
  ]
  const out = projectRegion({
    entries,
    blocks,
    targetTokens: 10000,
    estimate,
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
  assert.ok(out.entries.some((entry) => String(entry.text).includes('更早的检查点')), '旧检查点仍应折成指针')
  assert.deepEqual(out.stats.nearRawBlocks, [{ start: 10, end: 11 }], '只有真原文块能进 nearRawBlocks')
})

test('重建的近段原文在 event 投影里继续当原文，不折成指针', () => {
  const { prepared } = fixture()
  const raw = collectCarriedRaw(prepared, [{ start: 1, end: 4 }], {
    budget,
    cap: 1000,
    config: {},
    compileNodes,
    placeholder: '『已切』',
  })
  const newNodes = [
    { seq: 20, role: 'user', text: '新问题', time: '2026-12-14T13:00:00Z' },
    { seq: 21, role: 'assistant', text: '新回答', time: '2026-12-14T13:00:30Z' },
  ]
  const out = projectRegion({
    entries: [
      ...raw.entries,
      { seq: 20, kind: 'user', text: '新问题' },
      { seq: 21, kind: 'assistant', text: '新回答' },
    ],
    blocks: [...raw.blocks, ...assignBlocks(newNodes)],
    targetTokens: 10000,
    estimate,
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
  assert.ok(lines.some((line) => line.includes('旧问题一')), '上一轮近段原文应回到近段')
  assert.ok(lines.some((line) => line.includes('旧回答二')), '上一轮近段的助手原文也应回来')
  assert.ok(lines.some((line) => line.includes('新问题')), '新问题也必须留着')
  assert.deepEqual(out.stats.nearRawBlocks, [
    { start: 1, end: 2 },
    { start: 3, end: 4 },
    { start: 20, end: 21 },
  ], '只有真留在近段的原文块进 source 范围')
})
