/**
 * 新引擎盒子入口（clean-room rewrite）：对外仍只有这一个门。
 * 输出形状与原契约一致；实现全部位于 ./core/。
 */
export {
  projectRegion,
  assignBlocks,
  buildIndexLine,
  parseCarriedBlocks,
  blockSpanOf,
  groupBlocksForFacts,
  factLine,
  keywordLine,
  blockKeywords,
  extractKeywords,
  hasFactContent,
  resultDigest,
  compactFailure,
  stripReminders,
  sessionAlert,
  unknownAlert,
  countCardsInEntries,
  DEFAULT_FAR_SHARE,
  DEFAULT_FACT_CAP,
  DEFAULT_KEYWORD_CAP,
} from './core/index.js'

export {
  planProjection,
  TIER_POINTER,
  TIER_FACT,
  TIER_RAW,
  DEFAULT_HEADROOM,
  DEFAULT_FACT_SHARE,
} from './core/index.js'