import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const FIXTURE = `# test profile
- id: compaction-jiyu
  name: 'dsh-compack-carp/engine'
  config:
    # 触发线
    thresholdRatio: 0.35
    retainTurns: 1
`

function setup() {
  const home = mkdtempSync(path.join(tmpdir(), 'tuner-test-'))
  mkdirSync(path.join(home, 'profiles', 'web'), { recursive: true })
  const file = path.join(home, 'profiles', 'web', 'cordis.patch.yml')
  writeFileSync(file, FIXTURE, 'utf8')
  process.env.DSH_HOME = home
  process.env.JIYU_CONFIG = file
  return file
}

test('写入：小切开关写进 toolPrune.mode（没有 toolPrune 块时新建）', async () => {
  const file = setup()
  const { writeSettings, readSettings } = await import('../lib/tuner.js')
  const out = await writeSettings({ toolPruneMode: 'off', minTokens: 2000 })
  assert.equal(out.ok, true, out.reason)
  const text = readFileSync(file, 'utf8')
  assert.match(text, /toolPrune:/)
  assert.match(text, /mode: "?off"?/)
  assert.match(text, /minTokens: 2000/)
  const back = await readSettings()
  assert.equal(back.values.toolPruneMode, 'off')
  assert.equal(back.values.minTokens, 2000)
})

test('面板小切阈值同步：immediateMinTokens / immediateMinSavedRatio / preview 可读写', async () => {
  const file = setup()
  const { writeSettings, readSettings } = await import('../lib/tuner.js')
  const out = await writeSettings({ immediateMinTokens: 120, immediateMinSavedRatio: 0.3, preview: false })
  assert.equal(out.ok, true, out.reason)
  const text = readFileSync(file, 'utf8')
  assert.match(text, /immediateMinTokens: 120/)
  assert.match(text, /immediateMinSavedRatio: 0\.3/)
  assert.match(text, /preview: false/)
  const back = await readSettings()
  assert.equal(back.values.immediateMinTokens, 120)
  assert.equal(back.values.immediateMinSavedRatio, 0.3)
  assert.equal(back.values.preview, false)

  const html = readFileSync(new URL('../settings.html', import.meta.url), 'utf8')
  for (const id of ['immediateMinTokens', 'immediateMinSavedRatio', 'preview']) {
    assert.ok(html.includes(`id="${id}"`), `面板缺少 ${id}`)
  }
  assert.ok(!html.includes('eventModeMinTokens'), '旧整回合一刀门槛不应再出现在面板')
  assert.ok(!html.includes('id="placeholder"'), '旧占位样式不应再出现在面板')
  assert.ok(!html.includes('id="minTokens"'), '旧回合末门槛不应再出现在面板')
})

test('读：没有 toolPrune 块时用引擎默认值（on / 1500 / 6000 / 3000）', async () => {
  setup()
  const { readSettings } = await import('../lib/tuner.js')
  const r = await readSettings()
  assert.equal(r.values.toolPruneMode, 'on')
  assert.equal(r.values.minTokens, 1500)
  assert.equal(r.values.minTokensRead, 6000)
  assert.equal(r.values.minTokensGrep, 6000)
  assert.equal(r.values.bashFileReadMinTokens, 3000)
})

test('写入：放行无退出码是布尔，读回来还是布尔', async () => {
  const file = setup()
  const { writeSettings, readSettings } = await import('../lib/tuner.js')
  const on = await writeSettings({ allowMissingExit: true })
  assert.equal(on.ok, true, on.reason)
  assert.match(readFileSync(file, 'utf8'), /allowMissingExit: true/)
  assert.equal((await readSettings()).values.allowMissingExit, true)
  const off = await writeSettings({ allowMissingExit: false })
  assert.equal(off.ok, true, off.reason)
  assert.match(readFileSync(file, 'utf8'), /allowMissingExit: false/)
  assert.equal((await readSettings()).values.allowMissingExit, false)
})

test('读：没写 allowMissingExit 时显示引擎默认 false', async () => {
  setup()
  const { readSettings } = await import('../lib/tuner.js')
  assert.equal((await readSettings()).values.allowMissingExit, false)
})

test('面板小切阈值同步：immediateMinTokens / immediateMinSavedRatio / preview / previewMaxTokens 可读写', async () => {
  const file = setup()
  const { writeSettings, readSettings } = await import('../lib/tuner.js')
  const out = await writeSettings({ immediateMinTokens: 120, immediateMinSavedRatio: 0.3, preview: false, previewMaxTokens: 650 })
  assert.equal(out.ok, true, out.reason)
  const text = readFileSync(file, 'utf8')
  assert.match(text, /immediateMinTokens: 120/)
  assert.match(text, /immediateMinSavedRatio: 0\.3/)
  assert.match(text, /preview: false/)
  assert.match(text, /previewMaxTokens: 650/)
  const back = await readSettings()
  assert.equal(back.values.immediateMinTokens, 120)
  assert.equal(back.values.immediateMinSavedRatio, 0.3)
  assert.equal(back.values.preview, false)
  assert.equal(back.values.previewMaxTokens, 650)

  const html = readFileSync(new URL('../settings.html', import.meta.url), 'utf8')
  for (const id of ['immediateMinTokens', 'immediateMinSavedRatio', 'preview', 'previewMaxTokens']) {
    assert.ok(html.includes(`id="${id}"`), `面板缺少 ${id}`)
  }
  assert.ok(!html.includes('eventModeMinTokens'), '旧整回合一刀门槛不应再出现在面板')
  assert.ok(!html.includes('id="placeholder"'), '旧占位样式不应再出现在面板')
  assert.ok(!html.includes('id="minTokens"'), '旧回合末门槛不应再出现在面板')
})

test('面板只暴露 on/off：settings.html 里不许出现 shadow 档', async () => {
  const { readFileSync } = await import('node:fs')
  const html = readFileSync(new URL('../settings.html', import.meta.url), 'utf8')
  const selects = html.match(/<select[^>]*>[\s\S]*?<\/select>/gu) ?? []
  assert.ok(selects.length >= 1, '至少要有小切模式下拉')
  for (const block of selects) assert.ok(!block.includes('shadow'), `面板下拉里不许有 shadow：${block.slice(0, 80)}`)
})

test('客户端只注册侧栏一格「dsh-compack-carp」，会话标签栏不再有压缩格', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // 2026-12-10（主人定，照溯）：面板挂侧栏 sidebar.panellist，内容挂 main 槽（key 与 id 相同）。
  assert.match(src, /name: 'sidebar\.panellist'/, '侧栏图标要注册')
  assert.match(src, /id: PANEL_ID|id: 'jiyu-tuner'/, '面板 id 要有')
  assert.match(src, /name: 'main'/, '内容要挂 main 槽')
  assert.ok(!src.includes('conversation.view'), '不再挂会话视图标签栏')
  assert.ok(!src.includes("'jiyu-inspect'"), '压缩那一格不许再注册')
  assert.ok(!src.includes("'jiyu-settings'"), '旧的标签栏 id 已经不用了')
})

test('entry 名必须是裸包名，否则客户端永远不加载', async () => {
  const { readFileSync } = await import('node:fs')
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const block = patch.slice(patch.indexOf('- id: jiyu-view'))
  assert.match(block, /name: 'dsh-compack-carp'\n/, 'jiyu-view 的 name 必须是 dsh-compack-carp')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['.'], './view.js', 'exports["."] 必须指向宿主半 view.js')
  assert.equal(pkg.dsh.client.platform, 'web')
})
