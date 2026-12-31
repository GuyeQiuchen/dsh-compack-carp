/**
 * 上下文目录：检查点头部的一张确定性「地图」。
 *
 * 不调用模型，只把这次投影后仍留在上下文里的段落、档位和当前任务标出来，
 * 让模型不用先 jiyu_blocks / jiyu_inspect 就知道有哪些 seq 区间可查。
 * 目录本身不参与投影、不参与分档；它只是检查点最前面的一条普通条目。
 */
import { estimateEntryTokens } from './compiler/tokens.js'

export const CONTEXT_DIRECTORY_DEFAULTS = {
  mode: 'on',
  maxRows: 10,
  maxTokens: 320,
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function positiveIntOr(value, fallback) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.max(1, Math.floor(parsed))
}

/** 容错解析目录配置；只有显式 mode=off 才关闭。 */
export function normalizeDirectoryConfig(value = {}) {
  if (value === false) return { ...CONTEXT_DIRECTORY_DEFAULTS, mode: 'off' }
  const source = value === true ? {} : asObject(value)
  const rawMode = String(source.mode ?? CONTEXT_DIRECTORY_DEFAULTS.mode).trim().toLowerCase()
  return {
    mode: rawMode === 'off' ? 'off' : 'on',
    maxRows: positiveIntOr(source.maxRows, CONTEXT_DIRECTORY_DEFAULTS.maxRows),
    maxTokens: positiveIntOr(source.maxTokens, CONTEXT_DIRECTORY_DEFAULTS.maxTokens),
  }
}

function crop(text, max = 26) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  return chars.length <= max ? flat : `${chars.slice(0, max).join('')}…`
}

function blockGist(blocks, start, end) {
  let hit = null
  for (const block of blocks) {
    const from = Number(block?.startSeq)
    const to = Number(block?.endSeq)
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue
    if (from === start || (from <= start && to > start)) {
      hit = block
      break
    }
  }
  if (hit === null) return ''
  const raw = hit.title || (Array.isArray(hit.quotes) ? hit.quotes[0] : '') || hit.summary || hit.opening || hit.ending || ''
  return crop(raw)
}

function tierLabel(tier) {
  if (tier?.reason === 'boundary') return '界桩'
  if (Number(tier?.tier) === 0) return '原文'
  if (Number(tier?.tier) === 1) return '事实行'
  if (Number(tier?.tier) === 2) return '关键词'
  return '其他'
}

function renderDirectory(rows, omitted, activeFromSeq) {
  if (rows.length === 0) return ''
  const first = rows[0]
  const last = rows[rows.length - 1]
  const activeNote = activeFromSeq === null ? '' : ` · 当前任务自 seq ${activeFromSeq}`
  const lines = [`[上下文目录] 共 ${rows.length} 段 · seq ${first.start}-${last.end}${activeNote}`]
  for (const row of rows) {
    const gist = row.label === '界桩' ? '' : row.gist
    lines.push(`- seq ${row.start}-${row.end} · ${row.active ? `${row.label}/当前任务` : row.label}${gist === '' ? '' : ` · ${gist}`}`)
  }
  if (omitted > 0) lines.push(`… 省略 ${omitted} 段`)
  lines.push(`原文：jiyu_recall from=${first.start} to=${last.end} · 找块：jiyu_find`)
  return lines.join('\n')
}

/**
 * 从投影结果和块列表生成目录文本。
 *
 * @param input - `{ blocks, stats, activeFromSeq, config, meter }`
 * @returns `{ text, rows, tokens }`
 */
export function buildContextDirectory(input = {}) {
  const cfg = normalizeDirectoryConfig(input?.config ?? {})
  if (cfg.mode === 'off') return { text: '', rows: [], tokens: 0 }
  const measure = typeof input?.meter === 'function' ? input.meter : estimateEntryTokens
  const blocks = Array.isArray(input?.blocks) ? input.blocks : []
  const stats = asObject(input?.stats)
  // Number(null) === 0：关闭当前任务保护时 activeFromSeq 为 null，不能把 null 当成 seq 0。
  const rawActive = input?.activeFromSeq
  const activeNumber = rawActive === null || rawActive === undefined || rawActive === '' || typeof rawActive === 'boolean'
    ? Number.NaN
    : Number(rawActive)
  const activeFromSeq = Number.isFinite(activeNumber) ? activeNumber : null

  const map = new Map()
  const addRow = (startInput, endInput, label) => {
    const start = Number(startInput)
    const end = Number(endInput)
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return
    const key = `${start}-${end}`
    const active = activeFromSeq !== null && end >= activeFromSeq
    const candidate = { start, end, label, active, gist: blockGist(blocks, start, end) }
    const prev = map.get(key)
    if (prev === undefined || (candidate.active && !prev.active) || (label === '原文' && prev.label !== '原文' && prev.active === candidate.active)) {
      map.set(key, candidate)
    }
  }

  for (const tier of Array.isArray(stats.tiers) ? stats.tiers : []) {
    addRow(tier?.start, tier?.end, tierLabel(tier))
  }
  for (const range of Array.isArray(stats.nearRawBlocks) ? stats.nearRawBlocks : []) {
    addRow(range?.start, range?.end, '原文')
  }
  // 当前任务块即使因为空条目没出现在 nearRawBlocks 里，也要在目录里标出来。
  if (activeFromSeq !== null) {
    for (const block of blocks) {
      const start = Number(block?.startSeq)
      const end = Number(block?.endSeq) - 1
      if (!Number.isInteger(start) || !Number.isInteger(end) || end < activeFromSeq) continue
      if ([...map.values()].some((row) => row.start <= start && row.end >= end)) continue
      addRow(start, end, '原文')
    }
  }

  let rows = [...map.values()].sort((a, b) => a.start - b.start || a.end - b.end)
  if (rows.length === 0) return { text: '', rows: [], tokens: 0 }

  let omitted = 0
  if (rows.length > cfg.maxRows) {
    const boundaryIndex = rows.findIndex((row) => row.label === '界桩')
    const anchor = rows[boundaryIndex >= 0 ? boundaryIndex : 0]
    const keepTail = Math.max(0, cfg.maxRows - 1)
    const rest = keepTail === 0 ? [] : rows.filter((row) => row !== anchor).slice(-keepTail)
    omitted = rows.length - 1 - rest.length
    rows = [anchor, ...rest].sort((a, b) => a.start - b.start || a.end - b.end)
  }

  let text = renderDirectory(rows, omitted, activeFromSeq)
  let tokens = measure(text)
  while (rows.length > 1 && tokens > cfg.maxTokens) {
    let dropAt = rows.findIndex((row) => row.label !== '界桩' && !row.active)
    if (dropAt < 0) dropAt = 0
    rows.splice(dropAt, 1)
    omitted += 1
    text = renderDirectory(rows, omitted, activeFromSeq)
    tokens = measure(text)
  }
  return { text, rows, tokens }
}