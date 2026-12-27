/**
 * HANDOFF 卡片预算。
 *
 * 卡片只从上一份检查点的 block.cards 里统计，避免把对话里引用的样例当成真卡。
 * 这里把「来源计数」与「预算决策」拆成纯函数，既方便压缩流程复用，也便于离线回归。
 */
import { scanCardsInText, headerInfo } from './engine/core/cards.js'

/** 统计块里来自检查点的卡片：total=总张数，aged=age>=1 的张数。 */
export function countBlockCards(blocks) {
  let total = 0
  let aged = 0
  for (const block of Array.isArray(blocks) ? blocks : []) {
    for (const cardText of Array.isArray(block?.cards) ? block.cards : []) {
      for (const card of scanCardsInText(cardText)) {
        const info = headerInfo(card)
        if (info === null) continue
        total += 1
        if (info.age >= 1) aged += 1
      }
    }
  }
  return { total, aged }
}

/**
 * 根据当前卡片数量算这一轮的预算。
 *
 * - off：不生成、不预留；
 * - shadow：允许生成，但不注入，因此不预留；
 * - on：未满 cap 时允许生成一张，并从近段预算里为它预留。
 *
 * @param counts - `{ total, aged }`，来源计数或投影结果计数。
 * @param options - `{ mode, cap, reserve }`。
 * @returns `{ live, aged, canGenerate, paid, reserve }`。
 */
export function resolveCardBudget(counts, options = {}) {
  const live = Math.max(0, Number(counts?.total) || 0)
  const aged = Math.max(0, Number(counts?.aged) || 0)
  const cap = Math.max(1, Number(options.cap) || 3)
  const perCard = Math.max(0, Number(options.reserve) || 0)
  const mode = options.mode === 'on' || options.mode === 'shadow' ? options.mode : 'off'
  const canGenerate = mode !== 'off' && live < cap
  const paid = Math.min(cap, aged + (mode === 'on' && canGenerate ? 1 : 0))
  return { live, aged, canGenerate, paid, reserve: paid * perCard }
}
