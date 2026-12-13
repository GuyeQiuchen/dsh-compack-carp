import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeSummaryConfig, parseSummaries, summaryLine, blockKey, summarizeBlocks, eventShares } from '../lib/block-summary.js'
import { projectRegion, assignBlocks } from '../lib/linear.js'

test('配置：默认 off（2026-12-11 后改：中间事实不调模型），写 on 才开', () => {
  assert.equal(normalizeSummaryConfig({}).mode, 'off')
  assert.equal(normalizeSummaryConfig({ mode: 'on' }).mode, 'on')
  assert.equal(normalizeSummaryConfig({}).groupBlocks, 5, '开模型时默认五合一')
  assert.equal(normalizeSummaryConfig({ mode: 'on' }).mode, 'on')
  assert.equal(normalizeSummaryConfig({ mode: 'on', batch: 999 }).batch, 20)
  assert.equal(normalizeSummaryConfig({ mode: 'on', concurrency: 99 }).concurrency, 6)
})

test('解析：只认 [seq a-b] 形式的行，区间不在本批里的丢掉', () => {
  const text = '[seq 10-12] 预算从 700 改到 1200\n瞎写一行\n[seq 30-31] 否掉压成一行\n[seq 99-100] 不是这批的'
  const got = parseSummaries(text, ['10-12', '30-31'])
  assert.equal(got.size, 2)
  assert.equal(got.get('10-12'), '预算从 700 改到 1200')
  assert.equal(got.get('30-31'), '否掉压成一行')
})

test('渲染：行头带区间，方便取回', () => {
  assert.equal(summaryLine(10, 12, '定了 1200'), '[块 seq 10-12] · 定了 1200')
})

test('关掉时一次模型调用都不发', async () => {
  let called = 0
  const llm = { stream: () => { called += 1; throw new Error('不该被调用') } }
  const out = await summarizeBlocks({ blocks: [{ startSeq: 1, endSeq: 2, text: 'x' }], config: {}, llm })
  assert.equal(called, 0)
  assert.equal(out.status, 'skipped')
})

test('开着时按块写摘要，失败也不抛', async () => {
  const llm = {
    stream: () => (async function* () {
      yield { type: 'text-delta', text: '[seq 1-1] 主人问了 0.35 阈值\n' }
    })(),
  }
  const out = await summarizeBlocks({
    blocks: [{ startSeq: 1, endSeq: 2, text: '主人问阈值 0.35 要不要改' }],
    config: { mode: 'on', provider: 'p', model: 'm' },
    llm,
  })
  assert.equal(out.status, 'generated')
  assert.equal(out.summaries.get('1-1'), '主人问了 0.35 阈值')
})

test('事件行：有摘要就用摘要，没摘要退回标题+收尾', () => {
  const nodes = [
    { seq: 1, role: 'user', text: '把预算改成 1200' },
    { seq: 2, role: 'assistant', text: '改完了' + '细节'.repeat(120) },
    { seq: 3, role: 'user', text: '第二件事' },
    { seq: 4, role: 'assistant', text: '嗯' + '细节'.repeat(120) },
    { seq: 5, role: 'user', text: '第三件事' },
    { seq: 6, role: 'assistant', text: '好' + '细节'.repeat(120) },
  ]
  const estimate = (t) => Math.ceil(Array.from(String(t ?? '')).length / 2)
  // 块区间是 startSeq..endSeq-1：seq 1-2 这一块 → 键 1-2
  const summaries = new Map([[blockKey(1, 2), '预算 700→1200，测试 273 通过']])
  const out = projectRegion({
    entries: nodes.map((n) => ({ seq: n.seq, text: n.text })),
    blocks: assignBlocks(nodes),
    targetTokens: 800,
    estimate,
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.15,
    factCap: 60,
    keywordCap: 24,
    strategy: 'event',
    nearShare: 0.3,
    midShare: 0.4,
    keywordShare: 0.1,
    summaries,
  })
  const lines = out.entries.map((e) => String(e.text)).join('\n')
  assert.match(lines, /\[块 seq 1-2\] · 预算 700→1200，测试 273 通过/)
})

test('降级到关键词层：关键词行用摘要当话题，不再只给标题碎片', () => {
  const nodes = [
    { seq: 1, role: 'user', text: '那个卡片的事' },
    { seq: 2, role: 'assistant', text: '好' + '细节'.repeat(200) },
    { seq: 3, role: 'user', text: '第二件事' },
    { seq: 4, role: 'assistant', text: '嗯' + '细节'.repeat(200) },
  ]
  const blocks = assignBlocks(nodes)
  blocks[0].summary = '卡片降级只改 age，不裁正文；阈值 0.35'
  const out = projectRegion({
    entries: nodes.map((n) => ({ seq: n.seq, text: n.text })),
    blocks,
    targetTokens: 300,
    estimate: (t) => Math.ceil(Array.from(String(t ?? '')).length / 2),
    nearBlocks: 1,
    farWords: 6,
    farShare: 0.15,
    factCap: 60,
    keywordCap: 60,
    strategy: 'event',
    nearShare: 0.05,
    midShare: 0.05,
    keywordShare: 0.6,
    summaries: new Map([['1-2', blocks[0].summary]]),
  })
  const keywordRows = out.entries.filter((e) => /词：|阈值/.test(String(e.text)))
  const joined = keywordRows.map((e) => String(e.text)).join('\n')
  assert.ok(joined.includes('阈值') || joined.includes('卡片降级'), `关键词行应带摘要里的词，实际：${joined}`)
})

