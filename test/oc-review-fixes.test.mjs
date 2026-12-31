/**
 * 1.5.9-OC 全包审查回归测试：只钉本次修复的 P1 问题，不改小切策略和事实行样式。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FishLinearEngine } from '../index.js'
import { resolveConfig } from '../lib/engine/base.js'
import { projectRegion } from '../lib/engine/core/projector.js'
import { factLine } from '../lib/engine/core/render.js'
import { RECALL_GUIDE, frameCheckpoint } from '../lib/compiler/render.js'
import { buildIndexFromEntries, queryBlockIndex } from '../lib/block-index.js'
import { readRange, registerRecallTools } from '../lib/recall.js'
import { readReport } from '../lib/report.js'
import { compactSurfaceRegion } from '../lib/engine/region.js'

const factText = (s, r, label, answer = `助手回答${s}`) => `『用户』${label} seq ${s}\n  ↑『助手』${answer} seq ${r}`

function makeEngine(cap = 393216, extra = {}) {
  const engine = Object.create(FishLinearEngine.prototype)
  engine.ctx = { get: () => undefined, logger: { warn() {}, info() {}, debug() {}, error() {} } }
  engine.config = resolveConfig({
    checkpointCap: cap,
    thresholdRatio: 0.1,
    toolPrune: { mode: 'off' },
    ...extra,
  })
  engine.toolPruneConfig = { mode: 'off' }
  engine.effectiveMaxTokens = () => cap
  return engine
}

function mockSession(id, events) {
  return {
    id,
    events,
    surface: { nodes: events.filter((e) => e.surfaceOp !== undefined).map((e) => e.seq) },
    eventAt: (seq) => events.find((e) => e.seq === seq) ?? null,
    snapshotEvents: () => events.slice(),
    deriveEventMessage: (e) => e.data?.message ?? e.data,
  }
}

test('OC审查 P1：多块继承且无近段重建块时不再倒序，不假造界桩、报告与目录不漏块', async () => {
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-oc-carried-order-'))
  try {
    const lines = [
      factText(10, 11, '第一块主题'),
      factText(13, 14, '第二块主题'),
      factText(18, 19, '第三块主题'),
      factText(22, 23, '第四块主题'),
    ]
    const events = [{
      seq: 30,
      type: 'user/message',
      surfaceOp: { op: 'append' },
      data: {
        role: 'user',
        source: { kind: 'compact-checkpoint', jiyuCarriedLines: lines, jiyuRawBlocks: [] },
        content: [{ type: 'text', text: lines.join('\n\n') }],
      },
    }]
    for (const [s, e] of [[10, 12], [13, 17], [18, 21], [22, 24]]) {
      for (let seq = s; seq <= e; seq += 1) {
        events.push(seq === s
          ? { seq, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `原问题 ${seq}` }] } }
          : { seq, type: 'tool/result', data: { message: { role: 'tool', toolCallId: `t${seq}`, source: { kind: 'tool', callId: `t${seq}` }, content: [{ type: 'text', text: `工具结果 ${seq}` }] } } })
      }
    }
    for (const [s, text] of [[40, '新问题甲'], [42, '新问题乙']]) {
      events.push({ seq: s, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
      events.push({ seq: s + 1, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: `针对${text}的回答 ` + '细节'.repeat(1500) }] } })
    }
    events.sort((a, b) => a.seq - b.seq)
    const session = mockSession('oc-carried-order', events)
    const out = await makeEngine(30000).compile({
      session,
      shadowedSeqs: [30, 40, 41, 42, 43],
      shadowedTokenCount: 200000,
    })

    assert.notEqual(out.linear?.skipped, 'not-smaller', `测试场景必须真正走线性投影，不能提前退回基类：${JSON.stringify(out.linear)}`)
    const texts = out.entries.map((e) => String(e.text))
    for (const label of ['第一块主题', '第二块主题', '第三块主题', '第四块主题']) {
      assert.ok(texts.some((t) => t.includes(label)), `继承事实行应保留：${label}`)
    }
    // 预算充足时不该再为已有事实行的块产出界桩
    assert.equal(texts.filter((t) => t.includes('【界桩】')).length, 0, `不应有假界桩：${texts.filter((t) => t.includes('【界桩】')).join(' | ')}`)

    const report = readReport(0, 'oc-carried-order')
    const spans = (report?.blocks ?? []).map((b) => b.seq)
    for (const expected of ['10-12', '13-17', '18-21', '22-24']) {
      assert.ok(spans.includes(expected), `报告 blocks 应包含完整区间 ${expected}，实际：${JSON.stringify(spans)}`)
    }
    const directory = String(out.entries.find((e) => e.kind === 'directory')?.text ?? '')
    for (const expected of ['seq 10-12', 'seq 13-17', 'seq 18-21', 'seq 22-24']) {
      assert.ok(directory.includes(expected), `上下文目录应包含完整区间 ${expected}`)
    }

    // 收紧预算让部分继承块降到关键词/界桩：同一段区间不能被事实行/关键词行和界桩重复覆盖，报告也不能丢块
    const tightOut = await makeEngine(16000).compile({
      session: mockSession('oc-carried-order-tight', events),
      shadowedSeqs: [30, 40, 41, 42, 43],
      shadowedTokenCount: 200000,
    })
    assert.notEqual(tightOut.linear?.skipped, 'not-smaller')
    const tightReport = readReport(0, 'oc-carried-order-tight')
    const ranges = (tightReport?.blocks ?? [])
      .map((b) => String(b.seq).split('-').map(Number))
      .sort((a, b) => a[0] - b[0])
    assert.ok(ranges.length >= 4, `收紧预算时报告也不能丢块，实际：${JSON.stringify(ranges)}`)
    for (let i = 1; i < ranges.length; i += 1) {
      assert.ok(ranges[i][0] > ranges[i - 1][1], `报告区间不得重叠或乱序：${JSON.stringify(ranges)}`)
    }
  } finally {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})

test('OC审查 P1：projectRegion 对前缀倒序的 blocks 输入自身也能容错排序', () => {
  const carried = [
    { startSeq: 10, endSeq: 13, replySeq: 11, carried: 1, title: '甲', opening: '答甲', text: factText(10, 11, '甲') },
    { startSeq: 14, endSeq: 17, replySeq: 15, carried: 1, title: '乙', opening: '答乙', text: factText(14, 15, '乙') },
    { startSeq: 18, endSeq: 22, replySeq: 19, carried: 1, title: '丙', opening: '答丙', text: factText(18, 19, '丙') },
  ]
  const res = projectRegion({ blocks: [...carried].reverse(), entries: [], targetTokens: 100000, nearBlocks: 1 })
  assert.equal(res.stats.tiers.length, 3, '三块继承块都应有档位记录')
  assert.deepEqual(res.stats.tiers.map((t) => [t.start, t.end]), [[10, 12], [14, 16], [18, 21]])
})

test('OC审查 P1：jiyu_find 对两行事实行给出整块区间，能取回命中词所在的块后半段', () => {
  const tailSecret = 'VAULT-TAIL-SECRET-7788'
  const block = {
    startSeq: 10,
    endSeq: 20,
    replySeq: 11,
    title: '部署配置',
    opening: '先看脚本',
    ending: tailSecret,
    text: `部署配置\n先看脚本\n工具调用和中间过程\n最终结果密码是 ${tailSecret}`,
  }
  const line = factLine(block, { titleChars: 40, answerChars: 80 })
  assert.match(line, /seq 10\n  ↑『助手』先看脚本 seq 11/, '事实行本身格式保持原样')
  const index = buildIndexFromEntries([{ seq: 10, text: line }], [block])
  assert.equal(index.blocks.length, 1)
  assert.deepEqual([index.blocks[0].from, index.blocks[0].to], [10, 19], '索引区间应是整块 10-19，不是截到 replySeq 的 10-11')

  const hits = queryBlockIndex(index, tailSecret, { limit: 1 })
  assert.equal(hits.length, 1, '块后半段的词应能被 BM25 命中')
  assert.deepEqual([hits[0].from, hits[0].to], [10, 19])

  const events = []
  for (let seq = 10; seq <= 19; seq += 1) {
    events.push({
      seq,
      type: seq === 10 ? 'user/message' : 'assistant/message',
      data: seq === 10
        ? { role: 'user', content: [{ type: 'text', text: '部署配置' }] }
        : { message: { role: 'assistant', content: [{ type: 'text', text: seq === 15 ? `密码在 ${tailSecret}` : `过程 ${seq}` }] } },
    })
  }
  const recalled = readRange(events, hits[0].from, hits[0].to)
  assert.ok(recalled.text.includes(tailSecret), '按 jiyu_find 返回的区间取回必须包含命中词本身')
})

test('OC审查 P1：检查点取回指南使用真实注册的工具名与参数，且旧写法确实会失败', async () => {
  assert.ok(!RECALL_GUIDE.includes('`recall`'), '指南不能再写不存在的 `recall` 工具')
  assert.ok(!RECALL_GUIDE.includes('`search`'), '指南不能再写不存在的 `search` 工具')
  assert.ok(!RECALL_GUIDE.includes('type "seq"'), '指南不能再写不存在的 type 参数')
  for (const expected of ['jiyu_recall', 'from', 'to', 'jiyu_find', 'jiyu_search']) {
    assert.ok(RECALL_GUIDE.includes(expected), `指南缺少真实工具/参数：${expected}`)
  }
  const framed = frameCheckpoint(['正文行'], 'header', 'intro', [])
  const bodyText = framed.map((c) => c.text ?? '').join('\n')
  assert.ok(bodyText.includes('jiyu_recall'))

  // 真实工具参数验收：指南里写的 { from, to } 能读回原文；旧指南的 { type, id } 读不回
  const defs = []
  const events = [{ seq: 10, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '阈值改成 3558' }] } }]
  registerRecallTools({
    tools: { register: (def) => defs.push(def) },
    effect: (fn) => fn(),
  })
  const recallTool = defs.find((d) => d.name === 'jiyu_recall')
  const exec = { session: { snapshotEvents: () => events } }
  const okRes = await recallTool.execute({ from: 10, to: 10 }, exec)
  assert.match(okRes.text, /3558/)
  const oldStyle = await recallTool.execute({ type: 'seq', id: '3-7' }, exec)
  assert.ok(!oldStyle.text.includes('3558'), '旧指南的 type/id 参数本来就取不到原文，不能继续写进指南')
})

test('OC审查 P1：空块区段 compile 退回完整基类结构，compactSurfaceRegion 事务正常提交不抛 TypeError', async () => {
  const longOld = '旧检查点正文，没有任何事实块行，'.repeat(2500)
  const cp = {
    seq: 10,
    type: 'user/message',
    surfaceOp: { op: 'append' },
    data: { role: 'user', source: { kind: 'compact-checkpoint', jiyuCarriedLines: [], jiyuRawBlocks: [] }, content: [{ type: 'text', text: longOld }] },
  }
  const inj = {
    seq: 11,
    type: 'user/message',
    surfaceOp: { op: 'append' },
    data: { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: '2026-12-31 12:00' }] },
  }
  const tail = {
    seq: 12,
    type: 'user/message',
    surfaceOp: { op: 'append' },
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '保留的新问题' }] },
  }
  const events = [cp, inj, tail]
  let nextSeq = 13
  const surfaceNodes = [10, 11, 12]
  const sess = {
    id: 'oc-empty-region-tx',
    surface: { nodes: surfaceNodes },
    eventAt: (seq) => events.find((e) => e.seq === seq) ?? null,
    snapshotEvents: () => events.slice(),
    append(type, data, opts) {
      const seq = nextSeq++
      const ev = { seq, type, data }
      if (opts?.surfaceOp) ev.surfaceOp = opts.surfaceOp
      events.push(ev)
      if (opts?.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = opts.surfaceOp
        const i0 = surfaceNodes.indexOf(startSeq)
        const i1 = surfaceNodes.indexOf(endSeq)
        if (i0 !== -1 && i1 !== -1) surfaceNodes.splice(i0, i1 - i0 + 1, seq)
      }
      return ev
    },
    deriveEventMessage: (e) => e.data?.message ?? e.data,
  }
  const estimate = (msg) => Math.ceil(JSON.stringify(msg).length / 2)
  const meter = {
    measure: (s) => {
      const nodes = s.surface.nodes.map((seq) => ({ seq, tokens: estimate(s.deriveEventMessage(s.eventAt(seq))) }))
      return { nodes, totalTokens: nodes.reduce((a, n) => a + n.tokens, 0) }
    },
    estimateMessage: estimate,
    estimateMessages: (ms) => ms.reduce((sum, m) => sum + estimate(m), 0),
  }
  const engine = makeEngine()
  engine.ctx.tokenMeter = meter
  const compile = (prepared, agent, signal) => engine.compile(prepared, agent, signal)

  // 基类 compile 由 DefaultEngine.prototype 提供；此处固定为一个小而合法的基类结果，专注验证 empty-region 回退与事务提交。
  const baseProto = Object.getPrototypeOf(FishLinearEngine.prototype)
  const originalBaseCompile = baseProto.compile
  baseProto.compile = async () => ({
    entries: [{ seq: 10, kind: 'fact', text: '基类回退摘要' }],
    stats: { tokens: 80, blocks: 1, keep: 0, near: 0, mid: 1, far: 0, indexWords: 1 },
    capped: false,
    provider: 'base',
    model: 'base',
  })
  try {
    const direct = await engine.compile({
      session: sess,
      shadowedSeqs: [10, 11],
      shadowedTokenCount: 30000,
    })
    assert.ok(Array.isArray(direct.entries), 'empty-region 退回结果必须有 entries 数组')
    assert.ok(direct.stats && Number.isFinite(Number(direct.stats.tokens)), 'empty-region 退回结果必须有 stats.tokens')
    assert.equal(direct.linear?.skipped, 'empty-region')

    const res = await compactSurfaceRegion(
      { meter, compile, checkpointCap: 393216 },
      sess,
      10,
      11,
      null,
      { owner: null, stability: 'whole-surface' },
      undefined,
    )
  assert.ok(res.summarySeq > 0, '事务应成功提交并返回 summarySeq')
  assert.equal(surfaceNodes.length, 2, '压缩后 surface 应为新检查点加尾部原文两个节点')
  assert.ok(surfaceNodes[0] > 12, '头部应已替换为新检查点节点')
  assert.equal(surfaceNodes[1], 12, '尾部原文 seq 12 应保留在 surface 上')
  assert.equal(events.find((e) => e.type === 'compaction/end' && e.data?.error), undefined, 'compaction/end 不应记录错误')

  // 防御层：即便其他 compile 实现返回缺 entries 的结果，也应中止事务保住原 surface，而不是替换为空检查点
  let caught = null
  try {
    await compactSurfaceRegion(
      { meter, compile: async () => ({ linear: { skipped: 'broken' } }), checkpointCap: 393216 },
      sess,
      surfaceNodes[0],
      12,
      null,
      { owner: null, stability: 'whole-surface' },
      undefined,
    )
  } catch (err) {
    caught = err
  }
    const chainText = `${String(caught?.message ?? '')} ${String(caught?.cause?.message ?? '')}`
    assert.ok(caught !== null && chainText.includes('compile returned invalid entries'), `应报清晰错误，实际：${chainText}`)
    assert.ok(surfaceNodes.length === 2 && surfaceNodes[1] === 12, '异常 compile 失败时不得把原 surface 抹掉')
  } finally {
    baseProto.compile = originalBaseCompile
  }
})

test('OC审查 P1：jiyu_recall 区间读取对单条超长事件严格按 maxChars 分页，逐页拼接零丢失', async () => {
  const big = `${'🙂'.repeat(3000)}中段密钥KEY${'Z'.repeat(25000)}`
  const events = [
    { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '开头短句' }] } },
    { seq: 2, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: big }] } } },
    { seq: 3, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '结尾短句' }] } },
  ]
  const maxChars = 2000
  const pages = []
  let offset = 0
  for (let guard = 0; guard < 100; guard += 1) {
    const page = readRange(events, 1, 3, offset, maxChars)
    assert.ok(page.chars <= maxChars, `单页 ${page.chars} 字不能超过 maxChars=${maxChars}`)
    pages.push(page.text)
    if (page.nextOffset === null) break
    assert.ok(page.nextOffset > offset, 'nextOffset 必须单调前进，不能死循环')
    offset = page.nextOffset
  }
  const joined = pages.join('')
  assert.ok(joined.includes('开头短句'))
  assert.ok(joined.includes('中段密钥KEY'))
  assert.ok(joined.includes('结尾短句'))
  assert.equal(joined.includes('🙂\uD800'), false)
  // 拼接结果必须与不带分页的完整流逐字节一致
  const whole = readRange(events, 1, 3, 0, 1000000)
  assert.equal(joined, whole.text, '分页拼接必须与一次读回的完整文本完全一致')

  // 经过 jiyu_recall 工具入口调用大区间也不应一次吐出超限正文
  const defs = []
  registerRecallTools({ tools: { register: (d) => defs.push(d) }, effect: (fn) => fn() })
  const recallTool = defs.find((d) => d.name === 'jiyu_recall')
  const res = await recallTool.execute({ from: 1, to: 3, maxChars: 2000 }, { session: { snapshotEvents: () => events } })
  const body = res.text.split('\n').slice(2).join('\n')
  assert.ok(body.length <= 2050, `工具一页正文不应远超 maxChars，实际 ${body.length}`)
  assert.match(res.text, /还有更多：offset=/)
})
