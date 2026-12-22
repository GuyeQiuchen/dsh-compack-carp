/**
 * 1.5.7 第 4 轮优化回归。
 *
 * 钉住这些修复：
 *   - event 投影 stats.tiers 按最终落进的层回写（两行事实行 / 摘要事实行 / 关键词 / 界桩指针）
 *   - makeReport 落盘 blockSummary / eventMerge / midOverflow；TIER_REASONS 补齐新理由
 *   - 五合一合并块的事实行：起手/回复取组里有 opening 的成员，回退收尾时 replySeq 跟着走
 *   - event-merge 配置的空串 / null / false 不再被 Number('') 夹成下限
 *   - 配置里 farShare / factCap / keywordCap 空串退回默认值（不再变 0）
 *   - blockKeywords 整表缓存、不同 max 只是切片；opening 为空时回退 ending
 *   - 空区域投影返回完整统计形状
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assignBlocks,
  factLine,
  groupBlocksForFacts,
  projectRegion,
  blockKeywords,
} from '../lib/linear.js'
import { planProjection } from '../lib/engine/core/planner.js'
import { normalizeMergeConfig } from '../lib/event-merge.js'
import { makeReport, reportText } from '../lib/report.js'
import { FishLinearEngine } from '../index.js'
import DefaultEngine, { resolveConfig } from '../lib/engine/base.js'

const estimate = (text) => String(text ?? '').length

const syntheticBlocks = (count) => {
  const blocks = []
  const entries = []
  let seq = 1
  for (let i = 0; i < count; i += 1) {
    blocks.push({
      startSeq: seq,
      endSeq: seq + 2,
      title: `问题${i}`,
      opening: `回答${i}`,
      ending: `回答${i}`,
      text: '正文',
      quotes: [`问题${i}`],
      tools: [],
      cards: [],
    })
    entries.push({ seq, text: `u${i}`.repeat(16), kind: 'text' })
    entries.push({ seq: seq + 1, text: `a${i}`.repeat(16), kind: 'text' })
    seq += 2
  }
  return { blocks, entries }
}

test('tiers：event 下两行式事实行按事实行（1）回写，不再标回原文（0）', () => {
  const { blocks, entries } = syntheticBlocks(14)
  const out = projectRegion({
    entries,
    blocks,
    targetTokens: 900,
    estimate,
    nearBlocks: 2,
    farWords: 6,
    farShare: 0.2,
    factCap: 60,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.6,
    midShare: 0.3,
    keywordShare: 0.1,
  })
  const factRows = out.entries.filter((entry) => String(entry.text).startsWith('『用户』'))
  assert.ok(factRows.length > 0, '应有事实行')
  assert.ok(out.stats.tiers.length > 0)
  assert.ok(out.stats.tiers.every((row) => row.tier === 1), JSON.stringify(out.stats.tiers))
})

test('tiers：摘要事实行标 1、关键词行标 2、界桩覆盖的块标 0', () => {
  // 近段预算只够放下第二块原文（100 字），第一、二块进事件层：
  //   块 0（carried=2）落关键词行；块 1 有摘要落 `[块 seq 3-4] · 摘要一`；块 2 落两行事实行。
  const blocks = [
    { startSeq: 1, endSeq: 3, title: '旧事', text: '[块 seq 1-2] 「旧事」 词：alpha', carried: 2, ending: '', opening: '', cards: [], tools: [], quotes: [] },
    { startSeq: 3, endSeq: 5, title: '第一件', opening: '答一', ending: '答一', summary: '摘要一', text: '正文1', cards: [], tools: [], quotes: [] },
    { startSeq: 5, endSeq: 7, title: '第二件', opening: '答二', ending: '答二', text: '正文2', cards: [], tools: [], quotes: [] },
  ]
  const entries = [
    { seq: 3, text: 'c'.repeat(10), kind: 'text' },
    { seq: 4, text: 'd'.repeat(10), kind: 'text' },
    { seq: 5, text: 'e'.repeat(50), kind: 'text' },
    { seq: 6, text: 'f'.repeat(50), kind: 'text' },
  ]
  const out = projectRegion({
    entries,
    blocks,
    targetTokens: 150,
    estimate,
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.2,
    factCap: 140,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.5,
    midShare: 0.3,
    keywordShare: 0.2,
  })
  const byStart = new Map(out.stats.tiers.map((row) => [row.start, row.tier]))
  assert.ok(out.entries.some((entry) => String(entry.text).includes('「旧事」 词：alpha')), '关键词行要渲染出来')
  assert.ok(out.entries.some((entry) => String(entry.text).startsWith('[块 seq 3-4] · 摘要一')), '摘要事实行要渲染出来')
  assert.ok(out.entries.some((entry) => String(entry.text).startsWith('『用户』第二件 seq 5')), '两行式事实行要渲染出来')
  assert.equal(byStart.get(1), 2, 'carried=2 的关键词行应该是 2')
  assert.equal(byStart.get(3), 1, '摘要事实行应该是 1，不能按行头 [块 seq 被标成关键词')
  assert.equal(byStart.get(5), 1, '两行式事实行应该是 1')

  // 关键词份额压到装不下关键词行：整行被丢，carried=2 的块没有条目覆盖，补指针后并成界桩；
  // 被界桩盖住的块标 0、理由记「界桩归并」，其余两块仍按事实行标 1。
  const tight = projectRegion({
    entries,
    blocks,
    targetTokens: 150,
    estimate,
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.2,
    factCap: 140,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.5,
    midShare: 0.3,
    keywordShare: 0.05,
  })
  assert.ok(tight.entries.some((entry) => String(entry.text).includes('【界桩】')), '应生成界桩行')
  assert.ok(!tight.entries.some((entry) => String(entry.text).includes('「旧事」')), '关键词行应被预算丢掉了')
  const tightTiers = new Map(tight.stats.tiers.map((row) => [row.start, row]))
  assert.equal(tightTiers.get(1).tier, 0, '被界桩盖住的块标 0')
  assert.equal(tightTiers.get(1).reason, 'boundary', '理由应是界桩归并')
  assert.equal(tightTiers.get(3).tier, 1)
  assert.equal(tightTiers.get(5).tier, 1)
})

test('报告：blockSummary / eventMerge / midOverflow 不再是白名单黑洞，理由名补全', () => {
  const report = makeReport({
    stats: {
      midOverflow: 33,
      tiers: [
        { start: 1, end: 4, tier: 0, reason: 'boundary' },
        { start: 5, end: 8, tier: 2, reason: 'carried-keyword' },
      ],
    },
    blockSummary: { status: 'generated', shares: { near: 0.69, mid: 0.2, keyword: 0.1 } },
    eventMerge: { status: 'ok', pairs: 1 },
  })
  assert.equal(report.summary.midOverflow, 33)
  assert.equal(report.blockSummary.status, 'generated')
  assert.deepEqual(report.blockSummary.shares, { near: 0.69, mid: 0.2, keyword: 0.1 })
  assert.equal(report.eventMerge.status, 'ok')
  assert.deepEqual(report.blocks.map((block) => block.reasonName), ['界桩归并', '继承关键词'])
  assert.match(reportText(report), /界桩归并/)
  assert.equal(makeReport({}).blockSummary, null)
  assert.equal(makeReport({}).eventMerge, null)
})

test('五合一事实行：起手/回复取组里有 opening 的成员，整组只有收尾时回退收尾', () => {
  const nodes = [
    { seq: 1, role: 'user', text: '第一问', time: 1 },
    { seq: 2, role: 'user', text: '第二问', time: 2 },
    { seq: 3, role: 'assistant', text: '回答了第二问的结论', time: 3 },
  ]
  const grouped = groupBlocksForFacts(assignBlocks(nodes), 2)
  const line = factLine(grouped[0])
  assert.match(line, /『用户』第一问 seq 1/)
  assert.match(line, /↑『助手』回答了第二问的结论 seq 3/)
  assert.ok(!line.includes('（无）'))

  const noReply = factLine({ startSeq: 10, endSeq: 12, title: '只有我问', opening: '', ending: '', replySeq: 0 })
  assert.match(noReply, /↑『助手』（无） seq 11/, '没有回话时不能写出 seq 0')

  const endingOnly = factLine({ startSeq: 20, endSeq: 23, title: '组标题', opening: '', ending: '只有收尾', replySeq: 22 })
  assert.match(endingOnly, /↑『助手』只有收尾 seq 22/, 'opening 为空串时要回退 ending')
})

test('event-merge 配置：空串 / null / false 退回默认值，不再被夹到下限', () => {
  for (const blank of ['', null, false, undefined]) {
    const cfg = normalizeMergeConfig({ maxTokens: blank, timeoutMs: blank })
    assert.equal(cfg.maxTokens, 400)
    assert.equal(cfg.timeoutMs, 15000)
  }
  const tuned = normalizeMergeConfig({ maxTokens: 800, timeoutMs: 3000 })
  assert.equal(tuned.maxTokens, 800)
  assert.equal(tuned.timeoutMs, 3000)
  assert.equal(normalizeMergeConfig({ maxTokens: 5, timeoutMs: 1 }).maxTokens, 100)
  assert.equal(normalizeMergeConfig({ maxTokens: 5, timeoutMs: 1 }).timeoutMs, 1000)
})

test('planProjection：同一（块, 档位）只询价一次，结果与逐格计算一致', () => {
  const blocks = Array.from({ length: 12 }, (_, i) => ({ i }))
  const price = (i, tier) => (tier === 2 ? 30 + (i % 3) : tier === 1 ? 12 : 5)
  const calls = new Map()
  const plan = planProjection({
    blocks,
    target: 180,
    factShare: 0.2,
    costOf: (i, tier) => {
      const key = `${i}:${tier}`
      calls.set(key, (calls.get(key) ?? 0) + 1)
      return price(i, tier)
    },
  })
  assert.ok([...calls.values()].every((times) => times === 1), JSON.stringify([...calls]))
  // 用未记忆化的老实现重算一遍：分层结果必须一致。
  const spend = []
  for (let i = 0; i < blocks.length; i += 1) spend.push({ p: price(i, 0), f: price(i, 1), r: price(i, 2) })
  const pointerCost = spend.reduce((sum, item) => sum + item.p, 0)
  const purse = Math.floor(180 * 0.95)
  const rawPurse = Math.floor((purse - pointerCost) * 0.8)
  let spent = pointerCost
  let raw = 0
  let fact = 0
  while (raw < blocks.length) {
    const extra = spend[blocks.length - 1 - raw].r - spend[blocks.length - 1 - raw].p
    if (spent - pointerCost + extra > rawPurse || spent + extra > purse) break
    spent += extra
    raw += 1
  }
  const factPurse = Math.floor((purse - spent) * (0.2 / 0.8))
  const factFloor = spent
  while (raw + fact < blocks.length) {
    const extra = spend[blocks.length - 1 - raw - fact].f - spend[blocks.length - 1 - raw - fact].p
    if (spent - factFloor + extra > factPurse || spent + extra > purse) break
    spent += extra
    fact += 1
  }
  while (raw + fact < blocks.length) {
    const extra = spend[blocks.length - 1 - raw - fact].f - spend[blocks.length - 1 - raw - fact].p
    if (spent + extra > purse) break
    spent += extra
    fact += 1
  }
  while (fact > 0 && raw < blocks.length) {
    const extra = spend[blocks.length - 1 - raw].r - spend[blocks.length - 1 - raw].f
    if (spent + extra > purse) break
    spent += extra
    raw += 1
    fact -= 1
  }
  assert.equal(plan.k, raw)
  assert.equal(plan.m, fact)
})

test('blockKeywords：整表缓存，不同 max 是同一排序的前缀；opening 为空要回退 ending', () => {
  const block = {
    title: '压缩阈值调整',
    opening: '',
    ending: '阈值改成 0.35 后回退',
    quotes: ['把压缩阈值调一下'],
    summary: '',
    carriedKeywords: [],
  }
  const six = blockKeywords(block, 6)
  const three = blockKeywords(block, 3)
  const ten = blockKeywords(block, 10)
  assert.ok(six.length > 0)
  assert.deepEqual(three, six.slice(0, 3))
  assert.deepEqual(six, ten.slice(0, 6))
  assert.ok(ten.includes('0.35') || ten.some((word) => word.includes('0.35')), `收尾里的数字应进关键词：${ten.join(',')}`)
})

test('空区域投影返回完整统计形状', () => {
  const out = projectRegion({ entries: [{ seq: 1, text: '原文' }], blocks: [] })
  assert.deepEqual(out.carriedLines, [])
  assert.deepEqual(out.stats.tiers, [])
  assert.deepEqual(out.stats.nearRawBlocks, [])
  assert.equal(out.stats.midOverflow, 0)
  assert.ok(out.stats.tierTokens && out.stats.tierTokens.raw > 0)
  assert.equal(out.stats.keep, 0)
})

test('配置空串：farShare / factCap / keywordCap 退回默认值，不是 0', async () => {
  const originalCompile = DefaultEngine.prototype.compile
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-empty-config-'))
  DefaultEngine.prototype.compile = async () => ({ stats: { tokens: 999999 }, entries: [] })
  const run = async (extra) => {
    const engine = Object.create(FishLinearEngine.prototype)
    engine.ctx = { get: () => undefined, logger: { warn() {}, info() {}, debug() {}, error() {} } }
    engine.config = resolveConfig({
      strategy: 'event',
      handoff: { mode: 'off' },
      toolPrune: { mode: 'off' },
      checkpointCap: 3000,
    })
    if (extra.blank === true) {
      // 半路拿到空串（JSON 表单清空、旧配置回填）时，projectOnce 读到的必须是默认值而不是 0。
      engine.config = { ...engine.config, farShare: '', factCap: '', keywordCap: '' }
    }
    engine.toolPruneConfig = { mode: 'off' }
    engine.effectiveMaxTokens = () => 3000
    const events = []
    let seq = 1
    for (let i = 0; i < 12; i += 1) {
      events.push({ seq, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `第 ${i} 件事：参数 ${i}` }], source: { kind: 'user' } } })
      seq += 1
      events.push({ seq, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: `好，改完了。${'细节'.repeat(200)}` }], source: { kind: 'assistant' } } })
      seq += 1
    }
    const session = {
      id: `empty-config-${extra.blank === true ? 'blank' : 'default'}`,
      events,
      deriveEventMessage(event) {
        return { role: event.data.role, content: event.data.content, source: event.data.source }
      },
    }
    const out = await engine.compile({ session, shadowedSeqs: events.map((event) => event.seq), shadowedTokenCount: 999999 })
    return out.entries.map((entry) => String(entry.text))
  }
  try {
    const blank = await run({ blank: true })
    const plain = await run({})
    assert.deepEqual(blank, plain)
  } finally {
    DefaultEngine.prototype.compile = originalCompile
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})