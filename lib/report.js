/**
 * 压缩决策报告（可删的小模块）。
 *
 * 解决的问题：压缩完之后，只有一句话「压了多少 token」，看不出每块被怎么处理、为什么。
 * 这里把投影时算好的东西摊开成一张表：哪块保了原文、哪块降成一行事实、哪块只剩关键词，
 * 各自是什么档位。它就是压缩侧的「上下文洞察」——不是看上下文由什么组成，是看引擎怎么切的。
 *
 * 模块化：删掉本文件、index.js 里写报告那两处、tool.js 里的 jiyu_inspect 即可回退。
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** 档位名，给人看。 */
export const TIER_NAMES = {
  0: '原文',
  1: '事实行',
  2: '关键词',
}

/** 分档理由，给人看。 */
export const TIER_REASONS = {
  near: '离得最近',
  work: '动过工具',
  related: '和当前话题沾边',
  time: '按时间距离',
  // 2026-12-06 修（D5）：explainTier 会返回 'handoff'，原来缺这一项导致 reasonName 恒为空。
  handoff: '边界交接',
  // 2026-12-22：event 策略的档位回写会带上这两种理由，原来缺项同样显示为空。
  boundary: '界桩归并',
  'carried-keyword': '继承关键词',
}

/** 留几次压缩的报告。 */
const HISTORY_LIMIT = 10

/** 最多留几个会话的报告文件；更多就按修改时间删最老的，免得目录无限长。 */
const SESSION_FILES_LIMIT = 40

/**
 * 把一个会话 id 变成安全的文件名片段。
 * @param session - 会话 id。
 * @returns 文件名片段。
 */
function safeName(session) {
  return String(session ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 120)
}

/**
 * DSH_HOME（或用户主目录下的 .dsh）里的 fish-jiyu 目录。
 * @returns 绝对路径。
 */
export function reportDir() {
  const home = String(process.env.DSH_HOME ?? '').trim() || path.join(homedir(), '.dsh')
  return path.join(home, 'fish-jiyu')
}

/**
 * 报告文件路径。给了会话就按会话分开存，没给就是全局那份（工具和旧页面读它）。
 * @param session - 会话 id，可空。
 * @returns 绝对路径。
 */
export function reportPath(session = '') {
  const id = safeName(session)
  if (id === '') return path.join(reportDir(), 'last-report.json')
  return path.join(reportDir(), 'reports', `${id}.json`)
}

/**
 * 写报告；写不出也不抛。最近的几条一起留着，能看前后两次的差别。
 * @param report - makeReport 的结果。
 * @returns 是否写成。
 */
/**
 * 先写临时文件再改名：断电或被杀时不会留下半截 JSON。
 * 2026-11-22 为什么：原来直接 writeFileSync 先截断再写，写成 0 字节时
 * readHistory 会把坏 JSON 当空数组，下一次写入就把前 10 次历史全清了。
 * 验：人为把报告文件名改成不可写目录，应返回 false 且旧文件仍在
 */
