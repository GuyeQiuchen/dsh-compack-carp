import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readToolOutput } from '../lib/tool-archive.js'
import { KNOWN_SESSION_EVENT_TYPES, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { resolveConfig } from '../lib/engine/base.js'
import { FishLinearEngine } from '../index.js'
import {
  TOOL_PRUNE_DEFAULTS,
  applyPrunings,
  classifyBashCommand,
  collectStaleScreenResults,
  collectTurnToolResults,
  digestText,
  isPrunableTool,
  resolveToolPruneConfig,
  selectTurnPrunings,
  toolPruneGainOk,
} from '../lib/tool-prune.js'

const header = { version: 4, id: 's', createdAt: Date.now(), cwd: '/tmp', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }

// 2026-12-13：DSH 0.3 把 Session 从 @deepseek-ai/dsh-session 挪到了 dsh-session-store，
// 原来的 Session.create(id, events, header) 也不在了。这里按新包给的公开构造路径来：
// checkSessionLog 校验一份空日志，ArraySessionData 接管它，再由 Session.fromData 建出会话。
class FakeSession {
  constructor(header) {
    this.header = header
    const log = checkSessionLog(header.id, header, [], 0)
    this.session = Session.fromData(new ArraySessionData(log, undefined), { mode: 'create' })
  }

  get surface() {
    return this.session.surface
  }

  get id() {
    return this.session.id
  }

  get seq() {
    return this.session.seq
  }

  deriveMessages() {
    return this.session.deriveMessages()
  }

  append(type, data, opts = {}) {
    return this.session.append(type, data, opts)
  }

  snapshotEvents() {
    return this.session.snapshotEvents()
  }

  eventAt(seq) {
    return this.session.eventAt(seq)
  }
}

function makeSession(events) {
  const session = new FakeSession(header)
  for (const event of events) {
    const { type, data, opts } = event
    session.append(type, data, opts)
  }
  return session
}

function toolResult(seq, text, options = {}) {
  const { toolCallId = 'c1', isError = false, turn = 1 } = options
  const exitCode = Object.hasOwn(options, 'exitCode') ? options.exitCode : 0
  return {
    type: 'tool/result',
    data: {
      turn,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: toolCallId },
        toolCallId,
        content: [{ type: 'text', text }],
        isError,
        id: `r${seq}`,
      },
      ...(exitCode === undefined ? {} : { meta: { 'dsh-go/companion-result': { exitCode } } }),
    },
    opts: { surfaceOp: 'append' },
  }
}

function assistantCall(toolCallId = 'c1', name = 'bash', command = "python3 -c 'print(1)'") {
  return {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'tool-call', id: toolCallId, name, arguments: JSON.stringify({ command }) }],
      },
    },
    opts: { surfaceOp: 'append' },
  }
}

function userMessage() {
  return {
    type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: '跑一下' }], source: { kind: 'user' } },
    opts: { surfaceOp: 'append' },
  }
}

test('只切成功、明确 exit 0、允许工具且超过阈值的工具结果', () => {
  const events = [
    { type: 'user/message', data: userMessage().data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall().data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(3, 'x'.repeat(12000)).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c2', 'write').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(5, 'y'.repeat(12000), { toolCallId: 'c2' }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c3').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(7, 'z'.repeat(12000), { toolCallId: 'c3', exitCode: 1 }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c4').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(9, 'small', { toolCallId: 'c4' }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c5').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(11, 'q'.repeat(12000), { toolCallId: 'c5', isError: true }).data, opts: { surfaceOp: 'append' } },
  ]
  const session = makeSession(events)
  const out = collectTurnToolResults(session, 1)
  assert.deepEqual(out.map((item) => item.seq), [2])
  assert.equal(out[0].toolName, 'bash')
  assert.equal(out[0].exitCode, 0)
  assert.ok(out[0].saved > 0)
})

