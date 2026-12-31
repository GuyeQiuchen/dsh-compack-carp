/**
 * 1.5.7 第 4 轮优化回归。
 *
 * 钉住这些修复：
 *   - event 投影 stats.tiers 按最终落进的层回写（两行事实行 / 关键词 / 界桩指针）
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
  factLine,
  projectRegion,
  blockKeywords,
} from '../lib/linear.js'
import { planProjection } from '../lib/engine/core/planner.js'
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
    nearShare: 0.6,
    midShare: 0.3,
    keywordShare: 0.1,
  })
  const factRows = out.entries.filter((entry) => String(entry.text).startsWith('『用户』'))
  assert.ok(factRows.length > 0, '应有事实行')
  assert.ok(out.stats.tiers.length > 0)
  assert.ok(out.stats.tiers.every((row) => row.tier === 1), JSON.stringify(out.stats.tiers))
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
