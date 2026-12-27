/**
 * 取回工具层测试：注册形状、调用、无会话时的兜底。
 * 用假 ctx / 假 session，不碰真实日志。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerRecallTools } from '../lib/recall.js'
import { saveToolOutput } from '../lib/tool-archive.js'

const userEvent = (seq, text) => ({ seq, type: 'user/message', data: { content: [{ type: 'text', text }] } })

/** 造一个最小 ctx 和 session。 */
function setup(events = []) {
  const defs = []
  const ctx = {
    tools: {
      register(definition) {
        defs.push(definition)
      },
    },
    effect(fn) {
      fn()
    },
  }
  const exec = {
    session: {
      snapshotEvents: () => events,
    },
  }
  return { ctx, defs, exec }
}

test('注册：四个工具都挂上', () => {
  const { ctx, defs } = setup()
  assert.equal(registerRecallTools(ctx), 4)
  assert.deepEqual(defs.map((def) => def.name), ['jiyu_search', 'jiyu_recall', 'jiyu_blocks', 'jiyu_find'])
})

test('注册：没有 tools 服务时返回 0，不抛', () => {
  assert.equal(registerRecallTools({}), 0)
  assert.equal(registerRecallTools(null), 0)
})

test('注册形状：每个工具都有 output.schema 和 render', () => {
  const { ctx, defs } = setup()
  registerRecallTools(ctx)
  for (const def of defs) {
    assert.equal(def.output.schema.type, 'object')
    assert.equal(typeof def.output.render, 'function')
  }
})

test('jiyu_recall：按区间取回正文', async () => {
  const { ctx, defs, exec } = setup([userEvent(10, '风扇阈值改到 3558'), userEvent(11, 'EC 有停转期')])
  registerRecallTools(ctx)
  const tool = defs.find((def) => def.name === 'jiyu_recall')
  const result = await tool.execute({ from: 10, to: 11 }, exec)
  assert.match(result.text, /3558/)
  assert.match(result.text, /EC 有停转期/)
})

test('jiyu_recall：区间外说明没有正文', async () => {
  const { ctx, defs, exec } = setup([userEvent(10, '有内容')])
  registerRecallTools(ctx)
  const tool = defs.find((def) => def.name === 'jiyu_recall')
  const result = await tool.execute({ from: 50, to: 60 }, exec)
  assert.match(result.text, /没有可读的正文/)
})

test('jiyu_search：命中给 seq', async () => {
  const { ctx, defs, exec } = setup([userEvent(10, '风扇阈值 3558'), userEvent(11, '别的内容')])
  registerRecallTools(ctx)
  const tool = defs.find((def) => def.name === 'jiyu_search')
  const result = await tool.execute({ query: '风扇' }, exec)
  assert.match(result.text, /seq 10/)
})

test('jiyu_search：没命中给提示', async () => {
  const { ctx, defs, exec } = setup([userEvent(10, '风扇')])
  registerRecallTools(ctx)
  const tool = defs.find((def) => def.name === 'jiyu_search')
  const result = await tool.execute({ query: '完全不存在' }, exec)
  assert.match(result.text, /没搜到/)
})

test('jiyu_recall：按 id 取回磁盘归档的工具输出并支持分页', async () => {
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-archive-recall-'))
  try {
    const raw = `ARCHIVE-RAW-START ${'Z'.repeat(7000)} ARCHIVE-RAW-END`
    const saved = saveToolOutput({ sessionId: 'archive-session', text: raw })
    assert.ok(saved?.id)
    const { ctx, defs, exec } = setup()
    exec.session.id = 'archive-session'
    registerRecallTools(ctx)
    const tool = defs.find((def) => def.name === 'jiyu_recall')
    const first = await tool.execute({ id: saved.id }, exec)
    assert.match(first.text, /ARCHIVE-RAW-START/)
    assert.match(first.text, /还有更多：offset=/)
    const nextOffset = Number(/offset=(\d+)/.exec(first.text)?.[1])
    const second = await tool.execute({ id: saved.id, offset: nextOffset, maxChars: 20000 }, exec)
    assert.match(second.text, /ARCHIVE-RAW-END/)
    const missing = await tool.execute({ id: 't-missing' }, exec)
    assert.match(missing.text, /找不到已归档的工具输出/)
  } finally {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})

test('jiyu_recall：按 id + query 在归档内检索命中位置，再按 offset 读取片段', async () => {
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'jiyu-archive-search-'))
  try {
    const raw = `line one\nERROR alpha ${'x'.repeat(1200)}\nline three\nerror beta\nEND`
    const saved = saveToolOutput({ sessionId: 'search-session', text: raw })
    assert.ok(saved?.id)
    const { ctx, defs, exec } = setup()
    exec.session.id = 'search-session'
    registerRecallTools(ctx)
    const tool = defs.find((def) => def.name === 'jiyu_recall')

    const found = await tool.execute({ id: saved.id, query: 'error' }, exec)
    assert.match(found.text, /命中 2 处/)
    assert.match(found.text, /offset=\d+ · 行 2：.*ERROR alpha/)
    assert.match(found.text, /offset=\d+ · 行 4：.*error beta/)
    const firstOffset = Number(/offset=(\d+)/.exec(found.text)?.[1])
    assert.equal(raw.slice(firstOffset, firstOffset + 11), 'ERROR alpha')

    const page = await tool.execute({ id: saved.id, offset: firstOffset, maxChars: 200 }, exec)
    assert.match(page.text, /ERROR alpha/)

    const limited = await tool.execute({ id: saved.id, query: 'error', maxHits: 1 }, exec)
    assert.match(limited.text, /命中 2 处（显示前 1 处）/)
    assert.doesNotMatch(limited.text, /error beta/)

    const none = await tool.execute({ id: saved.id, query: '完全不存在的词' }, exec)
    assert.match(none.text, /没有找到/)

    const noId = await tool.execute({ query: 'error' }, exec)
    assert.match(noId.text, /需要同时提供 id/)
  } finally {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})

test('没有 session 时返回中文兜底，不抛异常', async () => {
  const { ctx, defs } = setup()
  registerRecallTools(ctx)
  for (const def of defs) {
    const result = await def.execute({ from: 1, to: 2, query: 'x' }, {})
    assert.equal(typeof result.text, 'string')
    assert.ok(result.text.length > 0)
  }
})