test('exitCode 为 null 或 unknown/cancelled 时不切', () => {
  const events = [
    { type: 'assistant/message', data: assistantCall('c1').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'x'.repeat(12000), { exitCode: null }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c2').data, opts: { surfaceOp: 'append' } },
    {
      type: 'tool/result',
      data: {
        ...toolResult(4, 'x'.repeat(12000), { toolCallId: 'c2', exitCode: 0 }).data,
        meta: { 'dsh-go/companion-result': { result: 'cancelled', exitCode: 0 } },
      },
      opts: { surfaceOp: 'append' },
    },
  ]
  const session = makeSession(events)
  assert.deepEqual(collectTurnToolResults(session, 1), [])
})

test('工具白名单支持前缀，保护名单和未知前缀不切', () => {
  assert.equal(isPrunableTool('bash'), true)
  assert.equal(isPrunableTool('pwsh'), true)
  assert.equal(isPrunableTool('mcp__phone__screen'), true)
  assert.equal(isPrunableTool('mcp__phone__tap'), false)
  assert.equal(isPrunableTool('write'), false)
  assert.equal(isPrunableTool('mem_status'), false)
  assert.equal(isPrunableTool('custom_tool'), false)
})

test('pwsh 的大输出也会进小切候选', () => {
  const events = [
    { type: 'user/message', data: userMessage().data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c1', 'pwsh', 'Get-ChildItem -Recurse').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(3, 'x'.repeat(12000), { toolCallId: 'c1' }).data, opts: { surfaceOp: 'append' } },
  ]
  const out = collectTurnToolResults(makeSession(events), 1)
  assert.equal(out.length, 1)
  assert.equal(out[0].toolName, 'pwsh')
  assert.equal(out[0].exitCode, 0)
})

test('未知 exitCode 的 bash 不切；非 bash 允许由 isError 判断', () => {
  const events = [
    { type: 'assistant/message', data: assistantCall('c1').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'x'.repeat(12000), { exitCode: undefined }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c2', 'web_fetch').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(4, 'y'.repeat(12000), { toolCallId: 'c2', exitCode: undefined }).data, opts: { surfaceOp: 'append' } },
  ]
  const session = makeSession(events)
  const out = collectTurnToolResults(session, 1)
  assert.deepEqual(out.map((item) => item.seq), [3])
  assert.equal(out[0].toolName, 'web_fetch')
})

test('读文件类（sed/cat/grep）：大结果 3,000 起切，小结果不切', () => {
  // 2026-12-06（主人定）：读文件类不再整体保护。理由：我读代码基本走 sed/grep，
  // 结果即便留在上下文里，下一轮也会重新读盘上的文件，留着不构成记忆、只占窗口。
  const big = [
    { type: 'assistant/message', data: assistantCall('c1', 'bash', 'cat big.log').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'x'.repeat(12000), { toolCallId: 'c1' }).data, opts: { surfaceOp: 'append' } },
  ]
  assert.deepEqual(collectTurnToolResults(makeSession(big), 1).map((item) => item.seq), [1])

  const grepBig = [
    { type: 'assistant/message', data: assistantCall('c2', 'bash', 'grep -R foo .').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(4, 'y'.repeat(12000), { toolCallId: 'c2' }).data, opts: { surfaceOp: 'append' } },
  ]
  const cut = collectTurnToolResults(makeSession(grepBig), 1)
  assert.deepEqual(cut.map((item) => item.seq), [1])
  assert.equal(cut[0].commandClass, 'file')

  // 3,000 以下不切（普通 bash 门槛 1,500 会切，这一档刻意更高）
  const small = [
    { type: 'assistant/message', data: assistantCall('c3', 'bash', "sed -n '1,60p' a.js").data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(6, 'z'.repeat(2400), { toolCallId: 'c3' }).data, opts: { surfaceOp: 'append' } },
  ]
  assert.deepEqual(collectTurnToolResults(makeSession(small), 1), [])
})

test('指针只留工具、大小、seq 和取回入口，不写命令与内容', () => {
  const text = digestText({ seq: 42, toolName: 'bash', exitCode: 0, tokens: 18200, command: 'grep -RniE "bm25" lib', summary: '80 行' })
  assert.match(text, /^\[tool\] bash/)
  assert.match(text, /seq 42/)
  assert.match(text, /exit 0/)
  assert.match(text, /18200 tokens/)
  assert.doesNotMatch(text, /grep/)
  assert.doesNotMatch(text, /80 行/)
  assert.ok(text.length < 120, `指针过长: ${text.length}`)
})

test('每轮结果数和 token 预算都会封顶', () => {
  const events = []
  for (let i = 0; i < 20; i += 1) {
    events.push({ type: 'assistant/message', data: assistantCall(`c${i}`).data, opts: { surfaceOp: 'append' } })
    events.push({ type: 'tool/result', data: toolResult(3 + i * 2, 'x'.repeat(12000), { toolCallId: `c${i}` }).data, opts: { surfaceOp: 'append' } })
  }
  const session = makeSession(events)
  const out = selectTurnPrunings(session, 1, { maxResultsPerTurn: 3, maxTokensPerTurn: 1_000_000 })
  assert.equal(out.selected.length, 3)
})

test('替换单条 tool/result：配对、surface 长度、seq 顺序不变，不写 compaction', () => {
  const events = [userMessage(), assistantCall(), toolResult(3, 'x'.repeat(12000))]
  const session = makeSession(events)
  const beforeNodes = [...session.surface.nodes]
  const beforeMessages = session.deriveMessages().length
  const selected = selectTurnPrunings(session, 1).selected
  assert.equal(selected.length, 1)
  const out = applyPrunings(session, selected)
  assert.equal(out.pruned.length, 1)
  assert.equal(out.failed.length, 0)
  assert.equal(session.surface.nodes.length, beforeNodes.length)
  assert.equal(session.surface.nodes.at(-1), out.pruned[0].replacementSeq)
  assert.equal(session.deriveMessages().length, beforeMessages)
  const last = session.deriveMessages().at(-1)
  assert.equal(last.role, 'tool')
  assert.equal(last.toolCallId, 'c1')
  assert.match(last.content[0].text, /seq 2/)
  assert.equal(session.snapshotEvents().some((event) => event.type === 'compaction/start' || event.type === 'compaction/summary'), false)
})

test('单条替换失败只跳过该条，不抛整轮', () => {
  const session = makeSession([assistantCall(), toolResult(2, 'x'.repeat(12000))])
  const selected = selectTurnPrunings(session, 1).selected
  const fakeSession = {
    surface: { nodes: [] },
    append: () => { throw new Error('should not append') },
  }
  const out = applyPrunings(fakeSession, selected)
  assert.equal(out.pruned.length, 0)
  assert.equal(out.failed.length, 1)
  assert.match(out.failed[0].reason, /not on the current surface/)
})


test('引擎配置接受 toolPrune 键，并保留查询门槛/旧屏开关', () => {
  assert.doesNotThrow(() => resolveConfig({ thresholdRatio: 0.5, toolPrune: { mode: 'shadow' } }))
  const prune = resolveToolPruneConfig({ mode: 'shadow', bashQueryMinTokens: 800, staleScreens: false })
  assert.equal(prune.mode, 'shadow')
  assert.equal(prune.bashQueryMinTokens, 800)
  assert.equal(prune.staleScreens, false)
})

test('toolPrune 配置错误只关小切，不拒绝引擎配置', () => {
  const checked = FishLinearEngine.Config['~standard'].validate({
    toolPrune: { mode: true, staleScreens: 'on', bashQueryMinTokens: 0 },
  })
  assert.equal(checked.issues, undefined)

  const prune = resolveToolPruneConfig({ mode: 'ON', tools: [], staleScreens: 'on' })
  assert.equal(prune.mode, 'off')
  assert.equal(isPrunableTool('bash', prune), false)
  // 2026-12-06：默认改为 on（跟随 TOOL_PRUNE_DEFAULTS.mode）；null/空配置不再是 off。
  assert.equal(resolveToolPruneConfig(null).mode, 'on')
  assert.equal(toolPruneGainOk({ savedTotal: 1, tailTokens: 1_000_000, prefixShare: 0 }, { minSaved: 'abc' }), false)
})


test('给回合范围时只扫本回合，结果与全量扫描一致', () => {
  const events = [userMessage(), assistantCall(), toolResult(3, 'x'.repeat(12000))]
  const session = makeSession(events)
  const full = selectTurnPrunings(session, 1)
  const ranged = selectTurnPrunings(session, 1, undefined, { fromSeq: 0, toSeq: 2 })
  assert.deepEqual(ranged.selected.map((item) => item.seq), full.selected.map((item) => item.seq))
  assert.equal(ranged.selected[0].tokens, full.selected[0].tokens)
})

test('默认每轮预算 30k：两条大结果能一起切，不被 20k 挡住', () => {
  const events = []
  for (let i = 0; i < 4; i += 1) {
    events.push({ type: 'assistant/message', data: assistantCall(`c${i}`).data, opts: { surfaceOp: 'append' } })
    events.push({ type: 'tool/result', data: toolResult(3 + i * 2, 'x'.repeat(40000), { toolCallId: `c${i}` }).data, opts: { surfaceOp: 'append' } })
  }
  const out = selectTurnPrunings(makeSession(events), 1)
  assert.equal(out.selected.length, 2)
  assert.ok(out.savedTotal <= TOOL_PRUNE_DEFAULTS.maxTokensPerTurn)
  assert.ok(out.savedTotal > 20000)
})


test('收益门槛：省得太少或切点太靠前时整轮不切', () => {
  const cfg = { minSaved: 800, minSavedRatio: 0.35, minPrefixShare: 0.5 }
  assert.equal(toolPruneGainOk({ savedTotal: 800, tailTokens: 1000, prefixShare: 0.8 }, cfg), true)
  assert.equal(toolPruneGainOk({ savedTotal: 799, tailTokens: 1000, prefixShare: 0.8 }, cfg), false)
  assert.equal(toolPruneGainOk({ savedTotal: 1000, tailTokens: 4000, prefixShare: 0.8 }, cfg), false)
  assert.equal(toolPruneGainOk({ savedTotal: 2000, tailTokens: 1000, prefixShare: 0.4 }, cfg), false)
})


test('bash 分段：读文件类走 3000 档，查询命令更低阈值，普通脚本仍按 1500', () => {
  assert.equal(classifyBashCommand('grep -R foo .'), 'file')
  assert.equal(classifyBashCommand("sed -n '1,20p' a.js"), 'file')
  assert.equal(classifyBashCommand('gh api repos/a/b'), 'query')
  assert.equal(classifyBashCommand("cd /tmp && python3 - <<'PY'\nprint(1)\nPY"), 'query')
  assert.equal(classifyBashCommand('bash build.sh'), 'run')

  const queryEvents = [
    { type: 'assistant/message', data: assistantCall('c1', 'bash', 'gh api repos/a/b').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'x'.repeat(3000), { toolCallId: 'c1' }).data, opts: { surfaceOp: 'append' } },
  ]
  const querySession = makeSession(queryEvents)
  assert.deepEqual(collectTurnToolResults(querySession, 1).map((item) => item.seq), [])
  const query = collectTurnToolResults(querySession, 1, { bashQueryMinTokens: 800 })
  assert.deepEqual(query.map((item) => item.seq), [1])
  assert.equal(query[0].commandClass, 'query')

  const runEvents = [
    { type: 'assistant/message', data: assistantCall('c2', 'bash', 'bash build.sh').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(4, 'y'.repeat(3000), { toolCallId: 'c2' }).data, opts: { surfaceOp: 'append' } },
  ]
  assert.deepEqual(collectTurnToolResults(makeSession(runEvents), 1, { bashQueryMinTokens: 800 }), [])
})

test('旧屏过期：当前回合读到新屏时，更早的屏幕即使不大也能进候选', () => {
  const events = [
    { type: 'assistant/message', data: assistantCall('c1', 'mcp__phone__screen', '{}').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(2, 'a'.repeat(4000), { toolCallId: 'c1', turn: 1 }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c2', 'mcp__phone__screen', '{}').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(4, 'b'.repeat(4000), { toolCallId: 'c2', turn: 2 }).data, opts: { surfaceOp: 'append' } },
  ]
  const session = makeSession(events)
  assert.deepEqual(collectStaleScreenResults(session, 2, { staleScreens: false }), [])
  const stale = collectStaleScreenResults(session, 2, { staleScreens: true })
  assert.deepEqual(stale.map((item) => item.seq), [1])
  assert.equal(stale[0].reason, 'stale-screen')
  assert.equal(stale[0].newerSeq, 3)
  assert.match(stale[0].digest, /旧屏/)
  assert.match(stale[0].digest, /seq 3/)
  // 新屏本身不在旧屏候选里
  assert.equal(stale.some((item) => item.seq === 3), false)
  // 当前回合没有读屏时不触发
  assert.deepEqual(collectStaleScreenResults(session, 3, { staleScreens: true }), [])
  // 旧屏通道也必须遵守工具白名单 / 保护名单
  assert.deepEqual(collectStaleScreenResults(session, 2, { staleScreens: true, tools: [] }), [])
  assert.deepEqual(collectStaleScreenResults(session, 2, { staleScreens: true, protectedTools: ['mcp__phone__screen'] }), [])
})


test('旧屏成批：连续读屏后只留最新一屏，旧屏一起进候选', () => {
  const events = []
  for (let i = 1; i <= 10; i += 1) {
    events.push({ type: 'assistant/message', data: assistantCall(`c${i}`, 'mcp__phone__screen', '{}').data, opts: { surfaceOp: 'append' } })
    events.push({ type: 'tool/result', data: toolResult(i * 2, 's'.repeat(2000), { toolCallId: `c${i}`, turn: i }).data, opts: { surfaceOp: 'append' } })
  }
  const session = makeSession(events)
  const out = selectTurnPrunings(session, 10, { staleScreens: true, staleScreenMinTokens: 200 }, { fromSeq: 18, toSeq: 19 })
  assert.equal(out.candidates.length, 9)
  assert.deepEqual(out.candidates.map((item) => item.seq), [1, 3, 5, 7, 9, 11, 13, 15, 17])
  assert.equal(out.candidates.every((item) => item.reason === 'stale-screen'), true)
  assert.equal(out.selected.some((item) => item.seq === 19), false)
})


test('带图/附件的结果永不切，避免摘要丢图', () => {
  const events = [
    { type: 'assistant/message', data: assistantCall('c1', 'mcp__phone__screen', '{}').data, opts: { surfaceOp: 'append' } },
    {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'c1' },
          toolCallId: 'c1',
          content: [{ type: 'text', text: '屏幕文字'.repeat(3000) }, { type: 'image', attachment: 'sha256:abc' }],
        },
      },
      opts: { surfaceOp: 'append' },
    },
  ]
  const session = makeSession(events)
  assert.deepEqual(collectTurnToolResults(session, 1, { staleScreens: true }), [])
})


