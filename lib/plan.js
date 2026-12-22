/**
 * 兼容层：旧路径 `lib/plan.js` → 全新引擎规划器（lib/engine/core/planner.js）。
 */
export {
  planProjection,
  TIER_POINTER,
  TIER_FACT,
  TIER_RAW,
  DEFAULT_HEADROOM,
  DEFAULT_FACT_SHARE,
} from './engine/core/planner.js'