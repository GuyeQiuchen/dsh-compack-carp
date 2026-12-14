/**
 * event 检查点留下的近段原文范围，切回 legacy 后仍要能重建原文块。
 * 2026-12-14 修：以前只有 event 策略才读 jiyuRawBlocks。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FishLinearEngine } from '../index.js'
import DefaultEngine, { resolveConfig } from '../lib/engine/base.js'

test('切回 legacy：仍按上一份检查点 source 重建近段原文', async () => {
  const originalCompile = DefaultEngine.prototype.compile
  const originalHome = process.env.DSH_HOME
  let baseCalls = 0
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-carry-legacy-'))
  DefaultEngine.prototype.compile = async () => {
    baseCalls += 1
    throw new Error('success path should not call base compile')
  }
  try {
    const engine = Object.create(FishLinearEngine.prototype)
    engine.ctx = { get: () => undefined, logger: { warn() {}, info() {}, debug() {}, error() {} } }
    engine.config = resolveConfig({
      strategy: 'legacy',
      blockSummary: { mode: 'off' },
      handoff: { mode: 'off' },
      toolPrune: { mode: 'off' },
      checkpointCap: 100000,
    })
    engine.toolPruneConfig = { mode: 'off' }
    engine.effectiveMaxTokens = () => 100000

    const messageEvent = (seq, role, text) => ({
      seq,
      type: role === 'user' ? 'user/message' : 'assistant/message',
      data: { role, content: [{ type: 'text', text }], source: { kind: role } },
    })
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
          content: [{ type: 'text', text: `<compacted-checkpoint>\n${'上一轮检查点'.repeat(2000)}\n</compacted-checkpoint>` }],
          source: { kind: 'compact-checkpoint', jiyuRawBlocks: [{ start: 1, end: 2 }, { start: 3, end: 4 }] },
        },
      },
      messageEvent(20, 'user', '新问题'),
      messageEvent(21, 'assistant', '新回答'),
    ]
    const session = {
      id: 'carry-legacy',
      events,
      deriveEventMessage(event) {
        return { role: event.data.role, content: event.data.content, source: event.data.source }
      },
    }
    const out = await engine.compile({ session, shadowedSeqs: [9, 20, 21], shadowedTokenCount: 1000 })
    assert.equal(baseCalls, 0, '成功路径不该调用基类 compile')
    const lines = out.entries.map((entry) => String(entry.text))
    assert.ok(lines.some((line) => line.includes('旧问题一')), '上一轮近段原文应在 legacy 下回来')
    assert.ok(lines.some((line) => line.includes('旧回答二')), '上一轮近段的助手原文也应回来')
    assert.ok(!lines.some((line) => line.includes('上一轮检查点')), '检查点正文不能当原文带回来')
  } finally {
    DefaultEngine.prototype.compile = originalCompile
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})
