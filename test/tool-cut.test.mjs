// 新策略下的小切『已切』行文（2026-12-11 主人定）：
//   成功 → 『已切』工具成功 · 改代码 · 答「…」 · seq N
//   失败 → 『已切』工具失败 · 答「…」 · seq N
// 并且 event 模式不受体积门槛限制：小结果、失败结果同样切成一行。
import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyToolAction, cutLineText, resolveToolPruneConfig, isCutPlaceholder, placeholderOf, lastCollectDiag } from '../lib/tool-prune.js'

test('行文：成功带类型与答句，失败只带答句和 seq', () => {
  assert.equal(
    cutLineText({ seq: 42, action: '改代码', quote: '把越级闸加上了' }),
    '『已切』工具成功 · 改代码 · 答「把越级闸加上了」 · seq 42',
  )
  assert.equal(
    cutLineText({ seq: 43, failed: true, quote: '测试挂了三条' }),
    '『已切』工具失败 · 答「测试挂了三条」 · seq 43',
  )
  assert.equal(cutLineText({ seq: 44, action: '读文件' }), '『已切』工具成功 · 读文件 · seq 44')
})

test('按工具与命令判类型：改代码/看网页/读文件/跑测试/跑命令', () => {
  assert.equal(classifyToolAction('write'), '改代码')
  assert.equal(classifyToolAction('edit'), '改代码')
  assert.equal(classifyToolAction('web_fetch'), '看网页')
  assert.equal(classifyToolAction('read'), '读文件')
  assert.equal(classifyToolAction('bash', 'node --test test/*.test.mjs'), '跑测试')
  assert.equal(classifyToolAction('bash', 'git commit -m x'), '改仓库')
  assert.equal(classifyToolAction('bash', 'gh api repos/x'), '查网络')
  assert.equal(classifyToolAction('bash', 'sed -n 1,20p a.js'), '读文件')
  assert.equal(classifyToolAction('bash', 'ls -l'), '跑命令')
  assert.equal(classifyToolAction('mcp__phone__screen'), '看手机')
})

test('event 模式跟着策略走：strategy=event 才开，legacy 不动', () => {
  assert.equal(resolveToolPruneConfig({ strategy: 'event' }).eventMode, true)
  assert.equal(resolveToolPruneConfig({ strategy: 'legacy' }).eventMode, false)
  assert.equal(resolveToolPruneConfig({ strategy: 'event', eventMode: false }).eventMode, false)
  assert.equal(resolveToolPruneConfig({}).eventMode, false)
})

test('占位识别支持只有 {seq} 的模板，并按完整行匹配', () => {
  assert.equal(placeholderOf({ seq: 42 }, '{seq}'), '42')
  assert.equal(isCutPlaceholder('42', '{seq}'), true)
  assert.equal(isCutPlaceholder('421', '{seq}'), true)
  assert.equal(isCutPlaceholder('seq 42', '{seq}'), false)
  assert.equal(isCutPlaceholder('『已切』abc', '『已切』{seq}'), false)
  assert.equal(isCutPlaceholder('『已切』42', '『已切』{seq}'), true)
})


// 用假的 session 走一遍收集：成功 + 失败都要出『已切』行，且失败带输出内容被切掉
import { selectTurnPrunings } from '../lib/tool-prune.js'

function fakeSession(events, ids) {
  const map = new Map(events.map((event) => [event.seq, event]))
  return {
    id: 'fake',
    surface: { nodes: [...ids] },
    eventAt: (seq) => map.get(seq),
  }
}