function makeTurnSession() {
  const header = { version: 4, id: 's', createdAt: Date.now(), cwd: '/tmp', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
  const session = new FakeSession(header)
  session.append('turn/start', { turn: 1 })
  session.append('user/message', { role: 'user', content: [{ type: 'text', text: '跑一下' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  const call = assistantCall()
  call.data.message.source = { kind: 'model' }
  session.append('assistant/message', call.data, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: "python3 -c 'print(1)'" }) })
  session.append('tool/result', toolResult(5, 'x'.repeat(12000)).data, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  return session
}

test('小切钩子改挂 tools/post-execute，不再挂 agent/turn-stopping', async () => {
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-post-exec-'))
  try {
    const engine = Object.create(FishLinearEngine.prototype)
    engine.toolPruneConfig = resolveToolPruneConfig({ mode: 'on', strategy: 'legacy' })
    const handlers = {}
    const ctx = {
      effect(fn) { return fn() },
      on(name, fn) { handlers[name] = fn; return () => {} },
    }
    engine._installToolPrune(ctx)
    assert.equal(typeof handlers['tools/post-execute'], 'function')
    assert.equal(handlers['agent/turn-stopping'], undefined)
    assert.equal(handlers['session/event'], undefined)

    const big = Array.from({ length: 40 }, (_, i) => `line ${i} ${'x'.repeat(80)}`).join('\n')
    const next = async () => ({ kind: 'accept', content: [{ type: 'text', text: big }] })
    const out = await handlers['tools/post-execute'](
      { name: 'bash', arguments: { command: 'cat big.log' }, agent: { session: { id: 's1' } } },
      { isError: false, content: [{ type: 'text', text: big }] },
      next,
    )
    assert.match(out.content[0].text, /^\[已卸载\] bash/)
    assert.match(out.content[0].text, /回查：jiyu_recall id=t-/)
    const id = /jiyu_recall id=([A-Za-z0-9._-]+)/.exec(out.content[0].text)?.[1]
    assert.ok(id, '预览必须带归档 id')
    const archived = readToolOutput({ id, sessionId: 's1' })
    assert.equal(archived?.text, big, '原文必须落盘且可按 id 取回')
  } finally {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})

test('同一 turn 第二次收尾只处理新增结果，不重复切已替换的 seq', () => {
  const session = makeSession([
    assistantCall('c1'),
    toolResult(2, 'x'.repeat(12000)),
  ])
  const first = selectTurnPrunings(session, 1)
  assert.deepEqual(first.selected.map((item) => item.seq), [1])
  assert.equal(applyPrunings(session, first.selected).pruned.length, 1)

  session.append('assistant/message', assistantCall('c2').data, { surfaceOp: 'append' })
  session.append('tool/result', toolResult(4, 'y'.repeat(12000), { toolCallId: 'c2' }).data, { surfaceOp: 'append' })
  const second = selectTurnPrunings(session, 1)
  assert.deepEqual(second.selected.map((item) => item.seq), [4])
})

function validateSession(session) {
  restoreReleasedV4Artifact({
    header: session.header,
    events: session.snapshotEvents(),
    inheritedEventCount: 0,
  }, KNOWN_SESSION_EVENT_TYPES)
}

test('替换行必须在 turn 内：turn/end 之前写才合法', () => {
  const before = makeTurnSession()
  const first = selectTurnPrunings(before, 1)
  assert.equal(first.selected.length, 1)
  assert.equal(applyPrunings(before, first.selected).pruned.length, 1)
  before.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.doesNotThrow(() => validateSession(before))

  const after = makeTurnSession()
  const second = selectTurnPrunings(after, 1)
  after.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(applyPrunings(after, second.selected).pruned.length, 1)
  assert.throws(() => validateSession(after), /outside an open turn/)
})

test('allowMissingExit：默认关时不切「没有退出码」的 shell 结果', () => {
  const events = [
    { type: 'user/message', data: userMessage().data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall().data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(3, 'x'.repeat(12000), { exitCode: undefined }).data, opts: { surfaceOp: 'append' } },
  ]
  assert.deepEqual(collectTurnToolResults(makeSession(events), 1).map((i) => i.seq), [], '默认必须挡住')
})

test('allowMissingExit：打开后放行无退出码，但仍拒绝 isError 与非零退出码', () => {
  const events = [
    { type: 'user/message', data: userMessage().data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c1').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(3, 'x'.repeat(12000), { toolCallId: 'c1', exitCode: undefined }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c2').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(5, 'y'.repeat(12000), { toolCallId: 'c2', exitCode: undefined, isError: true }).data, opts: { surfaceOp: 'append' } },
    { type: 'assistant/message', data: assistantCall('c3').data, opts: { surfaceOp: 'append' } },
    { type: 'tool/result', data: toolResult(7, 'z'.repeat(12000), { toolCallId: 'c3', exitCode: 1 }).data, opts: { surfaceOp: 'append' } },
  ]
  const out = collectTurnToolResults(makeSession(events), 1, { ...TOOL_PRUNE_DEFAULTS, allowMissingExit: true })
  assert.deepEqual(out.map((item) => item.seq), [2], '只放行无退出码且非错误的那条')
  assert.equal(out[0].exitCode, undefined)
})

test('allowMissingExit：配置里只有字符串 "true" 不算打开', () => {
  assert.equal(resolveToolPruneConfig({ allowMissingExit: 'true' }).allowMissingExit, false)
  assert.equal(resolveToolPruneConfig({ allowMissingExit: true }).allowMissingExit, true)
  assert.equal(TOOL_PRUNE_DEFAULTS.allowMissingExit, false)
})
