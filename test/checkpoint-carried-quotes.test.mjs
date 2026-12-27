/**
 * 回归：关键词被再次继承时，projector 会沿用小切原行，而不是重新调用 keywordLine。
 * 这条路径也必须剥掉旧检查点里已叠出的引号，且连续继承两轮不能重新长回来。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCarriedBlocks } from '../lib/linear.js'
import { carriedLineOf } from '../lib/engine/core/blocks.js'

test('再次继承关键词时沿用的旧原行也只留一层引号', () => {
  const cases = [
    ['[块 seq 107472-107474] 「「「「「「「「主要是他这种加…', '主要是他这种加…', '[块 seq 107472-107474] 「主要是他这种加…'],
    ['[块 seq 7-8] 「「「到底怎么说」 词：a', '到底怎么说', '[块 seq 7-8] 「到底怎么说」 词：a'],
  ]
  for (const [line, title, rendered] of cases) {
    const [block] = parseCarriedBlocks(line)
    assert.equal(block.carried, 2)
    assert.equal(block.title, title)
    assert.equal(carriedLineOf(block), rendered)
    const [again] = parseCarriedBlocks(rendered)
    assert.equal(carriedLineOf(again), rendered)
  }
})

test('不带引号的事实行原样继承', () => {
  const line = '[块 seq 1-2] · 旧事实'
  const [block] = parseCarriedBlocks(line)
  assert.equal(carriedLineOf(block), line)
})
