/**
 * 成功压缩只编一遍：不再先 await super.compile 跑完整个区段。
 * 2026-12-14 修：基类编译只在投影失败/确实没压小时补跑。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FishLinearEngine } from '../index.js'
import DefaultEngine, { resolveConfig } from '../lib/engine/base.js'

test('成功路径不调用基类 compile，只走放宽后的一次投影', async () => {
  let baseCalls = 0
  const originalCompile = DefaultEngine.prototype.compile
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-single-pass-'))
  DefaultEngine.prototype.compile = async () => {
    baseCalls += 1
    return { stats: { tokens: 20000 }, entries: [] }
  }
  try {
    const engine = Object.create(FishLinearEngine.prototype)
    engine.ctx = { get: () => undefined, logger: { warn() {}, info() {}, debug() {}, error() {} } }
    engine.config = resolveConfig({
      strategy: 'event',
      handoff: { mode: 'off' },
      toolPrune: { mode: 'off' },
      checkpointCap: 20000,
    })
    engine.toolPruneConfig = { mode: 'off' }
    engine.effectiveMaxTokens = () => 20000

    const events = []
    let seq = 1
    for (let i = 0; i < 20; i += 1) {
      events.push({ seq, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `问题 ${i}` }], source: { kind: 'user' } } })
      seq += 1
      events.push({ seq, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: `回答 ${i} ` + '细节'.repeat(400) }], source: { kind: 'assistant' } } })
      seq += 1
    }
    const session = {
      id: 'single-pass',
      events,
      deriveEventMessage(event) {
        return { role: event.data.role, content: event.data.content, source: event.data.source }
      },
    }
    const out = await engine.compile({ session, shadowedSeqs: events.map((event) => event.seq), shadowedTokenCount: 20000 })
    assert.equal(baseCalls, 0, '成功路径不该再调基类 compile')
    assert.ok(Array.isArray(out.entries) && out.entries.length > 0)
    assert.equal(out.linear?.strategy, 'event')
  } finally {
    DefaultEngine.prototype.compile = originalCompile
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})
