/**
 * 宿主 LLM 流收集器（handoff / block-summary / event-merge 共用）。
 *
 * 三处原来各写一份，handoff 漏了 `chunk.type === 'error'` 分支，
 * 适配器异常会被误报成「模型没输出」。统一在这里处理：
 *   - 字符串 / text-delta / content / delta.content 累积正文
 *   - finish.reason.failure 与 type==='error' 都记成失败
 *   - 外部 abort 或超时以 error chunk / finish 形式到达时都能识别
 */

/**
 * @param {AsyncIterable|Iterable} stream - llm.stream 返回的流。
 * @returns {Promise<{text: string, stop: string, failure: unknown|null}>}
 */
export async function collectLlmStream(stream) {
  let text = ''
  let stop = ''
  let failure = null
  for await (const chunk of stream) {
    if (chunk?.type === 'finish' && typeof chunk?.reason?.kind === 'string') {
      if (failure === null && stop !== 'error') stop = chunk.reason.kind
      if (chunk.reason.failure !== undefined && chunk.reason.failure !== null) failure = chunk.reason.failure
      continue
    }
    if (chunk?.type === 'error') {
      failure = chunk?.error ?? chunk
      stop = 'error'
      continue
    }
    if (typeof chunk === 'string') {
      text += chunk
      continue
    }
    if (typeof chunk?.text === 'string' && (chunk.type === undefined || chunk.type === 'text-delta')) {
      text += chunk.text
      continue
    }
    const parts = chunk?.content ?? chunk?.delta?.content ?? []
    if (Array.isArray(parts)) {
      for (const part of parts) if (typeof part?.text === 'string') text += part.text
    } else if (typeof parts === 'string') {
      text += parts
    }
  }
  return { text, stop, failure }
}