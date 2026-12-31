import test from 'node:test'
import assert from 'node:assert/strict'
import { FishLinearEngine, eventAt } from '../index.js'
import { resolveConfig } from '../lib/engine/base.js'
import { assignBlocks, buildIndexLine, compactFailure, resultDigest, short } from '../lib/linear.js'
import { buildIndexFromEntries, queryBlockIndex } from '../lib/block-index.js'

test('配置透传：toolPrune / 投影参数不会在加载时丢失', () => {
  const cfg = resolveConfig({
    toolPrune: { mode: 'shadow' },
    farShare: 0.2,
    factCap: 60,
    keywordCap: 24,
  })
  assert.equal(cfg.toolPrune.mode, 'shadow')
  assert.equal(cfg.farShare, 0.2)
  assert.equal(cfg.factCap, 60)
  assert.equal(cfg.keywordCap, 24)

  const checked = FishLinearEngine.Config['~standard'].validate({
    toolPrune: { mode: 'shadow' },
  })
  assert.equal(checked.issues, undefined)
})

test('旧会话事件索引：命中复用，追加事件后自动失效重建', () => {
  const session = { events: [{ seq: 1, type: 'user/message' }] }
  assert.equal(eventAt(session, 1).type, 'user/message')
  assert.equal(eventAt(session, 2), undefined)
  session.events.push({ seq: 2, type: 'assistant/message' })
  assert.equal(eventAt(session, 2).type, 'assistant/message')
})

test('assignBlocks：文本拼接结果逐字节不变，且不泄漏内部片段数组', () => {
  const blocks = assignBlocks([
    { seq: 1, role: 'user', text: '第一句', time: 1 },
    { seq: 2, role: 'assistant', text: '答句', time: 2 },
    { seq: 3, role: 'user', text: '第二问', time: 3 },
  ])
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].text, '\n第一句\n答句')
  assert.equal(blocks[1].text, '\n第二问')
  assert.equal(Object.hasOwn(blocks[0], 'textParts'), false)
})

test('assignBlocks：只负责携带检查点正文的空载体不产生空块', () => {
  const blocks = assignBlocks([
    { seq: 10, role: 'other', text: '', carryText: '[块 seq 1-2] 旧事实', carryOnly: true },
    { seq: 11, role: 'user', text: '新问题', time: 1 },
    { seq: 12, role: 'assistant', text: '新回答', time: 2 },
  ])
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].startSeq, 11)
  assert.equal(blocks[0].title, '新问题')
})

test('索引行：空区间不会导致读取 words[0][1][0][0] 崩溃', () => {
  assert.equal(buildIndexLine(new Map([['空', []]])), null)
  assert.equal(buildIndexLine(new Map([['词', [[1, 2]]]])).seq, 1)
})

test('BM25 查询缓存：索引块追加后会重新统计语料', () => {
  const index = { blocks: [{ from: 1, to: 1, text: 'alpha beta' }] }
  assert.equal(queryBlockIndex(index, 'alpha').length, 1)
  index.blocks.push({ from: 2, to: 2, text: 'alpha gamma' })
  assert.equal(queryBlockIndex(index, 'alpha').length, 2)
})

test('事件行索引：有序块走二分，乱序块仍保留兼容结果', () => {
  const blocks = [
    { startSeq: 1, endSeq: 3, text: 'alpha' },
    { startSeq: 3, endSeq: 5, text: 'beta' },
    { startSeq: 5, endSeq: 7, text: 'gamma' },
  ]
  const entries = [{ text: '[块 seq 3-4] 中间两块' }]
  const ordered = buildIndexFromEntries(entries, blocks)
  const unordered = buildIndexFromEntries(entries, [blocks[2], blocks[0], blocks[1]])
  assert.deepEqual(ordered.blocks.map((row) => [row.from, row.to]), [[3, 4]])
  assert.deepEqual(unordered.blocks.map((row) => [row.from, row.to]), [[3, 4]])
  assert.match(ordered.blocks[0].text, /beta/)
  assert.match(unordered.blocks[0].text, /beta/)
})

test('short：码点边界不被 emoji 的 UTF-16 长度误判为超长', () => {
  assert.equal(short('a🙂', 2), 'a🙂')
  assert.equal(short('a🙂b', 2), 'a…')
})

test('工具结果摘要：大文本只取错误行或末行，CRLF 行为不变', () => {
  const text = `${'progress\r\n'.repeat(10000)}Error: boom\r\nlast line`
  assert.equal(resultDigest(text), 'Error: boom')
  assert.equal(compactFailure('TypeError: Cannot read properties of undefined\r\nindex.js:594\r\nstack'), '失败 · TypeError · 读取空值 · index.js:594')
})
