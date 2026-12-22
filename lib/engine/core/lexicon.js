/**
 * 新引擎 · 词表数据装载（clean-room rewrite）
 *
 * JSON 数据与代码分家：停用词、边界字、失败短语、提示文案都放 data/lexicon.json。
 * 读不到时退回一组最小空表，保证投影本身不抛错。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

let loaded = null

export function getLexicon() {
  if (loaded !== null) return loaded
  try {
    const file = path.join(import.meta.dirname, 'data', 'lexicon.json')
    loaded = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    loaded = { boundaryChars: '', topicStop: [], enStop: [], failureTypes: [], failurePhrases: [], messages: {} }
  }
  return loaded
}

/** 把模板里的 {name} 换成实际值。 */
export function fillTemplate(template, values) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (whole, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : whole)
}