test('三档分配：开摘要 69/20/10，没开 79/15/5，显式配置优先', () => {
  const off = eventShares(false, {})
  assert.deepEqual([off.near, off.mid, off.keyword], [0.79, 0.15, 0.05])
  const on = eventShares(true, {})
  assert.deepEqual([on.near, on.mid, on.keyword], [0.69, 0.2, 0.1])
  const custom = eventShares(true, { nearShare: 0.5 })
  assert.deepEqual([custom.near, custom.mid, custom.keyword], [0.5, 0.2, 0.1])
  assert.ok(on.near + on.mid + on.keyword <= 1, '三档之和不能超过 1')
})

test('数字校验：句里的数字必须能在原文里找到', async () => {
  const { numbersMatch, guardSummaries } = await import('../lib/block-summary.js')
  assert.equal(numbersMatch('预算从 700 改到 1,200', '把预算从 700 改到 1200'), true)
  assert.equal(numbersMatch('预算改成 1300', '把预算从 700 改到 1200'), false, '抄错的数字要挡住')
  const rows = [{ from: 1, to: 2, text: '预算从 700 改到 1200' }]
  const got = guardSummaries(new Map([['1-2', '预算 700→1300']]), rows)
  assert.equal(got.kept.size, 0)
  assert.deepEqual(got.rejected, ['1-2'])
})

test('摘要里写错数字时，事件行退回原拼接', async () => {
  const llm = {
    stream: () => (async function* () {
      yield { type: 'text-delta', text: '[seq 1-2] 预算改成 9999\n' }
    })(),
  }
  const out = await summarizeBlocks({
    blocks: [{ startSeq: 1, endSeq: 3, text: '把预算从 700 改到 1200' }],
    config: { mode: 'on', provider: 'p', model: 'm' },
    llm,
  })
  assert.equal(out.summaries.size, 0)
  assert.equal(out.status, 'error')
  assert.equal(out.rejected, 1)
})

test('模型跟随 H：没单独配就用 handoff 那一对，单独配了以它为准', async () => {
  const { resolveModelTarget } = await import('../lib/block-summary.js')
  const h = { provider: 'deepseek-account', model: 'deepseek-flash' }
  assert.deepEqual(resolveModelTarget({}, h), { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.deepEqual(resolveModelTarget({ provider: 'local-ollama', model: 'qwen2.5' }, h), { provider: 'local-ollama', model: 'qwen2.5' })
  assert.deepEqual(resolveModelTarget({ model: 'deepseek-pro' }, h), { provider: 'deepseek-account', model: 'deepseek-pro' })
})

test('继承块不进模型：carried 的一律跳过，只给本轮新块摘要', async () => {
  const seen = []
  const llm = {
    stream: (req) => (async function* () {
      seen.push(req?.messages?.[0]?.content?.[0]?.text ?? '')
      yield { type: 'text-delta', text: '[seq 10-11] 新块写了一句\n' }
    })(),
  }
  const out = await summarizeBlocks({
    blocks: [
      { startSeq: 1, endSeq: 2, text: '[块 seq 1-1] 上一轮已经是事实行', carried: 1 },
      { startSeq: 8, endSeq: 9, text: '[块 seq 8-8] 上一轮已经是关键词', carried: 2 },
      { startSeq: 10, endSeq: 12, text: '本轮刚从原文掉下来的块，内容很长' },
    ],
    config: { mode: 'on', provider: 'p', model: 'm' },
    llm,
  })
  assert.equal(out.status, 'generated')
  assert.equal(out.blocks, 1, '只有一块真的进了模型')
  assert.equal(out.summaries.has('1-1'), false, '继承块不该有摘要')
  assert.equal(out.summaries.has('8-8'), false)
  assert.equal(out.summaries.get('10-11'), '新块写了一句')
  assert.equal(seen.length, 1)
  assert.match(seen[0], /本轮刚从原文掉下来的块/)
  assert.doesNotMatch(seen[0], /上一轮已经是/)
})

test('全是继承块时一次调用都不发', async () => {
  let called = 0
  const llm = { stream: () => { called += 1; throw new Error('不该被调用') } }
  const out = await summarizeBlocks({
    blocks: [{ startSeq: 1, endSeq: 2, text: '[块 seq 1-1] 旧行', carried: 1 }],
    config: { mode: 'on', provider: 'p', model: 'm' },
    llm,
  })
  assert.equal(called, 0)
  assert.equal(out.status, 'skipped')
  assert.equal(out.reason, 'empty')
})

test('独立检查点卡片块也不进模型（它已经是"一行载体"）', async () => {
  let called = 0
  const llm = { stream: () => { called += 1; throw new Error('不该被调用') } }
  const out = await summarizeBlocks({
    blocks: [{ startSeq: 1, endSeq: 30, text: '[本轮操作 · seq 1-30] 命令…', checkpointCard: true }],
    config: { mode: 'on', provider: 'p', model: 'm' },
    llm,
  })
  assert.equal(called, 0)
  assert.equal(out.status, 'skipped')
  assert.equal(out.reason, 'empty')
})
