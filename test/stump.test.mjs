/**
 * 界桩：掉出内容的块不再逐块留指针，只保留一条会继承的 seq 范围。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { projectRegion, parseCarriedBlocks } from '../lib/linear.js'

const estimate = (text) => String(text ?? '').length

function makeSession(farCount) {
  const blocks = []
  const entries = []
  let seq = 100
  for (let i = 0; i < farCount; i += 1) {
    blocks.push({ startSeq: seq, endSeq: seq + 40, title: `旧块${i}`, quotes: [], ending: '', tools: [], time: null })
    entries.push({ seq, text: 'x'.repeat(300), kind: 'text' })
    seq += 40
  }
  for (let i = 0; i < 3; i += 1) {
    blocks.push({ startSeq: seq, endSeq: seq + 40, title: `近段${i}`, quotes: ['当前进行中的收尾工作'], ending: '', tools: [], time: null })
    entries.push({ seq, text: 'n'.repeat(300), kind: 'text' })
    seq += 40
  }
  return { blocks, entries }
}

test('被挤掉的块只有一个界桩，没有逐块指针', () => {
  const { blocks, entries } = makeSession(6)
  for (const block of blocks.slice(0, 6)) block.carried = 2
  const out = projectRegion({ entries, blocks, targetTokens: 300, estimate })
  const boundaries = out.entries.filter((entry) => String(entry.text).includes('【界桩】'))
  assert.equal(boundaries.length, 1, '只能有一条界桩')
  assert.match(boundaries[0].text, /^\[块 seq 100-\d+\] 【界桩】/)
  const pointers = out.entries.filter((entry) => /^\[块 seq \d+-\d+\] 原文按 seq 取回$/.test(String(entry.text)))
  assert.equal(pointers.length, 0, '界桩之外不该再有逐块指针')
  assert.equal(out.carriedLines.filter((line) => line.includes('【界桩】')).length, 1)
})

test('界桩能从上一份检查点解析回来', () => {
  const parsed = parseCarriedBlocks('[块 seq 1-299] 【界桩】旧内容已折，原文按 seq 取回')
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].boundary, true)
  assert.equal(parsed[0].startSeq, 1)
  assert.equal(parsed[0].endSeq, 300)
})

test('旧检查点的逐块指针迁移成一条界桩，后面的零散指针直接消失', () => {
  const text = [
    '[块 更早的 43 块只在日志：seq < 1，用 jiyu_recall 取回]',
    '[块 seq 10-20] 「旧」 词：旧',
    '[块 seq 30-40] 原文按 seq 取回',
    '[块 seq 50-60] 原文按 seq 取回',
    '[块 seq 100-110] 「保留」 词：保留',
    '[块 seq 3030-3040] 原文按 seq 取回',
    '[块 seq 3050-3060] 「新」 词：新',
  ].join('\n\n')
  const parsed = parseCarriedBlocks(text, { titleChars: 40 })
  const boundary = parsed.find((block) => block.boundary === true)
  assert.ok(boundary, '应生成一条界桩')
  assert.equal(boundary.startSeq, 1)
  assert.equal(boundary.endSeq, 61, '界桩覆盖到最后一个连续指针的末尾')
  assert.deepEqual(
    parsed.filter((block) => block.boundary !== true).map((block) => block.startSeq),
    [100, 3050],
    '第一个保留块之前的旧关键词被吸收，后面的保留块和零散指针处理正确',
  )
  assert.equal(parsed.filter((block) => block.boundary === true).length, 1)
})

test('旧指针中间夹着旧摘要也一起折进界桩，后面的零散指针不再生界桩', () => {
  const text = [
    '[块 更早的 43 块只在日志：seq < 1，用 jiyu_recall 取回]',
    '[块 seq 10-20] 「旧」 词：旧',
    '[块 seq 30-40] 原文按 seq 取回',
    '[块 seq 50-60] 「旧摘要」 词：摘要',
    '[块 seq 70-80] 原文按 seq 取回',
    '[块 seq 100-110] 「保留」 词：保留',
    '[块 seq 3030-3040] 原文按 seq 取回',
  ].join('\n\n')
  const parsed = parseCarriedBlocks(text, { titleChars: 40 })
  const boundary = parsed.find((block) => block.boundary === true)
  assert.ok(boundary)
  assert.equal(boundary.endSeq, 81, '第一段指针到 80 为止')
  assert.deepEqual(
    parsed.filter((block) => block.boundary !== true).map((block) => block.startSeq),
    [100],
    '夹在旧指针里的旧摘要并入界桩，保留块和后面的零散指针不参与前沿',
  )
})

test('新界桩存在时不再迁移旧指针，避免把中间内容一起吸进去', () => {
  const text = [
    '[块 seq 1-50] 【界桩】旧内容已折，原文按 seq 取回',
    '[块 seq 100-110] 「保留」 词：保留',
    '[块 seq 200-210] 原文按 seq 取回',
  ].join('\n\n')
  const parsed = parseCarriedBlocks(text, { titleChars: 40 })
  const boundary = parsed.find((block) => block.boundary === true)
  assert.ok(boundary)
  assert.equal(boundary.endSeq, 51)
  assert.deepEqual(
    parsed.filter((block) => block.boundary !== true).map((block) => block.startSeq),
    [100],
  )
})

test('旧界桩到下一轮仍然只有一条，不被重新拆成指针', () => {
  const first = makeSession(6)
  for (const block of first.blocks.slice(0, 6)) block.carried = 2
  const firstOut = projectRegion({ entries: first.entries, blocks: first.blocks, targetTokens: 300, estimate })
  const carriedBoundary = parseCarriedBlocks(firstOut.carriedLines.join('\n\n')).find((block) => block.boundary === true)
  assert.ok(carriedBoundary, '第一轮界桩应进入 carriedLines')

  const freshBlocks = []
  const freshEntries = []
  let seq = 1000
  for (let i = 0; i < 3; i += 1) {
    freshBlocks.push({ startSeq: seq, endSeq: seq + 40, title: `新段${i}`, quotes: ['当前进行中的收尾工作'], ending: '', tools: [], time: null })
    freshEntries.push({ seq, text: 'n'.repeat(300), kind: 'text' })
    seq += 40
  }
  const second = projectRegion({
    blocks: [carriedBoundary, ...freshBlocks],
    entries: freshEntries,
    targetTokens: 300,
    estimate,
  })
  const boundaries = second.entries.filter((entry) => String(entry.text).includes('【界桩】'))
  assert.equal(boundaries.length, 1, '下一轮也只能有一条界桩')
  assert.ok(boundaries[0].text.includes(`seq ${carriedBoundary.startSeq}-`))
  assert.equal(second.carriedLines.filter((line) => line.includes('【界桩】')).length, 1)
})
