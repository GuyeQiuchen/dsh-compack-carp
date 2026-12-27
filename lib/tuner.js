/**
 * 调参读写：在 profile 的 cordis.patch.yml 里定位 `- id: compaction-jiyu`
 * 那条 config 块，读出来给页面、写回去给引擎。
 *
 * 写回是「按行外科手术」：只替换目标键的值、必要时补上缺的键，
 * 注释和其它不认识的键原样保留。改完重读校验，值不对就放弃落盘。
 */
import { readFile, writeFile, copyFile } from 'node:fs/promises'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
// 默认值只准有一个来源：引擎。面板显示"文件里没写时的值"，必须和引擎真用的一致，
// 否则新用户会看到 1200、压缩却按 700 跑（2026-12-10 溯的报告，实测复现）。
import { resolveConfig } from './engine/base.js'
import { HANDOFF_DEFAULTS } from './handoff.js'
import { TOOL_PRUNE_DEFAULTS } from './tool-prune.js'

const ENTRY_ID = 'compaction-jiyu'
const IND = '  '

/** 页面用的扁平字段 → 配置文件里的路径。 */
const PATHS = {
  thresholdRatio: ['thresholdRatio'],
  retainTurns: ['retainTurns'],
  retainTokens: ['retainTokens'],
  toolPruneMode: ['toolPrune', 'mode'],
  // 2026-12-11（主人定）：小切双模独立开关，不再跟着压缩策略走。
  toolPruneStrategy: ['toolPrune', 'strategy'],
  immediateMinTokens: ['toolPrune', 'immediateMinTokens'],
  immediateMinSavedRatio: ['toolPrune', 'immediateMinSavedRatio'],
  preview: ['toolPrune', 'preview'],
  // 以下旧回合末整批小切字段保留读写兼容，但 settings.html 已不再暴露。
  eventModeMinTokens: ['toolPrune', 'eventModeMinTokens'],
  placeholder: ['toolPrune', 'placeholder'],
  allowMissingExit: ['toolPrune', 'allowMissingExit'],
  minTokens: ['toolPrune', 'minTokens'],
  minTokensRead: ['toolPrune', 'minTokensByTool', 'read'],
  minTokensGrep: ['toolPrune', 'minTokensByTool', 'grep'],
  bashFileReadMinTokens: ['toolPrune', 'bashFileReadMinTokens'],
  protectedCommandsEmpty: ['toolPrune', 'protectedCommands'],
  handoffMode: ['handoff', 'mode'],
  handoffProvider: ['handoff', 'provider'],
  handoffModel: ['handoff', 'model'],
  handoffMaxTokens: ['handoff', 'maxTokens'],
  handoffMinTargetTokens: ['handoff', 'minTargetTokens'],
  // 2026-12-09：三种模式由两个键表达，页面只给一个下拉。
  strategy: ['strategy'],
  blockSummaryMode: ['blockSummary', 'mode'],
  blockSummaryProvider: ['blockSummary', 'provider'],
  blockSummaryModel: ['blockSummary', 'model'],
}

/**
 * profile 的配置文件路径。
 * 溯原版写死 profiles/desktop；这里改成扫描：优先环境变量，其次找含 compaction-jiyu 的那个 profile。
 */