test('event 模式：整回合合计够 2000 就一起切（小成功的也切），失败不论大小都切', () => {
  const big = 'x'.repeat(9000) // ≈ 5300 token，过门槛
  const small = 'Wrote 40 bytes'
  // 真实形状：tool-call 挂在 assistant/message 的 content 里，tool/result 是单独事件。
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"echo hi"}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: small }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: '{"command":"cat big.txt"}' }] } } },
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c2', content: [{ type: 'text', text: big }] } } },
    { seq: 5, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c3', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 6, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c3', isError: true, content: [{ type: 'text', text: 'Traceback: 1 failed' }] } } },
    { seq: 7, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '大的那条切了，失败那条也切了。' }] } } },
  ]
  const session = fakeSession(events, [1, 2, 3, 4, 5, 6, 7])
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: 7 })
  const seqs = out.selected.map((item) => item.seq)
  // 2026-12-11（主人定）：门槛按回合合计算，这回合 5.3k ≥ 2000 → 三条成功内容全切
  assert.deepEqual(seqs, [2, 4, 6], '回合合计过门槛，小成功也跟着切；失败照切')
  const lines = out.selected.map((item) => item.digest)
  // 2026-12-11 方案 C：第一条是汇总（几条 + 命令 + 区间 + 我的答话），其余是占位
  assert.match(lines[0], /^『已切』成功 2 条\/失败 1 条 · .+ · 答「大的那条切了，失败那条也切了。」 · seq 2-6$/)
  assert.deepEqual(lines.slice(1), ['『QAQ』', '『QAQ』'], '其余被切的只留占位（默认样式）')
  for (const line of lines) {
    assert.ok(!line.includes('Traceback'), '失败输出内容不该留在行里')
    assert.ok(!line.includes('xxxxxxxx'), '大成功的输出不该留在行里')
  }
})

test('legacy 策略不受影响：失败结果不切', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c2', isError: true, content: [{ type: 'text', text: 'Traceback: 3 failed' }] } } },
  ]
  const session = fakeSession(events, [1, 2])
  const out = selectTurnPrunings(session, 1, { strategy: 'legacy', mode: 'on' }, { fromSeq: 1, toSeq: 2 })
  assert.equal(out.selected.length, 0)
})

test('event 模式：回合合计不到 2000 时，成功的一条都不切（失败仍切）', () => {
  const events = []
  let seq = 1
  // 10 条各 ≈60 token 的小成功，合计 ≈600，不到门槛
  for (let i = 0; i < 10; i += 1) {
    events.push({ seq, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: `c${i}`, name: 'bash', arguments: '{"command":"ls"}' }] } } })
    seq += 1
    events.push({ seq, type: 'tool/result', data: { turn: 1, message: { toolCallId: `c${i}`, content: [{ type: 'text', text: 'y'.repeat(200) }] } } })
    seq += 1
  }
  // 一条失败，体积很小
  events.push({ seq, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'cf', name: 'bash', arguments: '{"command":"node --test"}' }] } } })
  seq += 1
  const failSeq = seq
  events.push({ seq, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'cf', isError: true, content: [{ type: 'text', text: 'boom' }] } } })
  const session = fakeSession(events, events.map((event) => event.seq))
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: events[events.length - 1].seq })
  const seqs = out.selected.map((item) => item.seq)
  assert.deepEqual(seqs, [failSeq], '只有失败那条被切，小成功全部留着')
})

test('event 模式：一堆小片段加起来过 2000 就一刀全切', () => {
  const events = []
  let seq = 1
  // 20 条各 ≈240 token（800 字）≈ 4.8k，单挑都够不着 2000
  for (let i = 0; i < 20; i += 1) {
    events.push({ seq, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: `s${i}`, name: 'bash', arguments: '{"command":"grep -n x y"}' }] } } })
    seq += 1
    events.push({ seq, type: 'tool/result', data: { turn: 1, message: { toolCallId: `s${i}`, content: [{ type: 'text', text: 'z'.repeat(800) }] } } })
    seq += 1
  }
  const session = fakeSession(events, events.map((event) => event.seq))
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: events[events.length - 1].seq })
  assert.equal(out.selected.length, 20, '合起来 4.8k ≥ 2000，20 条小片段全切')
})

test('companion 标 unknown 不该被当成失败跳过（本机真实形状）', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    {
      seq: 2,
      type: 'tool/result',
      data: {
        turn: 1,
        meta: { 'dsh-go/companion-result': { v: 1, result: 'unknown', exitCode: 0 } },
        message: { toolCallId: 'c1', content: [{ type: 'text', text: 'x'.repeat(9000) }] },
      },
    },
  ]
  const session = fakeSession(events, [1, 2])
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: 2 })
  assert.equal(out.selected.length, 1, 'unknown 但有 exitCode 0 的结果要能切（9000 字 ≈ 2700 token 过门槛）')
})

test('companion 标 cancelled 仍然跳过', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"sleep 999"}' }] } } },
    {
      seq: 2,
      type: 'tool/result',
      data: {
        turn: 1,
        meta: { 'dsh-go/companion-result': { v: 1, result: 'cancelled' } },
        message: { toolCallId: 'c1', content: [{ type: 'text', text: 'x'.repeat(4000) }] },
      },
    },
  ]
  const session = fakeSession(events, [1, 2])
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: 2 })
  assert.equal(out.selected.length, 0, '被取消的结果没有可信输出，不切')
})

