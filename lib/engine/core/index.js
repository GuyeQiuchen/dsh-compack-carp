/**
 * 新引擎 · 聚合出口（clean-room rewrite）
 *
 * 把 core 内各模块的公开函数按原契约的名字导出；外部只从这里取。
 */
export { projectRegion } from './projector.js'
export {
  planProjection,
  TIER_POINTER,
  TIER_FACT,
  TIER_RAW,
  DEFAULT_HEADROOM,
  DEFAULT_FACT_SHARE,
} from './planner.js'

export {
  stripReminders,
  firstSentence,
  short,
  stamp,
  resultDigest,
  compactFailure,
  sessionAlert,
  unknownAlert,
  SESSION_EVENT_LIMIT,
  SESSION_WARN_AT,
} from './text.js'

export {
  countCardsInEntries,
  scanCardsInText as cardsInText,
  firstCardOf as anyCardText,
  freshCardOf as freshHandoffText,
} from './cards.js'

export { extractKeywords, blockKeywords, topicOfTitle } from './words.js'

export {
  assignBlocks,
  groupBlocksForFacts,
  blockSpanOf,
  parseCarriedBlocks,
  pointerize,
  keepSpans,
  hardMarks,
  hasFactContent,
  isWorkBlock,
  tierOf,
  explainTier,
} from './blocks.js'

export {
  factLine,
  keywordLine,
  buildIndexLine,
  parseIndex,
  matchIndex,
  INDEX_LIMIT,
  DEFAULT_FAR_SHARE,
  DEFAULT_FACT_CAP,
  DEFAULT_KEYWORD_CAP,
  MIN_FAR_LINE,
} from './render.js'