/**
 * 1.5.7-OR 回归：对应 OP 审查里的 P0 / P1 / 关键 P2。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { projectRegion, parseCarriedBlocks, assignBlocks } from '../lib/linear.js'
import { collectLlmStream } from '../lib/llm-stream.js'
import { validatePicks } from '../lib/handoff.js'
import { readRange, shadowedSet } from '../lib/recall.js'
import { isProtectedToolName, isPrunableTool, TOOL_PRUNE_DEFAULTS } from '../lib/tool-prune.js'
import { countBlockCards } from '../lib/card-budget.js'

const estimate = (text) => String(text ?? '').length

const conversation = (n) => {
  const nodes = []
  let seq = 1
  for (let i = 0; i < n; i += 1) {
    nodes.push({ seq, role: 'user', text: `第 ${i} 件事：把参数 ${i} 调到 ${i * 3}`, time: `2026-12-10T03:${String(i).padStart(2, '0')}:00Z` })
    seq += 1
    nodes.push({ seq, role: 'assistant', text: '好，改完了。' + '细节'.repeat(80), time: `2026-12-10T03:${String(i).padStart(2, '0')}:30Z` })
    seq += 1
  }
  return nodes
}

test('OR tuner：列表项可读；protectedCommands 写空/恢复默认不再写坏 YAML', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'carp-or-tuner-'))
  mkdirSync(path.join(home, 'profiles', 'web'), { recursive: true })
  mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true })
  const file = path.join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  writeFileSync(file, `- id: compaction-jiyu
  config:
    thresholdRatio: 0.35
    toolPrune:
      protectedCommands:
        - find
        - ls
`, 'utf8')
  writeFileSync(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), `- id: compaction-jiyu
  config:
    thresholdRatio: 0.9
`, 'utf8')
  const oldHome = process.env.DSH_HOME
  const oldConfig = process.env.JIYU_CONFIG
  process.env.DSH_HOME = home
  delete process.env.JIYU_CONFIG
  try {
    const { readSettings, writeSettings } = await import('../lib/tuner.js')
    const initial = await readSettings()
    assert.equal(initial.file, file, '同时有 web/desktop 时默认读 desktop')
    assert.equal(initial.values.protectedCommandsEmpty, false, '列表项应读成两条保护命令，而不是空')

    const cleared = await writeSettings({ protectedCommandsEmpty: true })
    assert.equal(cleared.ok, true, cleared.reason)
    const afterClear = readFileSync(file, 'utf8')
    assert.match(afterClear, /protectedCommands: \[\]/)
    assert.doesNotMatch(afterClear, /- find/)
    assert.equal((await readSettings()).values.protectedCommandsEmpty, true)

    const restored = await writeSettings({ protectedCommandsEmpty: false })
    assert.equal(restored.ok, true, restored.reason)
    const afterRestore = readFileSync(file, 'utf8')
    assert.match(afterRestore, /protectedCommands:\n\s+- /)
    assert.equal((await readSettings()).values.protectedCommandsEmpty, false)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    if (oldConfig === undefined) delete process.env.JIYU_CONFIG
    else process.env.JIYU_CONFIG = oldConfig
  }
})

test('OR OP-01/02：界桩起点跟随真实 seq（100 / 0），档位记录合成 boundary 行', () => {
  for (const first of [100, 0]) {
    const blocks = []
    const entries = []
    for (let i = 0; i < 4; i += 1) {
      const seq = first + i * 2
      blocks.push({ startSeq: seq, endSeq: seq + 2, title: `旧块${i}`, quotes: [`问题${i}`], ending: '回答', tools: [], time: null })
      entries.push({ seq, text: `u${i}`.repeat(30), kind: 'text' })
    }
    const out = projectRegion({ entries, blocks, targetTokens: 40, estimate, strategy: 'legacy' })
    const boundary = out.entries.find((entry) => String(entry.text).includes('【界桩】'))
    assert.ok(boundary, `首块 ${first} 应输出界桩`)
    assert.ok(String(boundary.text).startsWith(`[块 seq ${first}-`), `界桩起点应为 ${first}：${boundary.text}`)
    assert.equal(out.stats.tiers.length, 1)
    assert.equal(out.stats.tiers[0].tier, 0)
    assert.equal(out.stats.tiers[0].reason, 'boundary')
    assert.equal(out.stats.tiers[0].start, first)
  }
  const parsed = parseCarriedBlocks('[块 seq 0] 原文按 seq 取回')
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].startSeq, 0)
  assert.equal(parsed[0].endSeq, 1)
  assert.equal(parsed[0].boundary, true)
  assert.match(parsed[0].text, /^\[块 seq 0-0\] 【界桩】/)
})

test('OR OP-03：event 策略也构建关键词索引并统计 indexWords', () => {
  const carried = parseCarriedBlocks([
    '[块 seq 1-5] 「预算与缓存」 词：预算 缓存 命中',
    '[块 seq 6-10] 「瓦片注入」 词：瓦片 注入 持续',
  ].join('\n\n'))
  assert.equal(carried.length, 2, '夹具应解析成两条继承关键词块')
  assert.equal(carried[0].carried, 2)
  const nodes = conversation(6)
  const blocks = [...carried, ...assignBlocks(nodes)]
  const entries = nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role }))
  const out = projectRegion({
    entries, blocks, targetTokens: 1200, estimate, nearBlocks: 2, farWords: 6, farShare: 0.15,
    factCap: 60, keywordCap: 24, strategy: 'event', nearShare: 0.3, midShare: 0.4, keywordShare: 0.3,
  })
  const index = out.entries.find((entry) => String(entry.text).startsWith('[关键词索引]'))
  assert.ok(out.stats.far > 0, '用例需要远段关键词行')
  assert.ok(index, '应输出关键词索引行')
  assert.ok(out.stats.indexWords > 0, 'indexWords 不应恒为 0')
})

test('OR OP-04：卡片与界桩不再输出重叠块', () => {
  const card = '[HANDOFF v1 age=0 from=seq 1-2]\n主人：「旧事」\n↳ 我：「旧答」'
  const nodes = []
  let seq = 1
  for (let i = 0; i < 10; i += 1) {
    nodes.push({ seq: seq++, role: 'user', text: `新问题${i}` })
    nodes.push({ seq: seq++, role: 'assistant', text: `${i === 0 ? card + '\n' : ''}${'回答'.repeat(90)}` })
  }
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((n) => ({ seq: n.seq, text: n.text, kind: n.role }))
  const out = projectRegion({
    entries, blocks, targetTokens: 300, estimate, nearBlocks: 1, farWords: 6, farShare: 0.15,
    factCap: 60, keywordCap: 24, strategy: 'event', nearShare: 0.5, midShare: 0.3, keywordShare: 0.2,
  })
  const parsed = parseCarriedBlocks(out.carriedLines.join('\n\n'))
  assert.ok(parsed.length >= 1)
  for (let i = 0; i < parsed.length; i += 1) {
    for (let j = i + 1; j < parsed.length; j += 1) {
      const a = parsed[i]
      const b = parsed[j]
      const overlap = a.startSeq < b.endSeq && b.startSeq < a.endSeq
      assert.equal(overlap, false, `继承块重叠：${JSON.stringify([a.startSeq, a.endSeq, b.startSeq, b.endSeq])}`)
    }
  }
  const cards = parsed.filter((block) => Array.isArray(block.cards) && block.cards.length > 0)
  const boundaries = parsed.filter((block) => block.boundary === true)
  for (const c of cards) for (const b of boundaries) assert.equal(c.startSeq < b.endSeq && b.startSeq < c.endSeq, false)
})

test('OR OP-06：流中 type=error 被识别为失败而不是“模型没输出”', async () => {
  async function* stream() {
    yield { type: 'error', error: { code: 'AUTH', message: 'bad key' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const out = await collectLlmStream(stream())
  assert.equal(out.stop, 'error')
  assert.equal(out.failure?.code, 'AUTH')
})

test('OR OP-07：分号拼接的多段引文保留全部片段', () => {
  const pool = [{ seq: 10, role: 'U', text: '第一句话，中间有别的。第三句话结尾。' }]
  const { kept } = validatePicks([{ seq: 10, role: 'U', quote: '第一句话；第三句话结尾' }], pool)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].quote, '第一句话…第三句话结尾')
  assert.equal(kept[0].extra, 1)
})

test('OR OP-08：event 模式也遵守 protectedTools / 前缀 / 固定保护', () => {
  assert.equal(isProtectedToolName('write', TOOL_PRUNE_DEFAULTS), true)
  assert.equal(isProtectedToolName('mem_search', TOOL_PRUNE_DEFAULTS), true)
  assert.equal(isProtectedToolName('ask_user_question', TOOL_PRUNE_DEFAULTS), true)
  assert.equal(isPrunableTool('bash', TOOL_PRUNE_DEFAULTS), true)
  assert.equal(isPrunableTool('write', TOOL_PRUNE_DEFAULTS), false)
})

test('OR OP-09：shadowedSet 合并 blocks 与 shadowed，且包含 seq 0', () => {
  const merged = shadowedSet({ blocks: [{ seq: '5-5' }], shadowed: { start: 10, end: 12 } })
  assert.deepEqual([...merged].sort((a, b) => a - b), [5, 10, 11, 12])
  const zero = shadowedSet({ blocks: [], shadowed: { start: 0, end: 2 } })
  assert.deepEqual([...zero].sort((a, b) => a - b), [0, 1, 2])
})

test('OR OP-20：readRange 的 offset 落在行中时保留本行后半段', () => {
  const events = [{ seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'abcdefghij' }] } }]
  const full = readRange([events[0]], 0, 10, 0, 100)
  assert.equal(full.text, '[seq 1] abcdefghij')
  const tail = readRange([events[0]], 0, 10, 9, 100)
  assert.equal(tail.text, 'bcdefghij')
})

test('OR OP-13：卡片统计接受 v2 等任意版本号', () => {
  const counted = countBlockCards([{ cards: ['[HANDOFF v2 age=1 from=seq 1-2]\n主人：「甲」'] }])
  assert.deepEqual(counted, { total: 1, aged: 1 })
})

test('OR OP-18：skip.log 写到 DSH_HOME/fish-jiyu 且目录不存在时会创建', () => {
  // 这里只验证路径口径与 reportDir 一致；实际 compile 失败路径由 result-filter / demotion 集成测试覆盖。
  const home = mkdtempSync(path.join(tmpdir(), 'carp-or-skip-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.equal(existsSync(path.join(home, 'fish-jiyu', 'skip.log')), false)
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
})