function writeAtomic(file, text) {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

export function writeReport(report) {
  try {
    const session = String(report?.session ?? '')
    const file = reportPath(session)
    const history = readHistory(session)
    const next = [report, ...history].slice(0, HISTORY_LIMIT)
    mkdirSync(path.dirname(file), { recursive: true })
    writeAtomic(file, JSON.stringify(next, null, 2))
    // 全局那份顺带更新一次：jiyu_inspect 不传会话时读它，看到的仍是最后一次压缩。
    if (session !== '') {
      const globalFile = reportPath('')
      const globalHistory = readHistory('')
      mkdirSync(path.dirname(globalFile), { recursive: true })
      writeAtomic(globalFile, JSON.stringify([report, ...globalHistory].slice(0, HISTORY_LIMIT), null, 2))
    }
    pruneReports()
    return true
  } catch {
    return false
  }
}

/**
 * 清理老的会话报告文件，只留最近若干个。
 *
 * 每个会话一个文件，会话多了目录会一直长；这里按修改时间留最近的那批。
 * 删不动、读不到都当没发生——报告不是关键路径，不能因为它出错。
 * @param limit - 最多留几个，默认 40。
 * @returns 删掉几个。
 */
export function pruneReports(limit = SESSION_FILES_LIMIT) {
  const keep = Number(limit)
  if (!Number.isFinite(keep) || keep <= 0) return 0
  try {
    const dir = path.join(reportDir(), 'reports')
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const full = path.join(dir, name)
        try {
          return { full, at: statSync(full).mtimeMs }
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.at - a.at)
    let removed = 0
    for (const file of files.slice(keep)) {
      try {
        unlinkSync(file.full)
        removed += 1
      } catch {
        /* 单个删不掉就跳过 */
      }
    }
    return removed
  } catch {
    return 0
  }
}

/**
 * 读历史（最新在前）。旧格式（单个对象）也能读，当成只有一条。
 * @param session - 会话 id；空则读全局那份。
 * @returns 报告数组。
 */
export function readHistory(session = '') {
  try {
    const data = JSON.parse(readFileSync(reportPath(session), 'utf8'))
    if (Array.isArray(data)) return data.filter((item) => item !== null && typeof item === 'object')
    return data !== null && typeof data === 'object' ? [data] : []
  } catch {
    return []
  }
}

/**
 * 读最近一份报告；没有或坏了返回 null。
 * @param index - 第几份，0 是最新。
 * @param session - 会话 id；空则读全局那份。
 * @returns 报告对象或 null。
 */
export function readReport(index = 0, session = '') {
  const list = readHistory(session)
  const at = Number(index)
  if (!Number.isFinite(at) || at < 0) return list[0] ?? null
  return list[Math.floor(at)] ?? null
}

/**
 * 造一份报告。
 * @param input - `{ at, provider, cap, target, before, after, stats, shadowed }`。
 * @returns 报告对象。
 */
export function makeReport(input = {}) {
  const stats = input.stats ?? {}
  const tiers = Array.isArray(stats.tiers) ? stats.tiers : []
  const blocks = tiers.map((item) => ({
    seq: `${item.start}-${item.end}`,
    tier: item.tier,
    tierName: TIER_NAMES[item.tier] ?? String(item.tier),
    reason: item.reason ?? '',
    reasonName: TIER_REASONS[item.reason] ?? '',
    // 硬信息标记：翻回去才说得准的东西在哪几块。只进报告，不进上下文。
    marks: Array.isArray(item.marks) ? item.marks : [],
  }))
  // 2026-11-27 修：原来优先取 stats.tokens，把调用方传的 after 覆盖掉。
  // 而 stats.tokens 只是投影四档之和，不含随后拼进去的账本与提醒——
  // 报告里的压后 token 因此偏小，ratio 也跟着偏小。
  const after = Number(input.after ?? stats.tokens ?? 0)
  const before = Number(input.before ?? 0)
  const shadowed = input.shadowed ?? null
  const shadowedTokens = Number(shadowed?.tokens ?? 0)
  return {
    at: input.at ?? new Date().toISOString(),
    session: String(input.session ?? ''),
    provider: String(input.provider ?? ''),
    // 这次实际用的投影引擎：1.1.0 起只有 plan，写进报告方便对账。
    engine: String(input.engine ?? 'plan'),
    // 2026-12-09：两套策略可切换，报告要能看出这次跑的是哪套（legacy / event）。
    strategy: String(input.strategy ?? 'legacy'),
    // 卡片口径（2026-12-09 审查 F2：index 传了但这里没落，报告里恒 undefined）。
    cards: input.cards ?? null,
    // 事件策略下"扣掉卡片预留后的 target"；legacy 下等于 target。
    effectiveTarget: input.effectiveTarget ?? input.target ?? null,
    shadowed,
    cap: Number(input.cap ?? 0),
    target: Number(input.target ?? 0),
    // before 是「待压区」基线，不是整段上下文；shadowed.tokens 才是整段。
    before,
    after,
    ratio: before > 0 ? Number((after / before).toFixed(3)) : null,
    // 同一份报告里给两个口径，避免 46% / 27% 再被读混。
    shadowedRatio: shadowedTokens > 0 ? Number((after / shadowedTokens).toFixed(3)) : null,
    // 这次压缩盖住的 seq 范围：被折掉的原文，按这个区间回原始日志取。
    // 没有它就只剩「压了多少 token」，说不清压掉的是哪一段。
    seqFrom: Number(input.seqFrom ?? 0),
    seqTo: Number(input.seqTo ?? 0),
    // 这个会话一共有多少条事件：分卷门槛（10 万）靠它判断，不靠估算。
    sessionEvents: Number(input.sessionEvents ?? 0),
    // 压缩时遇到的未知块类型（白名单挡在上下文外）：有就说明宿主换了格式。
    blockTypes: input.blockTypes ?? {},
    // 旧约束区字段：新版本不再生成，保留 null 兼容旧读者。
    constraints: input.constraints ?? null,
    // 操作账本：本次压缩实际做了什么（没有工具调用时为 null）。
    ledger: input.ledger ?? null,
    // 边界 handoff 层：这次生成/注入/跳过/出错的情况。shadow 时也留一份卡片预览。
    handoff: input.handoff ?? null,
    // 2026-12-11：这两项在 index.js 传了很久，但 makeReport 是白名单，没落盘的等于没记
    // （和 12-09 审查的 F2「cards 传了这里是 undefined」同一个坑）。
    filteredInjects: input.filteredInjects ?? null,
    filteredToolResults: input.filteredToolResults ?? null,
    // 1.5.8-next：上下文目录与当前任务保护的落盘口径。
    contextDirectory: input.contextDirectory ?? null,
    activeProtection: input.activeProtection ?? null,
    // 逐级退：继承块几条、这一轮各落哪档、几条出局（2026-12-11）。
    demotions: input.demotions ?? null,
    // 2026-12-22：模型摘要与事件合并的结果，index.js 一直在传、tuner 也一直在读
    // （report.blockSummary.shares / .status），但白名单没落盘，面板上恒为空。
    blockSummary: input.blockSummary ?? null,
    eventMerge: input.eventMerge ?? null,
    summary: {
      blocks: Number(stats.blocks ?? blocks.length),
      keep: Number(stats.keep ?? 0),
      near: Number(stats.near ?? 0),
      mid: Number(stats.mid ?? 0),
      far: Number(stats.far ?? 0),
      indexWords: Number(stats.indexWords ?? 0),
      // 每档 token：原文 / 事实行 / 关键词 / 全局索引。
      tierTokens: stats.tierTokens ?? null,
      // 四档之外还拼进检查点的两块：操作账本、会话体量提醒（没有就是 0）。
      ledgerTokens: Number(input.ledgerTokens ?? 0),
      constraintTokens: Number(input.constraintTokens ?? 0),
      alertTokens: Number(input.alertTokens ?? 0),
      directoryTokens: Number(input.directoryTokens ?? 0),
      // 想降却没资格降（本轮新块不许跨级到关键词）而多出来的 token；常态应该是 0。
      // 调用方只传 stats 时从 stats.midOverflow 取，原来只看 input.midOverflow，报告里恒 0。
      midOverflow: Number(input.midOverflow ?? stats.midOverflow ?? 0),
    },
    blocks,
  }
}

/**
 * 报告转成一屏能读完的文本。
 * @param report - makeReport 的结果。
 * @param maxBlocks - 最多列几块（默认全列，太长时截断）。
 * @returns 文本。
 */
export function reportText(report, maxBlocks = 40) {
  const r = report ?? {}
  const s = r.summary ?? {}
  const lines = []
  const when = String(r.at ?? '').slice(0, 19).replace('T', ' ')
  lines.push(`压缩报告 ${when} · ${r.provider ?? ''}`)
  if (r.shadowed !== null && r.shadowed !== undefined) {
    lines.push(`遮蔽 seq ${r.shadowed.start}-${r.shadowed.end}，约 ${r.shadowed.tokens ?? '?'} tokens`)
  }
  const beforeRatio = r.ratio === null || r.ratio === undefined ? '' : `（待压区 ${r.before} 的 ${Math.round(r.ratio * 100)}%）`
  lines.push(`上限 ${r.cap}，目标 ${r.target}，压完 ${r.after}${beforeRatio}`)
  const shadowedTokens = Number(r.shadowed?.tokens ?? 0)
  const shadowedRatio = r.shadowedRatio ?? (shadowedTokens > 0 ? r.after / shadowedTokens : null)
  if (shadowedTokens > 0 && shadowedRatio !== null && shadowedRatio !== undefined) {
    lines.push(`整段上下文 ${shadowedTokens} → ${r.after}（${Math.round(shadowedRatio * 100)}%）`)
  }
  lines.push(`块 ${s.blocks}：原文 ${s.near}、事实行 ${s.mid}、关键词 ${s.far}；索引词 ${s.indexWords}`)
  if (r.contextDirectory !== null && r.contextDirectory !== undefined && Number(r.contextDirectory.tokens ?? 0) > 0) {
    lines.push(`上下文目录 ${r.contextDirectory.rows ?? 0} 段，约 ${r.contextDirectory.tokens} tokens`)
  }
  if (r.activeProtection !== null && r.activeProtection !== undefined && r.activeProtection.mode === 'on' && r.activeProtection.activeFromSeq !== null && r.activeProtection.activeFromSeq !== undefined) {
    lines.push(`当前任务保护：seq >= ${r.activeProtection.activeFromSeq}（${r.activeProtection.blocks ?? 0} 块）`)
  }
  if (r.ledger !== null && r.ledger !== undefined) {
    const l = r.ledger
    const n = Array.isArray(l.rows) ? l.rows.length : Number(l.rows ?? 0)
    const st = l.stats ?? {}
    lines.push(`操作 ${n} 条：文件 ${st.files ?? 0}，命令 ${st.commands ?? 0}，失败 ${st.failures ?? 0}，产物 ${st.artifacts ?? 0}`)
  }
  if (r.constraints !== null && r.constraints !== undefined) {
    const c = r.constraints
    const n = Array.isArray(c.rows) ? c.rows.length : Number(c.rows ?? 0)
    let line = `约束 ${n} 条：继承 ${c.carried ?? 0}，新抽 ${c.fresh ?? 0}`
    if (Number.isFinite(Number(c.freshKept))) line += `，新留 ${Number(c.freshKept)}`
    if (Number(c.freshMerged ?? 0) > 0) line += `，合并 ${Number(c.freshMerged)}`
    if (Number(c.freshDropped ?? 0) > 0) line += `，新丢 ${Number(c.freshDropped)}`
    lines.push(line)
  }
  const blocks = Array.isArray(r.blocks) ? r.blocks : []
  const shown = blocks.slice(0, maxBlocks)
  for (const block of shown) {
    const why = block.reasonName === '' ? '' : `（${block.reasonName}）`
    const marks = Array.isArray(block.marks) && block.marks.length > 0 ? ` [${block.marks.join('')}]` : ''
    lines.push(`  seq ${block.seq} → ${block.tierName}${why}${marks}`)
  }
  if (blocks.length > shown.length) lines.push(`  …还有 ${blocks.length - shown.length} 块`)
  return lines.join('\n')
}

/**
 * 最近几次压缩的概览，最新在前。
 * @param list - 报告数组。
 * @returns 文本。
 */
export function historyText(list) {
  const items = Array.isArray(list) ? list : []
  if (items.length === 0) return '还没有压缩记录。'
  return items
    .map((item, i) => {
      const when = String(item.at ?? '').slice(0, 16).replace('T', ' ')
      const ratio = item.ratio === null || item.ratio === undefined ? '?' : Math.round(item.ratio * 100)
      return `${i === 0 ? '最新' : `第 ${i + 1} 新`}  ${when}  ${item.before} → ${item.after}（${ratio}%）块 ${item.summary?.blocks ?? '?'}`
    })
    .join('\n')
}
