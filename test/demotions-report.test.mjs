/**
 * 报告 demotions 要算上从 source 重建的 carried=0 原文块。
 * 2026-12-14 修：以前只统计检查点正文解析出的 carried=1/2 块。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FishLinearEngine } from '../index.js'
import DefaultEngine, { resolveConfig } from '../lib/engine/base.js'
import { reportPath } from '../lib/report.js'

test('demotions 计入重建的 carried=0 原文块，留原文的算 asRaw', async () => {
  const originalCompile = DefaultEngine.prototype.compile
  const originalHome = process.env.DSH_HOME
  let baseCalls = 0
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-demotions-'))
  DefaultEngine.prototype.compile = async () => {
    baseCalls += 1
    throw new Error('success path should not call base compile')
  }
  try {
    const engine = Object.create(FishLinearEngine.prototype)
    engine.ctx = { get: () => undefined, logger: { warn() {}, info() {}, debug() {}, error() {} } }
    engine.config = resolveConfig({
      strategy: 'event',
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
      id: 'demotion-report',
      events,
      deriveEventMessage(event) {
        return { role: event.data.role, content: event.data.content, source: event.data.source }
      },
    }
    await engine.compile({ session, shadowedSeqs: [9, 20, 21], shadowedTokenCount: 1000 })
    assert.equal(baseCalls, 0, '成功路径不该调用基类 compile')
    const reports = JSON.parse(readFileSync(reportPath('demotion-report'), 'utf8'))
    assert.deepEqual(reports[0].demotions, { carried: 2, asRaw: 2, asFact: 0, asKeyword: 0, evicted: 0 })
  } finally {
    DefaultEngine.prototype.compile = originalCompile
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})
