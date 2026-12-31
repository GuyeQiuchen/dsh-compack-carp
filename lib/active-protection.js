/**
 * 当前任务保护（纯规则）：把当前回合（或最近 N 个回合）对应的块钉在近段，
 * 不允许投影的预算淘汰或界桩把它们折走。
 *
 * 判断依据只用 turn 号和用户块边界，不调用模型、不猜“任务是否完成”。
 */

export const ACTIVE_PROTECTION_DEFAULTS = {
  mode: 'on',
  turns: 1,
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/** 容错解析：默认开启，显式 off / false 关闭；turns 至少 1。 */
export function normalizeActiveProtection(value = {}) {
  if (value === false) return { ...ACTIVE_PROTECTION_DEFAULTS, mode: 'off' }
  const source = value === true ? {} : asObject(value)
  const rawMode = String(source.mode ?? ACTIVE_PROTECTION_DEFAULTS.mode).trim().toLowerCase()
  const rawTurns = Number(source.turns)
  const turns = Number.isFinite(rawTurns) && rawTurns > 0 ? Math.max(1, Math.floor(rawTurns)) : ACTIVE_PROTECTION_DEFAULTS.turns
  return {
    mode: rawMode === 'off' ? 'off' : 'on',
    turns,
  }
}

/**
 * 算当前任务的起点 seq（闭区间起点）。
 *
 * 优先用节点上的 turn：取最后一个 turn，往前覆盖 `turns` 个回合；
 * 节点没有 turn 时退回「最后一个真人用户块」的 startSeq，再退回最后一块。
 * 返回值直接传给 projectRegion 的 `activeFromSeq`：endSeq > activeFromSeq 的块
 * 都被视为当前任务块（区间左闭右开）。
 *
 * @param nodes - `{ seq, turn }[]`
 * @param blocks - 当前块列表
 * @param config - activeProtection 配置
 * @returns 起始 seq；关闭或无块时返回 null
 */
export function resolveActiveFromSeq(nodes, blocks, config = {}) {
  const cfg = normalizeActiveProtection(config)
  if (cfg.mode === 'off') return null
  const nodeList = Array.isArray(nodes) ? nodes : []
  const blockList = Array.isArray(blocks) ? blocks : []

  let lastTurn = 0
  for (const node of nodeList) {
    const turn = Number(node?.turn)
    const seq = Number(node?.seq)
    if (Number.isFinite(turn) && turn > 0 && Number.isFinite(seq) && turn > lastTurn) lastTurn = turn
  }
  if (lastTurn > 0) {
    const firstTurn = lastTurn - cfg.turns + 1
    let earliest = null
    for (const node of nodeList) {
      const turn = Number(node?.turn)
      const seq = Number(node?.seq)
      if (!Number.isFinite(turn) || turn <= 0 || !Number.isFinite(seq) || turn < firstTurn) continue
      if (earliest === null || seq < earliest) earliest = seq
    }
    if (earliest !== null) return earliest
  }

  // 没有 turn 字段（旧 fixture / 某些宿主事件）时，按真人用户开块的位置兜底。
  for (let i = blockList.length - 1; i >= 0; i -= 1) {
    const block = blockList[i]
    if (Array.isArray(block?.quotes) && block.quotes.length > 0) return Number(block.startSeq)
  }
  if (blockList.length > 0) {
    const last = Number(blockList[blockList.length - 1]?.startSeq)
    return Number.isFinite(last) ? last : null
  }
  return null
}