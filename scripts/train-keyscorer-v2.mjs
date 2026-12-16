import { readFileSync } from 'node:fs'
import { segmentChinese, chineseKeywords } from '/root/.dsh/profiles/web/local-packages/dsh-compack-carp/lib/segment.js'
import { ranks } from '/root/.dsh/profiles/web/local-packages/dsh-compack-carp/scripts/keyscore-features.mjs'
const rankTable = ranks()
const rows = readFileSync('/tmp/keyword-dataset.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const H = 3

// 文档频率：这个词在多少块里出现过（区分度）
const df = new Map()
const perRowWords = rows.map((row) => {
  const words = segmentChinese(String(row.text ?? '')).words
  const set = new Set(words.filter((w) => Array.from(w).length >= 2))
  for (const w of set) df.set(w, (df.get(w) ?? 0) + 1)
  return words
})
const N = rows.length

function feats(row, words, word, stat) {
  const userWords = segmentChinese(String(row.userText ?? '')).words
  const userCount = userWords.filter((w) => w === word).length
  return [
    1,
    userCount > 0 ? 1 : 0,
    Math.log1p(stat.count),
    Math.log10((rankTable.get(word) ?? 1e6) + 10),
    Array.from(word).length,
    stat.first,
    /[0-9A-Za-z]/.test(word) ? 1 : 0,
    Math.log(N / Math.max(1, df.get(word) ?? 1)),   // idf：越独特越好
    Math.log1p(userCount),
    stat.count / Math.max(1, words.length),
  ]
}
const FEATS = 10

const items = rows.map((row, i) => {
  const words = perRowWords[i]
  const said = new Set()
  for (const q of row.laterQueries.slice(0, H)) for (const w of segmentChinese(q).words) said.add(w)
  const stat = new Map()
  words.forEach((w, index) => { if (Array.from(w).length < 2) return; const h = stat.get(w) ?? { count: 0, first: index / Math.max(1, words.length) }; h.count += 1; stat.set(w, h) })
  return {
    session: row.session,
    row,
    labels: [...stat.entries()].slice(0, 30).map(([w, s]) => ({ word: w, x: feats(row, words, w, s), y: said.has(w) ? 1 : 0 })),
  }
})

const sessions = [...new Set(items.map((i) => i.session))].sort()
const testSessions = new Set(sessions.slice(-Math.ceil(sessions.length * 0.25)))
const train = items.filter((i) => !testSessions.has(i.session)).flatMap((i) => i.labels)
const test = items.filter((i) => testSessions.has(i.session))

const sig = (z) => 1 / (1 + Math.exp(-z))
let w = new Array(FEATS).fill(0)
for (let e = 0; e < 15; e += 1) {
  for (const it of train) {
    const z = it.x.reduce((s, v, i) => s + v * w[i], 0)
    const g = sig(z) - it.y
    for (let i = 0; i < FEATS; i += 1) w[i] -= 0.2 * (g * it.x[i] + 1e-5 * w[i])
  }
}
const modelTop = (g, k) => new Set([...g.labels].sort((a, b) => sig(b.x.reduce((s, v, i) => s + v * w[i], 0)) - sig(a.x.reduce((s, v, i) => s + v * w[i], 0))).slice(0, k).map((i) => i.word))
const baseTop = (g, k) => new Set(chineseKeywords(String(g.row.text ?? ''), k))
function rate(topFn, k) {
  let hit = 0, total = 0
  for (const g of test) { if (!g.labels.some((l) => l.y === 1)) continue; total += 1; const top = topFn(g, k); if (g.labels.some((l) => l.y === 1 && top.has(l.word))) hit += 1 }
  return (hit / total)
}
console.log('模型   @1', rate(modelTop, 1).toFixed(3), '@3', rate(modelTop, 3).toFixed(3), '@5', rate(modelTop, 5).toFixed(3))
console.log('现役规则 @1', rate(baseTop, 1).toFixed(3), '@3', rate(baseTop, 3).toFixed(3), '@5', rate(baseTop, 5).toFixed(3))
console.log('权重', w.map((v) => v.toFixed(2)).join(' '))
