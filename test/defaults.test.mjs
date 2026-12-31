/**
 * 面板默认值必须等于引擎默认值（2026-12-10 溯的报告）。
 * 事故：面板与引擎各写一份默认值，文件里没这个键时两边对不上。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

test('文件里没写时：面板显示值 === 引擎默认值', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jiyu-nofill-'))
  const file = path.join(dir, 'cordis.patch.yml')
  // 只写 toolPrune.mode，别的键一律不写 —— 正是"第一次装、没在面板保存过"的形态
  writeFileSync(file, [
    '- id: compaction-jiyu',
    '  config:',
    '    toolPrune:',
    '      mode: "on"',
    '',
  ].join('\n'))
  const saved = process.env.JIYU_CONFIG
  process.env.JIYU_CONFIG = file
  try {
    const { readSettings } = await import('../lib/tuner.js')
    const { TOOL_PRUNE_DEFAULTS } = await import('../lib/tool-prune.js')
    const { resolveConfig } = await import('../lib/engine/base.js')
    const settings = await readSettings()
    assert.equal(settings.ok, true, settings.reason)
    const v = settings.values
    const engine = resolveConfig({})

    assert.equal(v.minTokens, TOOL_PRUNE_DEFAULTS.minTokens)
    assert.equal(v.minTokensRead, TOOL_PRUNE_DEFAULTS.minTokensByTool.read)
    assert.equal(v.minTokensGrep, TOOL_PRUNE_DEFAULTS.minTokensByTool.grep)
    assert.equal(v.bashFileReadMinTokens, TOOL_PRUNE_DEFAULTS.bashFileReadMinTokens)
    assert.equal(v.immediateMinTokens, TOOL_PRUNE_DEFAULTS.immediateMinTokens)
    assert.equal(v.immediateMinSavedRatio, TOOL_PRUNE_DEFAULTS.immediateMinSavedRatio)
    assert.equal(v.preview, TOOL_PRUNE_DEFAULTS.preview)
    assert.equal(v.thresholdRatio, engine.thresholdRatio, 'thresholdRatio 两处默认不一致')
    assert.equal(v.retainTurns, engine.retainTurns)
    assert.equal(v.retainTokens, engine.retainTokens, 'retainTokens 两处默认不一致')
    // 文件里写了 mode 就显示文件值（这里 on），不能拿默认值覆盖
    assert.equal(v.toolPruneMode, 'on')
  } finally {
    if (saved === undefined) delete process.env.JIYU_CONFIG
    else process.env.JIYU_CONFIG = saved
  }
})
