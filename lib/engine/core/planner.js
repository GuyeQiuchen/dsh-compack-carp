/**
 * 新引擎 · 成本规划器（clean-room rewrite）
 *
 * 一次线性扫描解出：最近 k 块原文、往前 m 块事实行、其余一行指针。
 * 纯函数、确定性；不碰 IO。
 */

const LEVEL_POINTER = 0
const LEVEL_FACT = 1
const LEVEL_RAW = 2
const RESERVE_DEFAULT = 0.05
const FACT_DEFAULT = 0.2

export {
  LEVEL_POINTER as TIER_POINTER,
  LEVEL_FACT as TIER_FACT,
  LEVEL_RAW as TIER_RAW,
  RESERVE_DEFAULT as DEFAULT_HEADROOM,
  FACT_DEFAULT as DEFAULT_FACT_SHARE,
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

function finiteOr(value, fallback) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function planProjection(config) {
  const blocks = Array.isArray(config.blocks) ? config.blocks : []
  const costAt = config.costOf
  const target = Math.max(0, finiteOr(config.target, 0))
  const indexFee = Math.max(0, finiteOr(config.indexCost, 0))
  const reserve = clamp(finiteOr(config.headroom, RESERVE_DEFAULT), 0, 0.5)
  const factRatio = clamp(finiteOr(config.factShare, FACT_DEFAULT), 0, 0.8)
  const n = blocks.length
  const tally = { raw: 0, fact: 0, pointer: 0 }

  if (n === 0) {
    return { tiers: [], k: 0, m: 0, tokens: indexFee, counts: tally }
  }

  // 规划器对同一 (块, 档位) 会反复询价（先算指针底价，再算升级差价），
  // 回调通常要现场渲染事实行/关键词行并封顶，代价不低——这里记住第一次的结果。
  const quoted = new Map()
  const quote = (i, level) => {
    const key = i * 3 + level
    let value = quoted.get(key)
    if (value === undefined) {
      value = Math.max(0, Number(costAt(i, level)) || 0)
      quoted.set(key, value)
    }
    return value
  }
  const tiers = Array(n).fill(LEVEL_POINTER)

  if (target <= 0) {
    tiers.fill(LEVEL_RAW)
    return {
      tiers,
      k: n,
      m: 0,
      tokens: 0,
      counts: { raw: n, fact: 0, pointer: 0 },
    }
  }

  const purse = Math.floor(target * (1 - reserve)) - indexFee
  let spent = 0
  for (let i = 0; i < n; i += 1) spent += quote(i, LEVEL_POINTER)
  if (spent > purse) {
    tally.pointer = n
    return { tiers, k: 0, m: 0, tokens: spent + indexFee, counts: tally }
  }

  // 原文段：从最新往回连续吃，额度只有 (1 - factShare)。
  const rawPurse = Math.floor((purse - spent) * (1 - factRatio))
  const rawFloor = spent
  let rawTaken = 0
  while (rawTaken < n) {
    const i = n - 1 - rawTaken
    const extra = quote(i, LEVEL_RAW) - quote(i, LEVEL_POINTER)
    if (spent - rawFloor + extra > rawPurse) break
    if (spent + extra > purse) break
    tiers[i] = LEVEL_RAW
    spent += extra
    rawTaken += 1
  }

  // 事实段 A：保住事实行自己的份额。
  const factPurse = Math.floor((purse - spent) * (factRatio / Math.max(1e-9, 1 - factRatio)))
  const factFloor = spent
  let factTaken = 0
  while (rawTaken + factTaken < n) {
    const i = n - 1 - rawTaken - factTaken
    const extra = quote(i, LEVEL_FACT) - quote(i, LEVEL_POINTER)
    if (spent - factFloor + extra > factPurse) break
    if (spent + extra > purse) break
    tiers[i] = LEVEL_FACT
    spent += extra
    factTaken += 1
  }

  // 事实段 B：钱还有剩就继续往更老的方向铺。
  while (rawTaken + factTaken < n) {
    const i = n - 1 - rawTaken - factTaken
    const extra = quote(i, LEVEL_FACT) - quote(i, LEVEL_POINTER)
    if (spent + extra > purse) break
    tiers[i] = LEVEL_FACT
    spent += extra
    factTaken += 1
  }

  // 回补：事实段落下的额度换回原文，从新往旧升级。
  while (factTaken > 0 && rawTaken < n) {
    const i = n - 1 - rawTaken
    const extra = quote(i, LEVEL_RAW) - quote(i, LEVEL_FACT)
    if (spent + extra > purse) break
    tiers[i] = LEVEL_RAW
    spent += extra
    rawTaken += 1
    factTaken -= 1
  }

  tally.raw = rawTaken
  tally.fact = factTaken
  tally.pointer = n - rawTaken - factTaken
  return { tiers, k: rawTaken, m: factTaken, tokens: spent + indexFee, counts: tally }
}

export { planProjection }