test('event 模式不设上限：超过 30,000 token 也全切（有多少切多少）', () => {
  const events = []
  let seq = 1
  // 30 条各 ≈2,400 token = 72,000 token，远超 maxTokensPerTurn 30,000
  for (let i = 0; i < 30; i += 1) {
    events.push({ seq, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: `b${i}`, name: 'bash', arguments: '{"command":"node --test"}' }] } } })
    seq += 1
    events.push({ seq, type: 'tool/result', data: { turn: 1, message: { toolCallId: `b${i}`, content: [{ type: 'text', text: 'y'.repeat(8000) }] } } })
    seq += 1
  }
  const session = fakeSession(events, events.map((e) => e.seq))
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: events.length })
  assert.equal(out.selected.length, 30, '30 条全切，不受 30,000 token 总量限制')
})

test('重入：上一批写回的『已切』/『〃』不能被当成新结果再切', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'a', name: 'bash', arguments: '{"command":"ls"}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'a', content: [{ type: 'text', text: 'x'.repeat(2000) }] } } },
    // 上一批切完写回的两行（形状仍是 tool/result）
    { seq: 3, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'a', content: [{ type: 'text', text: '『已切』成功 1 条 · 跑命令 · seq 2-2' }] } } },
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'a', content: [{ type: 'text', text: '『QAQ』' }] } } },
    // 二次触发时新增的一条
    { seq: 5, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'b', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 6, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'b', content: [{ type: 'text', text: 'y'.repeat(9000) }] } } },
  ]
  const session = fakeSession(events, [1, 2, 3, 4, 5, 6])
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: 6 })
  const seqs = out.selected.map((item) => item.seq)
  assert.ok(!seqs.includes(3) && !seqs.includes(4), '已切行不能被二次采集：' + seqs.join(','))
  assert.ok(seqs.includes(6), '新结果照切')
})

test('event 模式放行 ask_user_question：主人的回执不切，其他照切', () => {
  const big = 'x'.repeat(9000)
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'q', name: 'ask_user_question', arguments: '{"questions":[]}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'q', content: [{ type: 'text', text: '{"answers":[{"selected":["C 汇总一行"]}]}' }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'b', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'b', content: [{ type: 'text', text: big }] } } },
  ]
  const session = fakeSession(events, [1, 2, 3, 4])
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: 4 })
  const seqs = out.selected.map((item) => item.seq)
  assert.deepEqual(seqs, [4], '只切 bash，主人的回执留着：' + seqs.join(','))
})

test('surface.nodes 是对象时也按 seq 判定，不再整回合漏切', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'a', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'a', content: [{ type: 'text', text: 'x'.repeat(9000) }] } } },
  ]
  const map = new Map(events.map((event) => [event.seq, event]))
  const session = {
    id: 'fake-object-nodes',
    surface: { nodes: events.map((event) => ({ seq: event.seq })) },
    eventAt: (seq) => map.get(seq),
  }
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: 2 })
  assert.deepEqual(out.selected.map((item) => item.seq), [2])
  assert.equal(lastCollectDiag.offSurface, 0)
})

test('空回合范围不会退回全 surface 扫描', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'a', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'a', content: [{ type: 'text', text: 'x'.repeat(9000) }] } } },
  ]
  const session = fakeSession(events, [1, 2])
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 100, toSeq: 101 })
  assert.equal(out.selected.length, 0)
  assert.equal(lastCollectDiag.scanned, 0)
})

test('回合门槛过滤后 diagnostics.kept 记录真正留下的候选数', () => {
  const events = [
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'a', name: 'bash', arguments: '{"command":"ls"}' }] } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'a', content: [{ type: 'text', text: 'small' }] } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'tool-call', id: 'b', name: 'bash', arguments: '{"command":"node --test"}' }] } } },
    { seq: 4, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'b', isError: true, content: [{ type: 'text', text: 'boom' }] } } },
  ]
  const session = fakeSession(events, [1, 2, 3, 4])
  const out = selectTurnPrunings(session, 1, { strategy: 'event', mode: 'on' }, { fromSeq: 1, toSeq: 4 })
  assert.deepEqual(out.selected.map((item) => item.seq), [4])
  assert.equal(lastCollectDiag.kept, 1)
})
