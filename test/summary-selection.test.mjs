/**
 * 块摘要的发送范围：预计留在近段的原文块不送模型。
 * 2026-12-14 修：summaryInput 以前包含了这些块，摘要不进检查点，模型调用白花。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FishLinearEngine } from '../index.js'
import DefaultEngine, { resolveConfig } from '../lib/engine/base.js'

test('摘要只发给预计掉出近段的新块，留在近段的块不进模型', async () => {
  const seen = []
  const llm = {
    stream: (req) => (async function* () {
      const prompt = req?.messages?.[0]?.content?.[0]?.text ?? ''
      seen.push(prompt)
      const ranges = [...prompt.matchAll(/^\[seq (\d+)-(\d+)\]$/gm)]
      for (const m of ranges) yield { type: 'text-delta', text: `[seq ${m[1]}-${m[2]}] 摘要内容\n` }
    })(),
  }
  const originalCompile = DefaultEngine.prototype.compile
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-summary-'))
  DefaultEngine.prototype.compile = async () => ({ stats: { tokens: 20000 }, entries: [] })
  try {
    const engine = Object.create(FishLinearEngine.prototype)
    engine.ctx = { get: (name) => (name === 'llm' ? llm : undefined), logger: { warn() {}, info() {}, debug() {}, error() {} } }
    engine.config = resolveConfig({
      strategy: 'event',
      blockSummary: { mode: 'on', provider: 'p', model: 'm' },
      handoff: { mode: 'off' },
      toolPrune: { mode: 'off' },
      checkpointCap: 20000,
    })
    engine.toolPruneConfig = { mode: 'off' }
    engine.effectiveMaxTokens = () => 20000

    const events = []
    let seq = 1
    for (let i = 0; i < 20; i += 1) {
      events.push({ seq, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: `用户问题 ${i} READ-ME-${i}` }], source: { kind: 'user' } } })
      seq += 1
      events.push({ seq, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: `助手回答 ${i} READ-ME-${i} ` + '细节'.repeat(400) }], source: { kind: 'assistant' } } })
      seq += 1
    }
    const session = {
      id: 'summary-selection',
      events,
      deriveEventMessage(event) {
        return { role: event.data.role, content: event.data.content, source: event.data.source }
      },
    }
    const out = await engine.compile({ session, shadowedSeqs: events.map((event) => event.seq), shadowedTokenCount: 20000 })
    assert.ok(seen.length > 0, '应该真的调了摘要模型')
    assert.ok(out.entries.some((entry) => String(entry.text).includes('摘要内容')), '事件行应该用上摘要')

    const nearSeqs = out.entries
      .filter((entry) => entry.kind !== 'directory' && !/^\[块 seq|^『用户』/.test(String(entry.text)))
      .map((entry) => Number(entry.seq))
    assert.ok(nearSeqs.length > 0, '应该有留在近段的原文')
    const promptText = seen.join('\n')
    for (const nearSeq of nearSeqs) {
      const event = events.find((item) => item.seq === nearSeq)
      const marker = /READ-ME-(\d+)/.exec(event?.data?.content?.[0]?.text ?? '')?.[0]
      if (marker !== undefined) assert.equal(promptText.includes(marker), false, `近段块 ${marker} 不该进摘要`)
    }
  } finally {
    DefaultEngine.prototype.compile = originalCompile
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})