export function configPath() {
  const explicit = String(process.env.JIYU_CONFIG ?? '').trim()
  if (explicit !== '') return explicit
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profilesDir = path.join(home, 'profiles')
  let names = []
  try {
    names = readdirSync(profilesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
  } catch {
    return path.join(profilesDir, 'web', 'cordis.patch.yml')
  }
  // 桌面版实际配置在 profiles/desktop；以前默认优先 web，两个 profile 都有插件时会读错文件。
  const preferred = String(process.env.JIYU_PROFILE ?? (names.includes('desktop') ? 'desktop' : 'web'))
  const ordered = [preferred, ...names.filter((n) => n !== preferred)]
  for (const name of ordered) {
    const file = path.join(profilesDir, name, 'cordis.patch.yml')
    try {
      if (readFileSync(file, 'utf8').includes(`- id: ${ENTRY_ID}`)) return file
    } catch {}
  }
  return path.join(profilesDir, preferred, 'cordis.patch.yml')
}

function lines(text) { return String(text).split('\n') }

/** 找到 entry 的 config 块行号范围。 */
function locate(all) {
  let start = -1
  for (let i = 0; i < all.length; i += 1) {
    if (all[i].trim() === `- id: ${ENTRY_ID}`) { start = i; break }
  }
  if (start < 0) return null
  let cfg = -1
  for (let i = start + 1; i < all.length; i += 1) {
    const raw = all[i]
    if (raw.trim() === '') continue
    const indent = raw.length - raw.trimStart().length
    if (indent <= 2 && raw.trim().startsWith('- id:')) break
    if (raw.trim() === 'config:') { cfg = i; break }
  }
  if (cfg < 0) return { start, cfg: -1, end: -1 }
  const baseIndent = all[cfg].length - all[cfg].trimStart().length
  let end = all.length
  for (let i = cfg + 1; i < all.length; i += 1) {
    const raw = all[i]
    if (raw.trim() === '') continue
    const indent = raw.length - raw.trimStart().length
    if (indent <= baseIndent) { end = i; break }
  }
  return { start, cfg, end, baseIndent }
}

/** 标量解析。 */
function scalar(text) {
  const t = String(text).trim()
  if (t === '[]') return []
  if (t === 'true') return true
  if (t === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/u.test(t)) return Number(t)
  return t.replace(/^['"]|['"]$/gu, '')
}

/** 读 config 块里的键路径 → 值（支持嵌套 map 与 YAML 列表项 `- value`）。 */
function parseBlock(blockLines) {
  const root = {}
  const stack = [{ indent: -1, node: root }]
  for (let i = 0; i < blockLines.length; i += 1) {
    const raw = blockLines[i]
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length
    const body = raw.trim()
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1].node
    if (body.startsWith('- ')) {
      if (Array.isArray(parent)) parent.push(scalar(body.slice(2).trim()))
      continue
    }
    const m = /^([A-Za-z0-9_.]+)\s*:\s*(.*)$/u.exec(body)
    if (m === null) continue
    const [, key, rest] = m
    if (rest === '') {
      let next = null
      for (let j = i + 1; j < blockLines.length; j += 1) {
        const candidate = blockLines[j]
        if (candidate.trim() === '' || candidate.trim().startsWith('#')) continue
        next = candidate
        break
      }
      const nextIndent = next === null ? -1 : next.length - next.trimStart().length
      const isList = next !== null && nextIndent > indent && next.trim().startsWith('- ')
      const child = isList ? [] : {}
      parent[key] = child
      stack.push({ indent, node: child })
      continue
    }
    if (parent !== null && typeof parent === 'object' && !Array.isArray(parent)) parent[key] = scalar(rest)
  }
  return root
}

/** 按路径取值。 */
function pick(obj, keys) {
  let cur = obj
  for (const k of keys) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[k]
  }
  return cur
}

/** 引擎里的默认值：配置文件没写这些键时用它填，界面才不会显示空白。
 *  全部从引擎模块取，别在这里写第二份字面量——2026-12-10 就是这么对不上的：
 *  面板写 1200、引擎用 700；面板 retainTokens 写 16384、引擎用 20480。 */
const ENGINE_DEFAULTS = resolveConfig({})
const perTool = TOOL_PRUNE_DEFAULTS.minTokensByTool ?? {}
const DEFAULTS = {
  thresholdRatio: ENGINE_DEFAULTS.thresholdRatio,
  retainTurns: ENGINE_DEFAULTS.retainTurns,
  retainTokens: ENGINE_DEFAULTS.retainTokens,
  toolPruneMode: TOOL_PRUNE_DEFAULTS.mode,
  immediateMinTokens: TOOL_PRUNE_DEFAULTS.immediateMinTokens,
  immediateMinSavedRatio: TOOL_PRUNE_DEFAULTS.immediateMinSavedRatio,
  preview: TOOL_PRUNE_DEFAULTS.preview,
  eventModeMinTokens: TOOL_PRUNE_DEFAULTS.eventModeMinTokens,
  placeholder: TOOL_PRUNE_DEFAULTS.placeholder,
  allowMissingExit: TOOL_PRUNE_DEFAULTS.allowMissingExit,
  minTokens: TOOL_PRUNE_DEFAULTS.minTokens,
  minTokensRead: perTool.read ?? TOOL_PRUNE_DEFAULTS.minTokens,
  minTokensGrep: perTool.grep ?? TOOL_PRUNE_DEFAULTS.minTokens,
  bashFileReadMinTokens: TOOL_PRUNE_DEFAULTS.bashFileReadMinTokens,
  protectedCommandsEmpty: (TOOL_PRUNE_DEFAULTS.protectedCommands ?? []).length === 0,
  handoffMode: HANDOFF_DEFAULTS.mode,
  handoffMaxTokens: HANDOFF_DEFAULTS.maxTokens,
  handoffMinTargetTokens: HANDOFF_DEFAULTS.minTargetTokens,
  strategy: ENGINE_DEFAULTS.strategy === 'event' ? 'event' : 'legacy',
  blockSummaryMode: 'off',
}

/** 读当前配置（扁平）。 */
export async function readSettings() {
  const file = configPath()
  const text = await readFile(file, 'utf8')
  const all = lines(text)
  const loc = locate(all)
  if (loc === null) return { ok: false, reason: `没找到 ${ENTRY_ID} 这一条`, file }
  const body = loc.cfg < 0 ? [] : all.slice(loc.cfg + 1, loc.end)
  const cfg = parseBlock(body)
  const values = {}
  for (const [flat, keys] of Object.entries(PATHS)) {
    const v = pick(cfg, keys)
    const value = flat === 'protectedCommandsEmpty' ? (Array.isArray(v) ? v.length === 0 : undefined) : v
    values[flat] = value === undefined ? DEFAULTS[flat] : value
  }
  values.mode = modeOf(values.strategy, values.blockSummaryMode)
  // 小切没单独写 strategy 时，引擎实际是"跟压缩策略走"——面板要显示真正生效的那个，
  // 否则会显示 legacy、实际跑 event（2026-12-10 那次面板/引擎对不上就是这类坑）。
  if (values.toolPruneStrategy === undefined || values.toolPruneStrategy === null || values.toolPruneStrategy === '') {
    values.toolPruneStrategy = values.strategy === 'event' ? 'event' : 'legacy'
  }
  return {
    ok: true,
    file,
    values,
    effective: await readEffective(),
    hasToolPrune: cfg.toolPrune !== undefined,
    hasHandoff: cfg.handoff !== undefined,
  }
}

/** 值的 YAML 文本。 */
function yamlOf(flat, v) {
  if (flat === 'protectedCommandsEmpty') return v === true ? '[]' : null
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  if (v === undefined || v === null || v === '') return null
  const s = String(v)
  return /^[A-Za-z0-9._/-]+$/u.test(s) && s !== 'on' && s !== 'off' && s !== 'yes' && s !== 'no'
    ? s
    : JSON.stringify(s)
}

/** protectedCommands 的列表写入文本；false 表示恢复默认保护命令。 */
function protectedCommandsItems(v) {
  if (v === true) return []
  if (v === false) return [...(TOOL_PRUNE_DEFAULTS.protectedCommands ?? [])]
  return null
}

function renderProtectedCommands(items, leaf, indent) {
  if (items.length === 0) return [`${' '.repeat(indent)}${leaf}: []`]
  return [
    `${' '.repeat(indent)}${leaf}:`,
    ...items.map((item) => `${' '.repeat(indent + 2)}- ${yamlOf('', item)}`),
  ]
}

/** 叶子键行连同它的缩进子行范围（用于替换已有列表块）。 */
function leafBlockEnd(all, lineAt, indent) {
  let end = lineAt + 1
  while (end < all.length) {
    const raw = all[end]
    if (raw.trim() === '' || raw.trim().startsWith('#')) { end += 1; continue }
    if (raw.length - raw.trimStart().length <= indent) break
    end += 1
  }
  return end
}

/**
 * 在行的末尾追加一行，缩进按父路径决定。
 * @returns 追加后的行数组。
 */
function appendLine(all, cfgEnd, spaces, text) {
  const next = all.slice()
  next.splice(cfgEnd, 0, ' '.repeat(Math.max(0, spaces)) + text)
  return next
}

/**
 * 找到某路径所在行的下标；父块不存在返回 { missingParent }。
 */
function findPath(all, cfg, parentKeys, startIndent) {
  let scopeStart = cfg + 1
  let scopeEnd = all.length
  let indent = startIndent
  let found = -1
  for (const key of parentKeys) {
    found = -1
    for (let i = scopeStart; i < scopeEnd; i += 1) {
      const raw = all[i]
      if (raw.trim() === '' || raw.trim().startsWith('#')) continue
      const ind = raw.length - raw.trimStart().length
      if (ind !== indent) continue
      if (raw.trim() === `${key}:`) { found = i; break }
    }
    if (found < 0) return { missingParent: key, insertIndent: indent, scopeEnd }
    let end = scopeEnd
    for (let i = found + 1; i < scopeEnd; i += 1) {
      const raw = all[i]
      if (raw.trim() === '') continue
      const ind = raw.length - raw.trimStart().length
      if (ind <= indent) { end = i; break }
    }
    scopeStart = found + 1
    scopeEnd = end
    indent += 2
  }
  return { scopeStart, scopeEnd, indent, found }
}

/** 写回：逐键就地修改，保留注释与未知键。 */
export async function writeSettings(input) {
  const values = { ...input }
  // 页面只传 mode；这里翻成 strategy + blockSummary.mode 两个键。
  if (typeof values.mode === 'string' && values.mode !== '') {
    const picked = MODES[values.mode]
    if (picked === undefined) return { ok: false, reason: `未知模式 ${values.mode}` }
    values.strategy = picked.strategy
    values.blockSummaryMode = picked.blockSummary
    // 调模型模式必须知道调谁：blockSummary 没单独配就跟 handoff 走，两处都空就拒绝写。
    if (picked.blockSummary === 'on') {
      const provider = String(values.blockSummaryProvider ?? '').trim() || String(values.handoffProvider ?? '').trim()
      const model = String(values.blockSummaryModel ?? '').trim() || String(values.handoffModel ?? '').trim()
      if (provider === '' || model === '') {
        return { ok: false, reason: '调模型模式需要 provider/model：先填 H 卡片那两格，或在块摘要里单独填' }
      }
    }
  }
  delete values.mode
  const file = configPath()
  const text = await readFile(file, 'utf8')
  let all = lines(text)
  const loc0 = locate(all)
  if (loc0 === null || loc0.cfg < 0) return { ok: false, reason: `没找到 ${ENTRY_ID} 或它的 config 块` }

  for (const [flat, keys] of Object.entries(PATHS)) {
    const raw = values[flat]
    const protectedItems = flat === 'protectedCommandsEmpty' ? protectedCommandsItems(raw) : null
    if (flat === 'protectedCommandsEmpty' && protectedItems === null) continue
    const rendered = yamlOf(flat, raw)
    if (rendered === null && protectedItems === null) continue
    const loc = locate(all)
    if (loc === null || loc.cfg < 0) return { ok: false, reason: '定位失败' }
    const leaf = keys[keys.length - 1]
    const parents = keys.slice(0, -1)
    const found = findPath(all, loc.cfg, parents, loc.baseIndent + 2)
    if (found.missingParent !== undefined) {
      // 父块缺失：在 config 块末尾补一层（本文件里最多两层，直接补齐）
      const need = parents.slice(parents.indexOf(found.missingParent))
      let cursor = locate(all).end
      while (cursor - 1 > loc.cfg && all[cursor - 1].trim() === '') cursor -= 1
      let indent = found.insertIndent
      for (const key of need) {
        all = appendLine(all, cursor, indent, `${key}:`)
        cursor += 1
        indent += 2
      }
      if (protectedItems !== null) {
        const rows = renderProtectedCommands(protectedItems, leaf, indent)
        for (const lineToAdd of rows) {
          all = appendLine(all, cursor, 0, lineToAdd)
          cursor += 1
        }
      } else {
        all = appendLine(all, cursor, indent, `${leaf}: ${rendered}`)
      }
      continue
    }
    // 在父块范围内找叶子键
    let leafLine = -1
    for (let i = found.scopeStart; i < found.scopeEnd; i += 1) {
      const line = all[i]
      if (line.trim() === '' || line.trim().startsWith('#')) continue
      const ind = line.length - line.trimStart().length
      if (ind !== found.indent) continue
      if (line.trim().startsWith(`${leaf}:`)) { leafLine = i; break }
    }
    if (leafLine >= 0) {
      const ind = all[leafLine].length - all[leafLine].trimStart().length
      const linesToPut = protectedItems !== null
        ? renderProtectedCommands(protectedItems, leaf, ind)
        : [`${' '.repeat(ind)}${leaf}: ${rendered}`]
      const end = protectedItems !== null ? leafBlockEnd(all, leafLine, ind) : leafLine + 1
      all = [...all.slice(0, leafLine), ...linesToPut, ...all.slice(end)]
    } else {
      let cursor = found.scopeEnd
      if (protectedItems !== null) {
        const rows = renderProtectedCommands(protectedItems, leaf, found.indent)
        for (const lineToAdd of rows) {
          all = appendLine(all, cursor, 0, lineToAdd)
          cursor += 1
        }
      } else {
        all = appendLine(all, cursor, found.indent, `${leaf}: ${rendered}`)
      }
    }
  }

  const next = all.join('\n')
  if (process.env.TUNER_DEBUG) {
    const dbg = path.join(os.tmpdir(), 'tuner-debug.yml')
    await writeFile(dbg, next, 'utf8')
  }
  // 校验：目标键的值必须写对；原有键一个不少
  const beforeLoc = locate(lines(text))
  const afterLoc = locate(lines(next))
  if (afterLoc === null || afterLoc.cfg < 0) return { ok: false, reason: '写回后解析不到 config 块，已放弃' }
  const before = parseBlock(lines(text).slice(beforeLoc.cfg + 1, beforeLoc.end))
  const after = parseBlock(lines(next).slice(afterLoc.cfg + 1, afterLoc.end))
  const flat = (obj, prefix = '') => {
    const out = []
    for (const [k, v] of Object.entries(obj)) {
      const p = prefix === '' ? k : `${prefix}.${k}`
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) out.push(...flat(v, p))
      else out.push(p)
    }
    return out
  }
  const protectedTouched = protectedCommandsItems(values.protectedCommandsEmpty) !== null
  const beforeKeys = new Set(flat(before))
  const afterKeys = new Set(flat(after))
  for (const k of beforeKeys) {
    if (protectedTouched && k.startsWith('toolPrune.protectedCommands.')) continue
    if (!afterKeys.has(k)) return { ok: false, reason: `写回后丢了键 ${k}，已放弃` }
  }
  for (const [f, keys] of Object.entries(PATHS)) {
    let expect
    if (f === 'protectedCommandsEmpty') {
      expect = protectedCommandsItems(values[f])
      if (expect === null) continue
    } else {
      const want = yamlOf(f, values[f])
      if (want === null) continue
      expect = values[f]
    }
    const got = pick(after, keys)
    if (JSON.stringify(got) !== JSON.stringify(expect)) {
      return { ok: false, reason: `写回后 ${f} 对不上（期望 ${JSON.stringify(expect)}，实际 ${JSON.stringify(got)}），已放弃` }
    }
  }

  const stamp = new Date().toISOString().replace(/[-:]/gu, '').slice(0, 15)
  await copyFile(file, `${file}.bak-tuner-${stamp}`)
  await writeFile(file, next, 'utf8')
  return { ok: true, file, backup: `${file}.bak-tuner-${stamp}` }
}

