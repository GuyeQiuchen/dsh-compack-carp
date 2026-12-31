/**
 * 1.5.8-next 回归：
 *   1) 大工具输出短预览 + seq 回取入口；
 *   3a) 检查点上下文目录；
 *   3b) 当前任务块 pinning（预算/界桩都不能折走）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { assignBlocks, projectRegion } from '../lib/engine/api.js'
import { buildContextDirectory, normalizeDirectoryConfig } from '../lib/context-directory.js'
import { resolveActiveFromSeq, normalizeActiveProtection } from '../lib/active-protection.js'
import { previewText, pruneToolResultImmediate, selectTurnPrunings, resolveToolPruneConfig } from '../lib/tool-prune.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FishLinearEngine, dropToolResultEntries } from '../index.js'
import DefaultEngine, { resolveConfig } from '../lib/engine/base.js'
import { readReport } from '../lib/report.js'

function fakeSession(events) {
  const map = new Map(events.map((event) => [event.seq, event]))
  return { id: 'fake', surface: { nodes: [...map.keys()] }, eventAt: (seq) => map.get(seq) }
}

function bigToolSession(text) {
  return fakeSession([
    {
      seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"node build.js"}' }] } },
    },
    {
      seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text }] }, meta: { 'dsh-go/companion-result': { exitCode: 0 } } },
    },
  ])
}

test('1.5.8-next 预览：legacy 大输出变成 [已卸载] + 开头/结尾 + jiyu_recall 入口', () => {
  const lines = ['BEGIN-MARKER', ...Array.from({ length: 80 }, (_, i) => `line ${i} ${'x'.repeat(80)}`), 'END-MARKER']
  const session = bigToolSession(lines.join('\n'))
  const out = selectTurnPrunings(session, 1, { mode: 'on', strategy: 'legacy' }, { fromSeq: 1, toSeq: 2 })
  assert.equal(out.selected.length, 1)
  const digest = out.selected[0].digest
  assert.match(digest, /^\[已卸载\] bash/)
  assert.match(digest, /seq 2/)
  assert.match(digest, /开头：BEGIN-MARKER/)
  assert.match(digest, /结尾：[\s\S]*END-MARKER/)
  assert.match(digest, /回查：jiyu_recall from=2 to=2/)
  assert.ok(!digest.includes('x'.repeat(200)), '预览不能保留整段大输出')
  assert.ok(out.selected[0].saved > 0)
  assert.equal(resolveToolPruneConfig({ preview: false }).preview, false)
})

test('1.5.8-next 预览：event 默认保持一行汇总/占位，显式 eventPreview 才给最大一条预览', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: 'a'.repeat(9000) }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c2', content: [{ type: 'text', text: 'b'.repeat(5000) }] } } },
  ]
  const session = fakeSession(events)
  const plain = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: 4 })
  assert.match(plain.selected[0].digest, /^『已切』/)
  assert.deepEqual(plain.selected.slice(1).map((item) => item.digest), ['『QAQ』'])
  const previewed = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on', eventPreview: true }, { fromSeq: 1, toSeq: 4 })
  const big = previewed.selected.reduce((a, b) => (a.tokens >= b.tokens ? a : b))
  assert.match(big.digest, /^\[已卸载\] bash/)
  assert.ok(previewed.selected.filter((item) => item !== big).every((item) => item.digest === '『QAQ』'))
})

test('1.5.8-next 预览：已卸载行不会被二次采集；没有原文时退回指针', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: '[已卸载] bash · seq 2\n开头：x' }] } } },
  ]
  const session = fakeSession(events)
  assert.equal(selectTurnPrunings(session, 1, { mode: 'on', strategy: 'legacy' }, { fromSeq: 1, toSeq: 2 }).selected.length, 0)
  assert.match(previewText({ seq: 7, toolName: 'read', tokens: 9999 }, {}), /^\[tool\] read/)
  const filtered = dropToolResultEntries([
    { seq: 2, kind: 'result', text: '[tool]\n[已卸载] bash · seq 2\n开头：x' },
  ], new Map(), new Set())
  assert.equal(filtered.entries.length, 0)
  assert.equal(filtered.stats.cutLines, 1)
})

test('1.5.8-next 目录：按最终档位/近段范围生成，标记当前任务，超行数会省略', () => {
  const blocks = [
    { startSeq: 1, endSeq: 21, title: '旧块' },
    { startSeq: 41, endSeq: 51, title: '现在修的问题' },
  ]
  const stats = {
    tiers: [
      { start: 1, end: 20, tier: 0, reason: 'boundary' },
      { start: 21, end: 30, tier: 1, reason: 'near' },
      { start: 31, end: 40, tier: 2, reason: 'near' },
    ],
    nearRawBlocks: [{ start: 41, end: 50 }],
  }
  const d = buildContextDirectory({ blocks, stats, activeFromSeq: 41, meter: (s) => String(s).length })
  assert.match(d.text, /^\[上下文目录\]/)
  assert.match(d.text, /seq 1-20 · 界桩/)
  assert.match(d.text, /seq 21-30 · 事实行/)
  assert.match(d.text, /seq 31-40 · 关键词/)
  assert.match(d.text, /seq 41-50 · 原文\/当前任务 · 现在修的问题/)
  assert.match(d.text, /jiyu_recall from=1 to=50/)
  assert.equal(d.rows.length, 4)

  const tight = buildContextDirectory({ blocks, stats, activeFromSeq: 41, config: { maxRows: 2 }, meter: (s) => String(s).length })
  assert.ok(tight.rows.length <= 2)
  assert.match(tight.text, /省略/)
  assert.equal(normalizeDirectoryConfig({ mode: 'off' }).mode, 'off')
  assert.equal(buildContextDirectory({ blocks, stats, config: { mode: 'off' } }).text, '')
})

test('1.5.8-next 当前任务：按 turn 选区间，fallback 到最后一个真人用户块', () => {
  const nodes = [
    { seq: 1, turn: 1 }, { seq: 2, turn: 1 },
    { seq: 10, turn: 2 }, { seq: 11, turn: 2 },
    { seq: 20, turn: 3 }, { seq: 21, turn: 3 },
  ]
  assert.equal(resolveActiveFromSeq(nodes, [], {}), 20)
  assert.equal(resolveActiveFromSeq(nodes, [], { turns: 2 }), 10)
  assert.equal(resolveActiveFromSeq(nodes, [], { mode: 'off' }), null)
  assert.equal(resolveActiveFromSeq([{ seq: 5, turn: 0 }], [{ startSeq: 2, endSeq: 3, quotes: ['旧'] }, { startSeq: 5, endSeq: 6, quotes: ['新'] }]), 5)
  assert.equal(normalizeActiveProtection(false).mode, 'off')
  assert.equal(normalizeActiveProtection({ turns: 0 }).turns, 1)
})

test('1.5.8-next 当前任务：event 近段再挤也不能把活跃块推出去或并进界桩', () => {
  const nodes = []
  for (let i = 0; i < 6; i += 1) {
    nodes.push({ seq: 1 + i * 2, role: 'user', text: `问题 ${i} ${'背景'.repeat(30)}` })
    nodes.push({ seq: 2 + i * 2, role: 'assistant', text: `回答 ${i} ${'细节'.repeat(120)}` })
  }
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((node) => ({ seq: node.seq, text: node.text, kind: node.role }))
  const activeStart = Number(blocks[blocks.length - 1].startSeq)
  const out = projectRegion({
    entries, blocks, targetTokens: 120, estimate: (text) => String(text).length,
    strategy: 'event', nearBlocks: 1, farWords: 6, factCap: 80, keywordCap: 24,
    nearShare: 0.3, midShare: 0.4, keywordShare: 0.3, activeFromSeq: activeStart,
  })
  assert.ok(out.stats.nearRawBlocks.some((range) => range.start === activeStart), '活跃块必须留在原文区')
  for (const entry of out.entries) {
    const hit = /【界桩】/.exec(String(entry.text))
    if (hit === null) continue
    const span = /^\[块 seq (\d+)-(\d+)\]/.exec(String(entry.text))
    assert.ok(span === null || Number(span[2]) < activeStart, '界桩不能覆盖当前任务块')
  }
})

test('1.5.8-next 当前任务：legacy 小预算也保留活跃块原文', () => {
  const nodes = []
  for (let i = 0; i < 5; i += 1) {
    nodes.push({ seq: 1 + i * 2, role: 'user', text: `问题 ${i}` })
    nodes.push({ seq: 2 + i * 2, role: 'assistant', text: `回答 ${i} ${'长内容'.repeat(100)}` })
  }
  const blocks = assignBlocks(nodes)
  const entries = nodes.map((node) => ({ seq: node.seq, text: node.text, kind: node.role }))
  const activeStart = Number(blocks[blocks.length - 1].startSeq)
  const out = projectRegion({
    entries, blocks, targetTokens: 80, estimate: (text) => String(text).length,
    strategy: 'legacy', nearBlocks: 1, farWords: 4, factCap: 80, keywordCap: 20, activeFromSeq: activeStart,
  })
  assert.ok(out.stats.nearRawBlocks.some((range) => range.start === activeStart), '活跃块必须留在原文区')
  assert.ok(out.entries.some((entry) => Number(entry.seq) === activeStart), '当前用户消息不能被折成事实/关键词')
})

test('1.5.8-next 集成：compile 首条插入上下文目录，活跃块在压缩后仍有原文', async () => {
  const originalCompile = DefaultEngine.prototype.compile
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-158next-'))
  DefaultEngine.prototype.compile = async () => ({ stats: { tokens: 20000 }, entries: [] })
  try {
    const checked = FishLinearEngine.Config['~standard'].validate({
      contextDirectory: { maxRows: 4 },
      activeProtection: { turns: 2 },
    })
    assert.equal(checked.issues, undefined, '新配置键必须能通过 schema')

    const engine = Object.create(FishLinearEngine.prototype)
    engine.ctx = { get: () => undefined, logger: { warn() {}, info() {}, debug() {}, error() {} } }
    engine.config = resolveConfig({
      checkpointCap: 2000,
      thresholdRatio: 0.1,
      contextDirectory: { mode: 'on', maxRows: 5 },
      activeProtection: { mode: 'on', turns: 1 },
      toolPrune: { mode: 'off' },
    })
    engine.toolPruneConfig = { mode: 'off' }
    engine.effectiveMaxTokens = () => 2000

    const events = []
    let seq = 1
    for (let turn = 1; turn <= 8; turn += 1) {
      events.push({ seq: seq++, type: 'user/message', data: { turn, role: 'user', content: [{ type: 'text', text: `问题 ${turn}` }], source: { kind: 'user' } } })
      events.push({ seq: seq++, type: 'assistant/message', data: { turn, role: 'assistant', content: [{ type: 'text', text: `回答 ${turn} ` + '细节'.repeat(800) }], source: { kind: 'assistant' } } })
    }
    events.push({ seq: seq++, type: 'user/message', data: { turn: 9, role: 'user', content: [{ type: 'text', text: 'CURRENT-TASK-MARK 当前任务' }], source: { kind: 'user' } } })
    events.push({ seq: seq++, type: 'assistant/message', data: { turn: 9, role: 'assistant', content: [{ type: 'text', text: 'CURRENT-ANSWER-MARK 正在处理当前问题 ' + '内容'.repeat(200) }], source: { kind: 'assistant' } } })
    const session = {
      id: 'next-158-integration',
      events,
      deriveEventMessage(event) {
        return { role: event.data.role, content: event.data.content, source: event.data.source }
      },
    }
    const out = await engine.compile({ session, shadowedSeqs: events.map((event) => event.seq), shadowedTokenCount: 20000 })
    assert.equal(out.entries[0]?.kind, 'directory', '目录应是检查点第一条')
    assert.match(String(out.entries[0].text), /^\[上下文目录\]/)
    const texts = out.entries.map((entry) => String(entry.text))
    assert.ok(texts.some((text) => text.includes('CURRENT-TASK-MARK')), '当前用户消息不能被压掉')
    assert.ok(texts.some((text) => text.includes('CURRENT-ANSWER-MARK')), '当前助手回答不能被压掉')
    assert.match(String(out.entries[0].text), /当前任务/)
    const report = readReport(0)
    assert.ok(Number(report?.contextDirectory?.tokens) > 0, '报告应记录目录 token')
    assert.ok(Number.isFinite(report?.activeProtection?.activeFromSeq), '报告应记录当前任务起点')
  } finally {
    DefaultEngine.prototype.compile = originalCompile
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})

function immediateBigText() {
  return Array.from({ length: 5 }, (_, index) => String.fromCharCode(65 + index).repeat(180)).join('\n')
}

test('1.5.8-next 即时小切：post-execute 单条结果按 200 token / 25% 门槛输出 [已卸载] 预览', () => {
  const text = immediateBigText()
  const out = pruneToolResultImmediate({
    toolName: 'bash',
    arguments: { command: 'node build.js' },
    content: [{ type: 'text', text }],
    exitCode: 0,
    config: { mode: 'on', strategy: 'legacy' },
  })
  assert.equal(out.changed, true)
  assert.ok(out.tokens >= 200)
  assert.ok(out.savedRatio >= 0.25)
  assert.match(out.replacementText, /^\[已卸载\] bash · exit 0 · 原 \d+ tokens · 5 行/)
  assert.match(out.replacementText, /开头：/)
  assert.match(out.replacementText, /结尾：/)
  assert.doesNotMatch(out.replacementText, /seq |jiyu_recall/)
  assert.equal(out.content.length, 1)
  assert.equal(out.content[0].text, out.replacementText)

  const archived = pruneToolResultImmediate({
    toolName: 'bash',
    arguments: { command: 'node build.js' },
    content: [{ type: 'text', text }],
    exitCode: 0,
    archiveId: 't-test123',
    config: { mode: 'on', strategy: 'legacy' },
  })
  assert.match(archived.replacementText, /回查：jiyu_recall id=t-test123/)
})

test('1.5.8-next 即时小切：低于 200 token 不处理，节省不足 25% 也跳过', () => {
  const tiny = pruneToolResultImmediate({
    toolName: 'bash',
    arguments: { command: 'node build.js' },
    content: [{ type: 'text', text: Array.from({ length: 4 }, (_, index) => String.fromCharCode(65 + index).repeat(100)).join('\n') }],
    exitCode: 0,
    config: { mode: 'on', strategy: 'legacy' },
  })
  assert.equal(tiny.changed, false)
  assert.equal(tiny.reason, 'below-min-tokens')
  assert.ok(tiny.tokens >= 100 && tiny.tokens < 200)

  const thinSaveText = Array.from({ length: 4 }, (_, index) => String.fromCharCode(65 + index).repeat(100)).join('\n')
  const thinSave = pruneToolResultImmediate({
    toolName: 'bash',
    arguments: { command: 'node build.js' },
    content: [{ type: 'text', text: thinSaveText }],
    exitCode: 0,
    config: { mode: 'on', strategy: 'legacy', immediateMinTokens: 100 },
  })
  assert.ok(thinSave.tokens >= 100)
  assert.equal(thinSave.changed, false)
  assert.equal(thinSave.reason, 'insufficient-savings')
  assert.ok(thinSave.savedRatio < 0.25)
})

test('1.5.9-next 即时小切：预览预算自动收紧到满足 25% 门槛，不因预览过长整条跳过', () => {
  const hits = Array.from({ length: 10 }, (_, index) => `Line ${index + 1}: ${'code-'.repeat(25)}`)
  const text = ['Found 10 matches', '', 'C:\\demo\\big.js', ...hits].join('\n')
  const out = pruneToolResultImmediate({
    toolName: 'grep',
    content: [{ type: 'text', text }],
    exitCode: 0,
    config: { mode: 'on', strategy: 'legacy', previewMaxTokens: 900 },
  })
  assert.equal(out.changed, true, out.reason)
  assert.ok(out.tokens >= 200)
  assert.ok(out.savedRatio >= 0.25)
  assert.ok(out.outputTokens <= Math.floor(out.tokens * 0.75), '预览必须落在满足 25% 节省门槛的预算内')
  assert.match(out.replacementText, /^\[已卸载\] grep/)
  assert.match(out.replacementText, /未列出：其余 \d+ 处命中/)
})

test('1.5.8-next 即时小切：event 模式逐条处理，legacy 仍跳过失败/非零退出', () => {
  const text = immediateBigText()
  const eventText = pruneToolResultImmediate({
    toolName: 'custom_tool',
    content: [{ type: 'text', text }],
    exitCode: 0,
    config: { mode: 'on', strategy: 'event' },
  })
  assert.equal(eventText.changed, true, 'event 普通文本保留原有工具白名单豁免')

  const eventFailed = pruneToolResultImmediate({
    toolName: 'bash',
    arguments: { command: 'node build.js' },
    content: [{ type: 'text', text }],
    isError: true,
    exitCode: 1,
    config: { mode: 'on', strategy: 'event' },
  })
  assert.equal(eventFailed.changed, true)
  assert.match(eventFailed.replacementText, /^\[已卸载\] bash · failed/)

  const legacyFailed = pruneToolResultImmediate({
    toolName: 'bash',
    arguments: { command: 'node build.js' },
    content: [{ type: 'text', text }],
    isError: true,
    config: { mode: 'on', strategy: 'legacy' },
  })
  assert.equal(legacyFailed.changed, false)
  assert.equal(legacyFailed.reason, 'failed')

  const legacyNonZero = pruneToolResultImmediate({
    toolName: 'bash',
    arguments: { command: 'node build.js' },
    content: [{ type: 'text', text }],
    exitCode: 2,
    config: { mode: 'on', strategy: 'legacy' },
  })
  assert.equal(legacyNonZero.changed, false)
  assert.equal(legacyNonZero.reason, 'nonzero-exit')
})

test('1.5.8-next 即时小切：附带图片的结果依然走工具白名单，替换文本但保留图片块', () => {
  const image = { type: 'image', attachment: 'sha256:abc' }
  const content = [{ type: 'text', text: immediateBigText() }, image]
  const whitelistedEvent = pruneToolResultImmediate({
    toolName: 'read',
    content,
    exitCode: 0,
    config: { mode: 'on', strategy: 'event' },
  })
  assert.equal(whitelistedEvent.changed, true)
  assert.equal(whitelistedEvent.content.length, 2)
  assert.equal(whitelistedEvent.content[0].type, 'text')
  assert.match(whitelistedEvent.content[0].text, /^\[已卸载\] read/)
  assert.deepEqual(whitelistedEvent.content[1], image, '图片块不能被摘要丢掉')

  const nonWhitelistedEvent = pruneToolResultImmediate({
    toolName: 'custom_tool',
    content,
    exitCode: 0,
    config: { mode: 'on', strategy: 'event' },
  })
  assert.equal(nonWhitelistedEvent.changed, false)
  assert.equal(nonWhitelistedEvent.reason, 'rich-not-whitelisted')

  const nonWhitelistedLegacy = pruneToolResultImmediate({
    toolName: 'custom_tool',
    content,
    exitCode: 0,
    config: { mode: 'on', strategy: 'legacy' },
  })
  assert.equal(nonWhitelistedLegacy.changed, false)

  const noSeqPreview = previewText({ toolName: 'bash', tokens: 200, text: immediateBigText() }, { mode: 'on' })
  assert.doesNotMatch(noSeqPreview, /seq |jiyu_recall/)
})
