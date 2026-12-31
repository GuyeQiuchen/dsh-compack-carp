import test from 'node:test'
import assert from 'node:assert/strict'
import { previewText, resolveToolPruneConfig } from '../lib/tool-prune.js'
import { estimateEntryTokens } from '../lib/compiler/tokens.js'

const tok = (text) => Math.ceil(estimateEntryTokens(text))
const candidate = (toolName, text, extra = {}) => ({ toolName, text, archiveId: 't-preview-test', tokens: tok(text), ...extra })
const config = { mode: 'on', strategy: 'legacy' }

test('预览：源码读成用途、声明和签名索引，不再只留头尾和末尾大括号', () => {
  const code = [
    '/**', ' * 示例缓存估算器', ' */', 'import { readFile } from "node:fs"', '',
    'export const LIMIT = 10;', '', 'export class Demo {', '  constructor() {',
    '    this.secret = 1;', '  }', '  run(input: string): string {',
    '    const hidden = "BODY-SECRET";', '    return input;', '  }', '}',
    ...Array.from({ length: 8 }, (_, i) => `// filler ${i} ${'note '.repeat(20)}`), '',
  ]
  const text = `<path>C:\\demo\\demo.ts</path>\n<type>file</type>\n<content>\n${code.map((line, i) => `${i + 1}: ${line}`).join('\n')}\n</content>`
  const out = previewText(candidate('read', text), config)
  assert.match(out, /^\[已卸载\] read · 原 [\d,]+ tokens · 25 行/)
  assert.match(out, /用途：示例缓存估算器/)
  assert.match(out, /L6 export const LIMIT = 10;/)
  assert.match(out, /L8 export class Demo \{/)
  assert.match(out, /L12 run\(input: string\): string \{/)
  assert.match(out, /未展示：函数体、常量原值和注释原文/)
  assert.doesNotMatch(out, /BODY-SECRET|this\.secret|import \{ readFile \}/)
  assert.match(out, /回查：jiyu_recall id=t-preview-test，可加 query=<符号名>/)
  assert.ok(tok(out) < tok(text), '结构化预览必须小于原文')
})

test('预览：grep 保留所有命中行号，只把长行截到开头，不再只给头尾', () => {
  const long = '命中内容-' + 'x'.repeat(220)
  const text = ['Found 4 matches', '', 'C:\\demo\\notes.md', 'Line 1: # 标题', 'Line 20: ## 第二节',
    `Line 35: ${long}`, 'Line 80: 结尾段', ''].join('\n')
  const out = previewText(candidate('grep', text), config)
  assert.match(out, /^\[已卸载\] grep · 原 \d+ tokens · 命中 4 处，位置见下/)
  assert.match(out, /文件：C:\\demo\\notes\.md/)
  for (const line of [1, 20, 35, 80]) assert.match(out, new RegExp(`^L${line} `, 'm'))
  assert.match(out, /x{80}…/)
  assert.doesNotMatch(out, /x{120}/, '长行不应整条进入预览')
  assert.match(out, /未展示：每条长行被截掉的余文/)
  assert.match(out, /query=<关键词>/)
})

test('预览：grep 超出预算时按预算少列，并明确还有多少处未列出', () => {
  const hits = Array.from({ length: 120 }, (_, i) => `Line ${i + 1}: ${'内容'.repeat(120)}`)
  const text = ['Found 120 matches', '', 'C:\\demo\\big.txt', ...hits].join('\n')
  const out = previewText(candidate('grep', text), { ...config, previewMaxTokens: 420 })
  assert.ok(tok(out) <= 420, `预览 ${tok(out)} 应不超过 420`)
  assert.match(out, /未列出：其余 \d+ 处命中/)
  assert.match(out, /query=<关键词>/)
  assert.ok((out.match(/^L\d+ /gm) ?? []).length < 120)
})

test('预览：路径:行片段按文件归并成符号索引，普通语句只计数', () => {
  const lines = [
    'commit deadbeef', 'name : demo', 'version : 1.2.3',
    'a.ts:10: export function alpha(x: number): number {',
    'a.ts:20: export type Options = { retry: number };',
    'a.ts:30: const hidden = compute();',
    'b.ts:5: export class Box {', 'b.ts:9:   run(input: string) {', 'b.ts:12:     this.work(input);',
    'b.ts:18: export const DONE = true;', 'c.ts:1: export interface Shape {', 'c.ts:2:   width: number;',
    'c.ts:3: }', 'c.ts:4: export const empty = () => 0;',
  ]
  const out = previewText(candidate('pwsh', lines.join('\n')), config)
  assert.match(out, /^\[已卸载\] pwsh · 原 [\d,]+ tokens · 11 条路径:行命中，覆盖 3 个文件/)
  assert.match(out, /a\.ts \[3 条\] L10 function alpha · L20 type Options/)
  assert.match(out, /b\.ts \[4 条\].*L5 class Box.*L9 run\(\)/)
  assert.match(out, /未展示：具体实现、参数与上下文/)
  assert.match(out, /query=<符号名或文件名>/)
})

test('预览：JSON 数组留元素数量、字段和首尾样例，不铺开全部正文', () => {
  const value = Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}`, blob: 'z'.repeat(200) }))
  const text = JSON.stringify(value)
  const out = previewText(candidate('read', text), config)
  assert.match(out, /^\[已卸载\] read · 原 [\d,]+ tokens · JSON array\(40\)/)
  assert.match(out, /元素字段：id, name, blob/)
  assert.match(out, /首项：/)
  assert.match(out, /末项：/)
  assert.doesNotMatch(out, /item-20|item-21/)
  assert.equal((out.match(/item-\d+/g) ?? []).length, 2, '只展示首尾各一项，不展开中间元素')
  assert.match(out, /query=<字段名>/)
})

test('预览：普通日志兜底保留头尾，并把被夹在中间的错误行提到显眼位置', () => {
  const lines = ['BEGIN', ...Array.from({ length: 9 }, (_, i) => `line ${i} ${'x'.repeat(60)}`),
    'Error: build failed', 'tail marker', ...Array.from({ length: 5 }, (_, i) => `end ${i}`), 'END']
  const out = previewText(candidate('bash', lines.join('\n'), { exitCode: 1, failed: true }), config)
  assert.match(out, /^\[已卸载\] bash · failed · 原 \d+ tokens · 18 行/)
  assert.match(out, /关键错误：L11 Error: build failed/)
  assert.match(out, /开头：BEGIN/)
  assert.match(out, /结尾：[\s\S]*END/)
  assert.match(out, /未展示：中间 \d+ 行/)
  assert.match(out, /query=<关键词>/)
})

test('预览：通过测试的 fail 0 / errors 0 统计行不算关键错误', () => {
  const lines = ['BEGIN', ...Array.from({ length: 7 }, (_, i) => `case ${i} ok ${'x'.repeat(40)}`),
    'ℹ fail 0', 'ℹ errors 0', 'ℹ pass 199', ...Array.from({ length: 6 }, (_, i) => `end ${i}`), 'END']
  const out = previewText(candidate('pwsh', lines.join('\n'), { exitCode: 0 }), config)
  assert.doesNotMatch(out, /关键错误：/)
  assert.match(out, /未展示：中间 \d+ 行/)
})

test('预览预算有默认和配置入口', () => {
  assert.equal(resolveToolPruneConfig({}).previewMaxTokens, 900)
  assert.equal(resolveToolPruneConfig({ previewMaxTokens: 420 }).previewMaxTokens, 420)
  assert.equal(resolveToolPruneConfig({ previewMaxTokens: 0 }).previewMaxTokens, 900)
})

test('预览：grep 兼容 DSH 截断头 Found N of M matches 和尾部提示，不把提示当文件名', () => {
  const text = [
    'Found 2 of 20 matches', '',
    'C:\\demo\\a.js', 'Line 3: const x = 1', 'Line 9: const y = 2', '',
    '(Full grep result stored at: C:\\tmp\\grep-123.txt)',
  ].join('\n')
  const out = previewText(candidate('grep', text), config)
  assert.match(out, /^\[已卸载\] grep · 原 \d+ tokens · 命中 20 处（原文保留 2 处）/)
  assert.match(out, /文件：C:\\demo\\a\.js/)
  assert.match(out, /^L3 const x = 1$/m)
  assert.match(out, /^L9 const y = 2$/m)
  assert.doesNotMatch(out, /Full grep result|grep-123\.txt/, '尾部提示不是命中内容或文件名')
  assert.match(out, /未展示：命中行的完整上下文/, '没有截断长行时不能误称“长行余文”')
  assert.match(out, /query=<关键词>/)
})

test('预览：previewText 的单条预览预算可被调用方收紧，覆盖全局配置', () => {
  const hits = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: ${'内容'.repeat(80)}`)
  const text = ['Found 30 matches', '', 'C:\\demo\\mid.txt', ...hits].join('\n')
  const out = previewText(candidate('grep', text, { previewMaxTokens: 260 }), { ...config, previewMaxTokens: 900 })
  assert.ok(tok(out) <= 260, `预览 ${tok(out)} 应不超过单条预算 260`)
  assert.match(out, /未列出：其余 \d+ 处命中/)
})

test('预览：源码只给了读取窗口时，头部同时标出本段行数和全文总行数', () => {
  const code = Array.from({ length: 5 }, (_, i) => (i === 0 ? 'export function demo() {' : `  const v${i} = ${i};`))
  const text = `<path>C:\\demo\\window.ts</path>\n<content>\n${code.map((line, i) => `${i + 1}: ${line}`).join('\n')}\n(Showing lines 1-5 of 40. Use offset=6 to continue.)\n</content>`
  const out = previewText(candidate('read', text), config)
  assert.match(out, /^\[已卸载\] read · 原 [\d,]+ tokens · 本段 5 行 \/ 全文 40 行/)
  assert.match(out, /（全文 40 行）/)
})

test('预览：JSON 里的 null 形状显示为 null，不冒充 object(0 keys)', () => {
  const text = JSON.stringify({ name: 'demo', missing: null, items: [null, { id: 1 }] })
  const out = previewText(candidate('read', text), config)
  assert.match(out, /^\[已卸载\] read · 原 [\d,]+ tokens · JSON object\(3 keys\)/)
  assert.match(out, /missing: null/)
  assert.doesNotMatch(out, /missing: object/)
  assert.match(out, /items: array\(2\)/)
})