/**
 * 三种模式 ⇄ 两个键。
 * 页面只暴露一个下拉，避免出现 "event + blockSummary.on 但没配模型" 这种半开状态。
 */
export const MODES = {
  window: { strategy: 'legacy', blockSummary: 'off', label: '小窗口优先（旧策略）' },
  rules: { strategy: 'event', blockSummary: 'off', label: '长记忆优先（不用模型）' },
  model: { strategy: 'event', blockSummary: 'on', label: '长记忆优先（用模型）' },
}

/** 从两个键反推模式。 */
export function modeOf(strategy, blockSummaryMode) {
  if (strategy === 'event') return blockSummaryMode === 'on' ? 'model' : 'rules'
  return 'window'
}

/** 可选：把"当前生效值"从最近一份报告里读出来，页面能看出重启有没有生效。 */
export async function readEffective() {
  try {
    const { reportDir } = await import('./report.js')
    const raw = await readFile(path.join(reportDir(), 'last-report.json'), 'utf8')
    const list = JSON.parse(raw)
    const report = Array.isArray(list) ? list[0] : list
    return {
      at: report?.at ?? null,
      strategy: report?.strategy ?? null,
      cards: report?.cards ?? null,
      shares: report?.blockSummary?.shares ?? null,
      blockSummaryStatus: report?.blockSummary?.status ?? null,
      // 这几项让"改了有没有生效"一眼能看：切了多少、降了几级、近段用了几成。
      before: report?.before ?? null,
      after: report?.after ?? null,
      ratio: report?.ratio ?? null,
      demotions: report?.demotions ?? null,
      filteredToolResults: report?.filteredToolResults ?? null,
      tierTokens: report?.summary?.tierTokens ?? null,
    }
  } catch {
    return null
  }
}
