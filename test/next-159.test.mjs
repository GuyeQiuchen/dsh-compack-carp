/**
 * 1.5.9-next 回归：
 *   1) 上下文目录：关闭当前任务保护时不能把 null 当 seq 0；maxRows=1 只留锚点行；
 *   2) 当前任务：超多 turn 节点不能因展开式 Math.min 爆栈；
 *   3) 投影：总预算淘汰关键词行后，索引行必须同步重建，不能指向已折走的块。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { assignBlocks, projectRegion } from '../lib/engine/api.js'
import { buildContextDirectory } from '../lib/context-directory.js'
import { resolveActiveFromSeq } from '../lib/active-protection.js'
import { estimateEntryTokens } from '../lib/compiler/tokens.js'

test('1.5.9-next 目录：activeFromSeq=null 不标当前任务，maxRows=1 只留一行', () => {
  const blocks = [
    { startSeq: 1, endSeq: 2, title: '旧问题' },
    { startSeq: 2, endSeq: 3, title: '第二个问题' },
    { startSeq: 3, endSeq: 4, title: '当前问题' },
  ]
  const stats = {
    tiers: [
      { start: 1, end: 1, tier: 2, reason: 'time' },
      { start: 2, end: 2, tier: 1, reason: 'time' },
      { start: 3, end: 3, tier: 0, reason: 'time' },
    ],
    nearRawBlocks: [],
  }
  const full = buildContextDirectory({ blocks, stats, activeFromSeq: null, config: { maxRows: 10 } })
  assert.doesNotMatch(full.text, /当前任务/, '关闭当前任务保护时不能写“当前任务自 seq 0”')
  assert.ok(full.rows.every((row) => row.active === false), '所有目录行都不应标成当前任务')

  const one = buildContextDirectory({ blocks, stats, activeFromSeq: null, config: { maxRows: 1 } })
  assert.equal(one.rows.length, 1, 'maxRows=1 时只能保留锚点一行')
  assert.match(one.text, /省略 2 段/)
})

test('1.5.9-next 当前任务：13 万 turn 节点选择全量回合时不爆栈，返回最小 seq', () => {
  const nodes = Array.from({ length: 130000 }, (_, index) => ({ seq: index, turn: index + 1 }))
  const active = resolveActiveFromSeq(nodes, [], { mode: 'on', turns: 200000 })
  assert.equal(active, 0)
})

test('1.5.9-next 投影：关键词行被预算淘汰后索引同步重建，无远段时不留索引', () => {
  const nodes = []
  let seq = 1
  for (let i = 0; i < 120; i += 1) {
    nodes.push({ seq: seq++, role: 'user', text: `第${i}件事：` + '讨论'.repeat(30) })
    nodes.push({ seq: seq++, role: 'assistant', text: '回复：' + '结论'.repeat(30) })
  }
  const blocks = assignBlocks(nodes)
  const entries = []
  for (const block of blocks) {
    for (let s = block.startSeq; s < block.endSeq; s += 1) entries.push({ seq: s, text: `正文 ${s} ` + '内容'.repeat(20), kind: 'text' })
  }
  const run = (targetTokens, shares = {}) => projectRegion({
    entries,
    blocks,
    targetTokens,
    estimate: estimateEntryTokens,
    nearBlocks: 3,
    farWords: 6,
    farShare: shares.farShare ?? 0.15,
    factCap: 60,
    keywordCap: 24,
    nearShare: shares.nearShare ?? 0.79,
    midShare: shares.midShare ?? 0.15,
    keywordShare: shares.keywordShare ?? 0.05,
  })

  const trimmed = run(1200)
  assert.equal(trimmed.stats.far, 0, '该预算下关键词行已全部被淘汰')
  assert.ok(!trimmed.entries.some((entry) => String(entry.text).startsWith('[关键词索引]')), '没有关键词行时不能残留索引行')

  const partial = run(4000, { nearShare: 0.3, midShare: 0.2, keywordShare: 0.2, farShare: 0.3 })
  assert.ok(partial.stats.far > 0)
  const index = partial.entries.find((entry) => String(entry.text).startsWith('[关键词索引]'))
  assert.ok(index !== undefined)
  const retained = new Set(partial.entries
    .filter((entry) => Array.isArray(entry.words))
    .map((entry) => `${Number(entry.seq)}-${Number.isFinite(Number(entry.endSeq)) ? Number(entry.endSeq) : Number(entry.seq)}`))
  const body = String(index.text).replace('[关键词索引]', '')
  for (const part of body.split(';')) {
    const range = part.split('→')[1]?.trim()
    if (!range) continue
    for (const token of range.split(',')) {
      assert.ok(retained.has(token.trim()), `索引里出现了已不存在的关键词区间 ${token}`)
    }
  }
})