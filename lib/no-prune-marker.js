// 标记“这是回查工具的输出，不要再次小切”。
// 用于 PTC 等包装层：内层 jiyu_recall 被打印成外层 run_code 输出时，
// 小切仍能按内容识别并跳过，而不是按工具名。
export const NO_PRUNE_MARKER = '⟪免裁⟫'

export function hasNoPruneMarker(text) {
  return typeof text === 'string' && text.includes(NO_PRUNE_MARKER)
}
