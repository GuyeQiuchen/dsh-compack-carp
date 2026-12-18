import { planProjection, TIER_RAW, TIER_FACT, TIER_POINTER } from './plan.js'
import { isFreshHandoff, ageHandoff, bumpHandoffAge, CARD_HEAD, CARD_ROW_RE, CARD_REPLY_RE } from './handoff.js'
import { summaryLine, blockKey } from './block-summary.js'
import { chineseKeywords } from './segment.js'
import { eventKey } from './event-merge.js'

/** 卡片头的宽松前缀：CARD_HEAD 带版本号，降级后 age 也会变，认开头就够。 */
const HANDOFF_HEAD = '[HANDOFF'

/**
 * 线性投影：把一段待压历史按「距离」投成三档。
 *
 *   近段（最新几块）  —— 原文，逐条保留；
 *   中段              —— 每块一条事实：没摘要时是两行（『用户』你那句 / ↑『助手』我那句，
 *                        各带 seq）；有模型摘要时是「[块 seq a-b] · 摘要那一句」；
 *   远段              —— 每块只留关键词，另有一条全局关键词索引（词 → seq 区间）。
 *
 * 和 fold（dsh-fish-fold）的区别：fold 是「块摘要」，远块仍是一行自然语言；
 * 这里是「投影」，远块只剩词，词能直接拿去做日志检索（search/recall），
 * 所以远段记忆的代价是一串词，不是一段叙事，也不会因为摘要叠加而滚雪球。
 *
 * 全部纯函数，不碰 ctx、不调模型，方便离线拿真实日志做对照。
 */

const BLOCK_HEAD = '[块'
const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g

/** 中文虚字：bigram 里含这些字的一律不算关键词。 */
const HAN_STOP = new Set(
  '的了我你他她它这那就都还要在有和与把被让给对从到于是但而所以因为如果吗呢吧啊哦嗯很太再又已更最不没会能可么什怎为以于将并且则其之也着过起来去得地是个些真挺好嘛呀'.split(''),
)

/** 英文虚词。 */
const ASCII_STOP = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'you', 'are', 'was', 'were', 'not', 'but',
  'have', 'has', 'had', 'from', 'they', 'them', 'their', 'will', 'would', 'can', 'could',
  'what', 'when', 'then', 'than', 'your', 'our', 'out', 'into', 'about', 'just', 'like',
  'also', 'all', 'any', 'one', 'two', 'use', 'using', 'get', 'got', 'new', 'now', 'yes',
  'no', 'ok', 'okay', 'here', 'there', 'which', 'while', 'been', 'being', 'does', 'did',
  'make', 'made', 'some', 'such', 'only', 'very', 'more', 'most', 'much', 'many', 'each',
])

/**
 * 剥掉注入进用户消息的系统提醒，留下人真正说的话。
 * @param text - 原始文本。
 * @returns 剥完的文本。
 */
export function stripReminders(text) {
  return String(text ?? '').replace(REMINDER_RE, ' ').trim()
}

/** 压成一行：去代码块、去 markdown 记号、收空白。 */

/**
 * 我的第一句（2026-12-11 主人定）：中间档要的是「我这条回复的结论」，通常就在首句。
 *
 * 先断在第一个句末符号（。！？!?），再按 maxChars 截；首句太短就退回整段开头，
 * 免得只留一个「对。」「好，」这种没有信息量的开头。
 * @param text - 我的一条回复。
 * @param maxChars - 最多几个字。
 * @returns 首句；空文本返回空串。
 */
export function firstSentence(text, maxChars = 80) {
  const flat = short(text, 400)
  if (flat === '') return ''
  const cut = flat.split(/(?<=[。！？!?])/)[0] ?? flat
  const head = cut.trim().length >= 8 ? cut : flat
  return short(head, maxChars)
}

export function short(text, maxChars) {
  const flat = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= maxChars) return flat
  // 2026-11-27 修（审查 B10）：按 UTF-16 下标切会切出半个代理对（emoji 变 \ud83d）。
  // 先按码点确认是否真的超长；只迭代到 maxChars + 1，避免展开整段长文本。
  let seen = 0
  for (const _char of flat) {
    seen += 1
    if (seen > maxChars) break
  }
  if (seen <= maxChars) return flat
  const limit = Math.max(0, maxChars - 1)
  if (Number.isNaN(limit)) return '…'
  let out = ''
  let count = 0
  for (const char of flat) {
    if (count >= limit) break
    out += char
    count += 1
  }
  return `${out}…`
}

const ERROR_LINE_RE = /(error|fail|exception|traceback|denied|not found|错误|失败|异常|找不到|拒绝)/i

/** 只扫描需要的两行，避免为摘要把百万行工具输出 split 成巨大数组。 */
function digestLines(text) {
  const raw = String(text ?? '')
  let firstError = ''
  let lastLine = ''
  let start = 0
  while (start <= raw.length) {
    let end = raw.indexOf('\n', start)
    if (end < 0) end = raw.length
    const line = raw.slice(start, end).trim()
    if (line !== '') {
      if (firstError === '' && ERROR_LINE_RE.test(line)) firstError = line
      lastLine = line
    }
    if (end === raw.length) break
    start = end + 1
  }
  return { firstError, lastLine }
}

/**
 * 工具结果摘要：只留最像结论的那一行（报错优先，其次末行），供中段事实行引用。
 * 结果原文有一百多万 token，不能全留；但「跑成没成、报了什么错」是记忆里最值钱的一行。
 * @param text - 结果原文。
 * @param maxChars - 摘要最大字符数。
 * @returns 摘要（可能为空串）。
 */
export function resultDigest(text, maxChars = 48) {
  const { firstError, lastLine } = digestLines(text)
  if (lastLine === '') return ''
  const flat = (firstError || lastLine).replace(/\s+/g, ' ')
  return flat.length <= maxChars ? flat : `${flat.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * 失败结果的紧凑摘要（2026-12-10 主人定，样例已确认）。
 *
 * 失败输出通常又长又乱，只保留三样：类型、一句话短语、能定位的文件:行。
 * 常见英文错误翻成中文；没对应词条就截原文；上限 36 字。
 * 确定性实现，不调模型。
 * @param text - 工具结果原文。
 * @param cap - 摘要字符上限。
 * @returns 摘要，形状 `失败 · TypeError · 读取空值 · index.js:594`。
 */
export function compactFailure(text, cap = 36) {
  const { firstError, lastLine } = digestLines(text)
  if (lastLine === '') return ''
  const src = (firstError || lastLine).replace(/\s+/g, ' ')
  const flat = String(text ?? '').replace(/\s+/g, ' ')
  const TYPES = ['TypeError', 'AssertionError', 'ReferenceError', 'SyntaxError', 'RangeError', 'ValueError', 'KeyError', 'ENOENT', 'EACCES', 'npm ERR!', 'command not found', 'Permission denied']
  const tag = TYPES.find((item) => src.includes(item)) ?? ''
  const place = /([\w.-]+\.(?:js|mjs|ts|py)):(\d+)/.exec(flat)
  const loc = place === null ? '' : `${place[1]}:${place[2]}`
  // 常见英文 → 中文短语（顺序即优先级）
  const MAP = [
    ['no such file or directory', '文件不存在'],
    ['command not found', '命令不存在'],
    ['permission denied', '无权限'],
    ['fetch failed', '抓取失败'],
    ['subagent limit reached', '子代理已满'],
    ['not followed automatically', '未自动跟随'],
    ['not found', '查无此项'],
    ['cannot read properties', '读取空值'],
  ]
  let phrase = ''
  for (const [en, zh] of MAP) {
    if (src.toLowerCase().includes(en)) { phrase = zh; break }
  }
  if (phrase === '') {
    let body = tag === '' ? src : (src.split(tag)[1] ?? '')
    body = body.replace(/https?:\/\/\S+/g, '网址')
    body = body.replace(/[\w./~-]*\/[\w./~-]+/g, '')
    body = body.replace(/^[\s:：!\[-]*(?:ERR_[A-Z_]+)?[\]:]*/, '')
    phrase = body.replace(/\s+/g, ' ').replace(/^[\s,;:：-]+|[\s,;:：-]+$/g, '').slice(0, 14)
  }
  // 类型和短语同义时只留一个
  const redundant = (tag === 'command not found' && phrase === '命令不存在')
  const parts = ['失败']
  if (tag !== '' && !redundant) parts.push(tag)
  if (phrase !== '') parts.push(phrase)
  if (loc !== '') parts.push(loc)
  const out = parts.join(' · ')
  return out.length <= cap ? out : `${out.slice(0, Math.max(0, cap - 1))}…`
}

/** 时间戳 → 本地 MM-DD HH:mm。 */export function stamp(time) {
  if (typeof time !== 'number' || !Number.isFinite(time) || time <= 0) return ''
  const date = new Date(time)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 把节点切成话题块：一条真正的用户发言开一个新块。
 * @param nodes - `{ seq, role, text, time, tool }[]`，按 seq 升序。
 * @param options - titleChars 标题长度（默认 40）、maxQuotes 每块留几句原话。
 * @returns 块数组。
 */
export function assignBlocks(nodes, options = {}) {
  const titleChars = options.titleChars ?? 40
  const maxQuotes = options.maxQuotes ?? 3
  const blocks = []
  let current = null
  const finishBlock = (block) => {
    block.text = block.textParts.join('\n')
    delete block.textParts
    blocks.push(block)
  }
  for (const node of nodes) {
    // 检查点载体只负责带出 carryText / 卡片，不是一轮对话；空卡载体尤其不能
    // 在第一个真实用户消息前留下一个空块，否则五合一会把空块并进第一组。
    if (node.carryOnly === true) continue
    const said = node.role === 'user' ? stripReminders(node.text) : ''
    const opensBlock = node.role === 'user' && said !== ''
    if (current === null || opensBlock) {
      if (current !== null) finishBlock(current)
      current = {
        startSeq: Number(node.seq),
        endSeq: Number(node.seq) + 1,
        time: node.time,
        title: opensBlock ? short(said, titleChars) : '',
        count: 0,
        quotes: [],
        // 我的第一句（2026-12-11 主人定）：中间档写它。
        opening: '',
        replySeq: 0,
        ending: '',
        tools: [],
        files: [],
        notes: [],
        text: '',
        // 组装时只追加片段，最后一次 join，避免大块反复复制字符串。
        textParts: [''],
        // 只收集"来自上一份检查点"的卡片正文（node.cardSource === 'checkpoint'）。
        // 卡片计数用这个，不去扫 block.text——工具输出里的卡片字样不算卡。
        cards: [],
      }
    }
    current.endSeq = Number(node.seq) + 1
    current.count += 1
    if (node.cardSource === 'checkpoint' && String(node.text ?? '') !== '') {
      current.checkpointCard = true
      for (const card of cardsInText(node.text)) current.cards.push(card)
    }
    const text = String(node.text ?? '')
    current.textParts.push(text)
    if (opensBlock) {
      const quote = short(said, 60)
      if (quote !== '' && current.quotes.length < maxQuotes) current.quotes.push(quote)
    } else if (node.role === 'assistant' && text !== '') {
      current.ending = short(text, 80)
      if (current.opening === '') {
        current.opening = firstSentence(text, 80)
        // 事实行要写「↑『助手』… seq N」，所以记下这段话的 seq。
        current.replySeq = Number(node.seq)
      }
    }
    const tool = String(node.tool ?? '').trim()
    if (tool !== '' && !current.tools.includes(tool) && current.tools.length < 4) current.tools.push(tool)
    // 工具结果摘要：只留几句最像结论的，挂在块上给中间段那行事实用。
    const note = String(node.note ?? '').trim()
    if (note !== '' && !current.notes.includes(note) && current.notes.length < 3) current.notes.push(note)
  }
  if (current !== null) finishBlock(current)
  return blocks
}

/**
 * 从一段文本抽关键词：十六进制记号、英文词、中文 n-gram（2–4 字，取极大片段）。
 *
 * 中文没有分词器，直接取 bigram 会得到「上下」「下文」这种半截词；这里改用
 * 「频次 ≥2 的 n-gram，再去掉被更长片段包含的」，重复出现的「上下文」会顶掉
 * 它的两个半截，单次出现的词也不会全丢（候选为空时退回 bigram）。
 * @param text - 文本。
 * @param max - 最多几个。
 * @returns 关键词数组，按权降序。
 */
export function extractKeywords(text, max = 8) {
  const counts = new Map()
  const bump = (word, weight = 1) => {
    if (word === '') return
    counts.set(word, (counts.get(word) ?? 0) + weight)
  }
  const str = String(text ?? '')
  for (const match of str.matchAll(/0x[0-9a-f]{2,6}/gi)) bump(match[0].toLowerCase(), 4)
  // 2026-12-11（主人看样张时提的）：版本号、区间这类数字原来整条进不了词
  // —— ASCII 分支要求字母开头，中文 n-gram 只收汉字。它们是这段里最认得出的东西。
  for (const match of str.matchAll(/\d+(?:[.．]\d+)+/g)) bump(match[0].replace(/．/g, '.'), 3)
  for (const match of str.matchAll(/\d{1,2}\s*[-~—至]\s*\d{1,2}/g)) bump(match[0].replace(/\s+/g, ''), 3)
  for (const match of str.matchAll(/[A-Za-z][A-Za-z0-9_.\-]{2,}/g)) {
    const word = match[0].toLowerCase()
    if (ASCII_STOP.has(word) || word.length > 24) continue
    bump(word, 2)
  }

  // 中文：走词表分词（2026-12-11 主人纠：滑窗切出来的是「体检」「忆体」这种碎片，
  // 关键词得是词——峰谷、谷时、检索、压缩比）。
  for (const word of chineseKeywords(str, max * 2)) bump(word, 3)

  const isNumberish = (word) => /^[0-9]/.test(word)
  return [...counts.entries()]
    // 内容词优先，数字/版本这类硬词排后面（2026-12-11 主人定：
    // 「关键词」要能让人想起这件事，版本号谁记得住）
    .sort((x, y) => Number(isNumberish(x[0])) - Number(isNumberish(y[0])) || y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
    .slice(0, Math.max(0, max))
    .map(([word]) => word)
}

/**
 * 一块的关键词：你说的原话权重更高，收尾和工具名也算。
 * @param block - assignBlocks 的块。
 * @param max - 最多几个。
 * @returns 关键词数组。
 */
// 2026-11-22 为什么：同一块在一次投影里会被分档、提档、报告反复问到，
// 而 extractKeywords 的「长词顶掉半截」是 O(F²)；不缓存就是重复算。
// 用 WeakMap 挂在块对象上，块被回收时缓存一起走，不会攒。
const KEYWORD_CACHE = new WeakMap()

export function blockKeywords(block, max = 6) {
  // 投影里同一块会被反复问（分档、提档、报告），算一次就够
  let cache = KEYWORD_CACHE.get(block)
  if (cache === undefined) {
    cache = new Map()
    KEYWORD_CACHE.set(block, cache)
  }
  const hit = cache.get(max)
  if (hit !== undefined) return hit
  const out = blockKeywordsUncached(block, max)
  cache.set(max, out)
  return out
}

function blockKeywordsUncached(block, max = 6) {
  const counts = new Map()
  const add = (words, weight) => {
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + weight)
  }
  // 有块摘要时，摘要就是这块的「题目」：它已经把数字/决定/专有词写进去了，
  // 降级成关键词行时要优先留住这些词（主人 2026-12-09 定）。
  const summary = String(block?.summary ?? '')
  if (summary !== '') add(extractKeywords(summary, 12), 9)
  // 上一轮已经是关键词行的块：把它原来的词直接带过来，避免标题为空或分词变化
  // 时又提不出词，反而被“兜底”提回事实行。
  const carriedKeywords = Array.isArray(block?.carriedKeywords) ? block.carriedKeywords : []
  if (carriedKeywords.length > 0) add(carriedKeywords, 12)
  // 你的原话是这块的「题目」，权重最高；收尾和工具名补上下文。
  add(extractKeywords(String(block.title ?? ''), 8), 5)
  add(extractKeywords((block.quotes ?? []).join(' '), 12), 3)
  add(extractKeywords(String(block.opening ?? block.ending ?? ''), 8), 1)
  // 2026-12-11（主人定）：工具名不进关键词。事实行已经写了「动过 bash/grep」，
  // 降级到关键词行再写一次「词：bash」既不省地方，也认不出这一段是什么。
  //
  // 同日第二个修（主人问「没模型时关键词给得对不对」时查出来的）：
  //   ① 硬词优先——数字区间/版本号/英文/路径这类词，人从上下文猜不出来，检索全靠它；
  //      原来按权重排，'9-12' 能进，'14-18' 被挤掉。
  //   ② 丢跨词碎片——'14-1'（区间半截）、'次说'/'包测'（两字硬拼）这种留在索引里只会污染。
  const hard = (word) => (/[0-9]/.test(word) && /^[0-9][0-9:.\-–~/%]*$/.test(word) ? 2 : /[A-Za-z]/.test(word) || /[/\\.]/.test(word) ? 1 : 0)
  const fragments = new Set()
  for (const word of counts.keys()) {
    // 数字区间的半截：'14-1' 且存在 '14-18' 这种更长的同前缀词
    if (/^[0-9]+[-–~][0-9]{1,2}$/.test(word)) {
      for (const other of counts.keys()) {
        if (other !== word && other.startsWith(word) && other.length > word.length) {
          fragments.add(word)
          break
        }
      }
    }
  }
  return [...counts.entries()]
    .filter(([word]) => !fragments.has(word))
    .sort((x, y) => hard(y[0]) - hard(x[0]) || y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
    .slice(0, Math.max(0, max))
    .map(([word]) => word)
}

/**
 * 数"真渲染进上下文"的卡片：扫描投影输出的每一行。
 * 2026-12-10：卡片计数改成数结果，不数来源——原来只认 node.cardSource==='checkpoint' 的块，
 * 卡片被事件层带走（age 0→1）之后就不算数了，于是 live 恒 0、cap 3 形同失效。
 * @param entries - 投影输出的行（near 原文 / 事件行 / 关键词行）。
 * @returns {{ total: number, aged: number }} total=卡片张数，aged=age>=1 的张数。
 */
export function countCardsInEntries(entries) {
  let total = 0
  let aged = 0
  const seen = new Set()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const text = String(entry?.text ?? '')
    if (!text.includes(CARD_HEAD)) continue
    // 用 cardsInText 同一套规则：卡片头必须在行首，夹在句子里的引用不算。
    for (const card of cardsInText(text)) {
      const head = card.split('\n')[0]
      if (seen.has(head)) continue
      seen.add(head)
      total += 1
      const m = /age=(\d+)/.exec(head)
      if (m !== null && Number(m[1]) >= 1) aged += 1
    }
  }
  return { total, aged }
}

/**
 * 从一段正文里取出"真正的卡片"（卡片头必须在行首）。
 * 2026-12-10（bug）：原来扫块正文里任何位置的 CARD_HEAD，于是对话里**引用**过的卡片样例
 * 会被当成真卡渲染进检查点，还会升 age。真卡一定自己占一行，引用一定夹在句子里。
 * @param text - 节点或块正文。
 * @returns 卡片原文数组（按出现顺序，已按整串去重）。
 */
export function cardsInText(text) {
  const out = []
  const seen = new Set()
  const lines = String(text ?? '').split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith(CARD_HEAD)) continue
    const body = [lines[i]]
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].startsWith(CARD_HEAD)) break
      if (!(CARD_ROW_RE.test(lines[j]) || CARD_REPLY_RE.test(lines[j]))) break
      body.push(lines[j])
    }
    const card = body.join('\n')
    if (seen.has(card)) continue
    seen.add(card)
    out.push(card)
  }
  return out
}

/**
 * 块里第一张卡片原文（不限 age）。事件层/关键词层继续带卡时用它——
 * fresh 只表示"还没降过级"（age=0），而降过一次的卡仍要随段落继续走。
 * @param block - 块。
 * @returns 卡片原文，没有就是空串。
 */
/** 块里的卡片正文（只认检查点来源的真卡）。 */
function cardTexts(block) {
  const cards = Array.isArray(block?.cards) && block.cards.length > 0 ? block.cards : cardsInText(block?.text)
  return cards.filter((card) => String(card ?? '').trim() !== '')
}

export function anyCardText(block) {
  const cards = Array.isArray(block?.cards) && block.cards.length > 0 ? block.cards : cardsInText(block?.text)
  const first = String(cards[0] ?? '')
  return first.startsWith(CARD_HEAD) ? first : ''
}

/** 块里第一张还没降级的 HANDOFF 卡片原文；没有就是空串。 */
export function freshHandoffText(block) {
  // 2026-12-10：只认 assignBlocks 从"检查点节点"里取出来的真卡（block.cards）。
  // 不再扫 block.text —— 那里混着对话正文，引用过的卡片样例会被误当卡（见 cardsInText 的注释）。
  // block.cards 由 assignBlocks 从检查点节点填好；没有时（合成块/测试）退回按行首规则从正文取，
  // 注意仍是"卡片必须自己占一行"，夹在句子里的引用不会被认成卡。
  const cards = Array.isArray(block?.cards) && block.cards.length > 0 ? block.cards : cardsInText(block?.text)
  for (const card of cards) {
    const text = String(card ?? '')
    if (text === '' || !text.startsWith(CARD_HEAD)) continue
    if (isFreshHandoff(text)) return text
  }
  return ''
}

/** 这一块算不算「有产出」：动过工具或写过文件。 */
export function isWorkBlock(block) {
  return Array.isArray(block.tools) && block.tools.length > 0
}

/**
 * 分档：越近越细。返回 0 = 原文、1 = 事实行、2 = 关键词。
 * 有产出的块提一档（远块也能留事实行）。
 * 和「最近在干的事」沾边的远块也提一档——分档只看时间，会把正在用的旧材料折掉。
 * @param index - 块下标（0 最旧）。
 * @param total - 块总数。
 * @param nearBlocks - 最近几块保原文。
 * @param block - 块（可省）。
 * @param queryWords - 当前话题的词（可省）。
 * @returns 档位。
 */
export function tierOf(index, total, nearBlocks, block, queryWords) {
  // 边界 handoff（2026-12-03）：带 age=0 的卡片块强制落到中段，
  // 这样它下一次压缩会降成事实行，而不是留在近段里占原文预算。
  if (block !== undefined && freshHandoffText(block) !== '') return 1
  const distance = total - 1 - index
  const prev = block !== undefined && Number.isFinite(Number(block.carried)) ? Number(block.carried) : undefined
  // 继承来的块不许回到原文，本轮也最多降一档。
  // 近段判定先把它们挡在 1 档：它们本来就没有条目，落进近段只会变成空壳。
  // 原档 2 的块即使距离很近也只能留在关键词档，不能被“提档”成事实行。
  if (distance < nearBlocks) return prev === undefined ? 0 : prev
  const rest = Math.max(1, total - nearBlocks)
  const rank = (distance - nearBlocks) / rest
  let tier = rank < 0.5 ? 1 : 2
  if (tier === 2 && block !== undefined && isWorkBlock(block)) tier = 1
  if (tier === 2 && block !== undefined) tier = relatedTier(block, queryWords)
  if (prev !== undefined) tier = Math.max(prev, Math.min(tier, prev + 1))
  return tier
}

/** 与当前话题至少重叠几个词才算「正在用」。 */
const RELATED_HITS = 2

/**
 * 这一块为什么落在现在这一档。给人看的，报告里用。
 * @param index - 块下标。
 * @param total - 块总数。
 * @param nearBlocks - 最近几块保原文。
 * @param block - 块。
 * @param queryWords - 当前话题的词。
 * @returns `'near' | 'handoff' | 'work' | 'related' | 'time'`。
 */
export function explainTier(index, total, nearBlocks, block, queryWords) {
  if (block !== undefined && freshHandoffText(block) !== '') return 'handoff'
  const distance = total - 1 - index
  if (distance < nearBlocks) return 'near'
  if (block !== undefined && isWorkBlock(block)) return 'work'
  if (relatedTier(block, queryWords) === 1) return 'related'
  return 'time'
}

/**
 * 相关性提一档：块的关键词和当前话题重合到阈值，就从关键词行升到事实行。
 * @param block - 块。
 * @param queryWords - 当前话题的词。
 * @returns 1 或 2。
 */
function relatedTier(block, queryWords) {
  if (!Array.isArray(queryWords) || queryWords.length === 0) return 2
  const words = new Set(blockKeywords(block, 10))
  let hit = 0
  for (const word of queryWords) {
    if (words.has(word)) hit += 1
    if (hit >= RELATED_HITS) return 1
  }
  return 2
}

/**
 * 摘要里必须逐字留下的东西（KEEP 清单）：路径、精确报错、数值与单位、带理由的决策。
 * 一行事实塞不下全文，但这些碎片一旦丢了，就得整段翻回来。
 * @param block - 块。
 * @param max - 最多几条。
 * @returns 片段数组。
 */
export function keepSpans(block, max = 2) {
  const source = [String(block?.ending ?? ''), ...(block?.quotes ?? []).map((quote) => String(quote ?? ''))].join('\n')
  if (source === '') return []
  const patterns = [
    /[A-Za-z]:\\[^\s，。；、」）)]{3,}/,
    /(?:\/[\w.-]+){2,}\/?/,
    /\b(?:error|failed|exception)\b[^\n]{0,28}/i,
    /\d+(?:\.\d+)?\s*(?:rpm|°C|ms|tokens?|MB|GB|%|转)/i,
    /(?:因为|所以|原因是|避免)[^\n。；]{2,28}/,
  ]
  const out = []
  for (const pattern of patterns) {
    const match = pattern.exec(source)
    if (match === null) continue
    const span = String(match[0]).trim().replace(/\s+/g, ' ')
    if (span.length < 4 || out.includes(span)) continue
    out.push(span.length > 32 ? `${span.slice(0, 31)}…` : span)
    if (out.length >= max) break
  }
  return out
}

/**
 * 硬信息标记：这个块里有没有「翻回去才说得准」的东西。
 *
 * 只认四类，规则尽量窄，宁可漏也别误报：带单位的数字、盘符或深路径、
 * 常见命令、错误码。标记只有一个字，塞进报告，不进上下文。
 * @param block - 块。
 * @returns 标记数组，可能为空。
 */

export function hardMarks(block) {
  const text = String(block?.text ?? '')
  if (text === '') return []
  const marks = []
  if (/\d+(?:\.\d+)?\s*(?:%|ms|秒|分钟|度|°|转|rpm|tokens?|MB|GB|KB|KB\/s)/i.test(text)) marks.push('数')
  if (/[A-Za-z]:\\|\/(?:[\w.-]+\/){2,}/.test(text)) marks.push('路')
  if (/\b(?:npm|pnpm|node|git|pwsh|powershell|robocopy|curl|wget|python)\b/i.test(text)) marks.push('令')
  if (/\b(?:ERR_[A-Z_]+|E[A-Z]{3,}|0x[0-9a-f]{2,})\b/i.test(text)) marks.push('错')
  return marks
}

/** 中段一行事实。 */
export function factLine(block, options = {}) {
  // 2026-12-11（主人定）：卡片不再"替换"事实行，改成附在事实行后面（事实+）。
  // 所以这里不再提前 return 卡片；正文照常写，卡片由 cardTexts 在末尾附上。
  // 2026-12-11（主人定）：中间事实的句式统一成两行——
  //   『用户』你那句话（40 字预算，截断加省略号） seq 起
  //     ↑『助手』我那句回话（80 字预算，截断加省略号） seq 回
  // 不再调模型写摘要，也不再拼工具/失败/片段那些字段。
  const userSeq = Number(block?.startSeq ?? 0)
  const replySeq = Number(block?.replySeq ?? (userSeq + 1))
  const userLine = clip40(String(block?.title ?? '').trim(), 40)
  const replyLine = clip40(String(block?.opening ?? block?.ending ?? '').trim(), 80)
  const lines = []
  lines.push(`『用户』${userLine === '' ? '（无）' : userLine} seq ${userSeq}`)
  lines.push(`  ↑『助手』${replyLine === '' ? '（无）' : replyLine} seq ${replySeq}`)
  // 事实+（2026-12-11 主人定）：卡片跟着段落走，降成事实行时整张卡附在后面。
  for (const card of cardTexts(block)) lines.push(bumpHandoffAge(card, 1) ?? card)
  return lines.join('\n')
}

/**
 * 截到 n 个字符，超了补省略号。省略号算在预算里（"…" 占一格）。
 * @param text - 原文。
 * @param max - 预算（字符数）。
 * @returns 截断后的文本。
 */
function clip40(text, max) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= max) return chars.join('')
  return chars.slice(0, Math.max(0, max - 1)).join('') + '…'
}

/** 块里有没有能写成一行事实的东西（标题、动过的工具、结果、保留片段、收尾）。 */
export function hasFactContent(block) {
  if (String(block?.title ?? '') !== '') return true
  if (Array.isArray(block?.tools) && block.tools.some((t) => String(t ?? '') !== '')) return true
  if (Array.isArray(block?.notes) && block.notes.some((n) => String(n ?? '') !== '')) return true
  if (String(block?.opening ?? '') !== '') return true
  if (String(block?.ending ?? '') !== '') return true
  return keepSpans(block).length > 0
}


/**
 * 关键词行的话题格（没有模型摘要时用）。
 * @param title - 你那句话（块的标题）。
 * @returns 话题串：先断在第一个标点，再按 18 字截断；空标题返回空串。
 */
export function topicOfTitle(title) {
  const text = String(title ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  // 不拿句点当分隔符：它会把 1.5.0 切成 1（样张实测）。
  const firstClause = text.split(/[，。？！；、,?!;]/)[0]
  const head = firstClause.length >= 4 ? firstClause : text
  const chars = Array.from(head)
  if (chars.length <= 18) return head
  // 别把版本号/数字切两半（样张里出现过「…验证了1」，1.5.0 被砍头）。
  let cut = 18
  while (cut < chars.length && /[A-Za-z0-9.\-_]/.test(chars[cut])) cut += 1
  return `${chars.slice(0, cut).join('')}…`
}

/** 远段一行：只有关键词 + 指针。 */
/** 一行该给几个关键词：模型摘要模式下按合并的回合数给（10 回合 → 10 词）。 */
function keywordBudgetOf(block) {
  const members = Array.isArray(block?.members) ? block.members.length : 0
  const merged = Math.max(members, Number(block?.merges ?? 0) + 1)
  const hasSummary = String(block?.summary ?? '') !== ''
  // 没有摘要（不用模型 / 模型失败）时保持原样：两个词。
  if (!hasSummary) return 2
  return Math.max(2, Math.min(12, merged))
}

export function keywordLine(block, words) {
  const time = stamp(block.time)
  const head = time === '' ? `${BLOCK_HEAD} seq ${block.startSeq}-${block.endSeq - 1}]` : `${BLOCK_HEAD} seq ${block.startSeq}-${block.endSeq - 1} · ${time}]`
  // 2026-12-06（主人定）：光给 2–4 字碎片，远处那段基本认不出是什么。
  // 改成「你那句话 · 几个关键词」——话题靠前面那句认，专有词靠后面留着。
  // 有摘要就用摘要当话题：它比"你那句话前 12 字"更能认出这一段是什么。
  const summaryHead = String(block?.summary ?? '')
  // 2026-12-11：没有摘要时原来硬切 12 字，样张里出现了「成功的工具结果居然会被…」，
  // 断在半句上认不出是什么事。改成先断在标点、最长 18 字。
  const topic = summaryHead !== '' ? short(summaryHead, 24) : topicOfTitle(block?.title)
  // 2026-12-11 主人纠：「词：9-12 14-18」光有数字，读的人不知道这段在说什么；
  // 但规则分词没词典，硬塞中文词会切出「上次」「体检」这种。
  // 所以分工：话题那格负责"这段是什么"，词位放**猜不出来的硬词**（数字/版本/英文/路径），
  // 一块里一个硬词都没有时，才退回两个中文词撑场面。
  const list = Array.isArray(words) ? words : []
  const isHard = (word) => /[0-9A-Za-z]/.test(word)
  const hardTokens = list.filter(isHard)
  const soft = list.filter((word) => !isHard(word))
  // 词位：中文内容词优先（「峰谷」「谷时」「检索」这种一看就想起事情的），
  // 数字/版本/英文排在后面补位（2026-12-11 主人纠：只给 9-12、1.5.0 等于没说）。
  // 2026-12-11（主人定）：词位数量跟着"这一条合并了几个回合"走——
  // 模型新策略下关键词份额 10%（不用模型是 5%），宽裕，一条合一回合就留一个词，
  // 合并 5 回合给 5 个词，合并 10 回合给 10 个词（上限 12 防爆行）。
  const want = keywordBudgetOf(block)
  const kept = soft.slice(0, want)
  if (kept.length < want) {
    for (const token of hardTokens) {
      if (kept.length >= want) break
      kept.push(token)
    }
  }
  const base = topic === '' ? `${head} 词：${kept.join(' ')}` : `${head} 「${topic}」${kept.length > 0 ? ` 词：${kept.join(' ')}` : ''}`
  // 关键词+：卡片继续跟着走（整张保留，只推 age）。
  const cards = cardTexts(block)
  if (cards.length === 0) return base
  return [base, ...cards.map((card) => bumpHandoffAge(card, 2) ?? card)].join('\n')
}

/** 近段占 target 的上限：二分的判据。原为写死的 0.95，近段吃掉 95%，
 *  索引 + 中段 + 远段只剩约 5%（约 3.4k token），远段一超就整段消失。 */
/** 远段逐条装的硬上限（占 target）：不设上限时远块多会把近段吃穿。 */
export const DEFAULT_FAR_SHARE = 0.15
/** 中段事实行默认 token 上限。40 字用户行 + 80 字助手行最长约 133 token；
 *  旧的 60 是单行时期的值，会把助手正文和 seq 一起截掉。140 留出余量。 */
export const DEFAULT_FACT_CAP = 140
/** 远段关键词行默认 token 上限（同上实测）。 */
export const DEFAULT_KEYWORD_CAP = 24

/** 关键词行的最小宽度（字符）：剩余空间比它还小就干脆不装远段。
 *  设计稿写的是 60，实测我们这条行只有 35 字符上下（`[块 seq 100-139] 词：…`），
 *  按 60 会永远装不进去，等于没改。取 20：容得下一行，又能挡掉只剩几个字符的空档。 */
export const MIN_FAR_LINE = 20

/** 分卷门槛：会话事件到这个量，取回会明显变慢（见记忆页 projects/jiyu-limits.md）。 */
export const SESSION_EVENT_LIMIT = 100000
/** 提前预警的线：过半就开始提醒，留出准备时间。 */
export const SESSION_WARN_AT = 60000

/**
 * 会话事件到线时的提示行。
 * 2026-11-24 为什么要有：体积没有天花板，真正的墙是会话日志的解析与内存；
 * 但这个信号不会自己冒出来，只能让每次压缩顺手看一眼 seqTo。
 * @param maxSeq - 当前会话最大的 seq。
 * @returns 一行提示，没到线返回空串（平时零占用）。
 */
export function sessionAlert(maxSeq) {
  const n = Number(maxSeq ?? 0)
  if (!Number.isFinite(n) || n < SESSION_WARN_AT) return ''
  const left = Math.max(0, SESSION_EVENT_LIMIT - n)
  return `[注意] 会话事件已到 ${n} 条，距分卷门槛 ${SESSION_EVENT_LIMIT} 还差 ${left}；取回会随日志变慢，该准备分卷 + 目录（见记忆页 projects/jiyu-limits.md）`
}

/**
 * 未知块类型的提醒行：白名单会把这些块挡在上下文外，必须让它可见。
 * 没遇到未知类型返回空串，平时零占用。
 * @param types - Map<类型, 字符数>。
 * @returns 一行提示，或空串。
 */
export function unknownAlert(types) {
  if (types === null || types === undefined || typeof types.size !== 'number' || types.size === 0) return ''
  const list = [...types].map(([type, chars]) => `${type} ${chars} 字`).join('、')
  return `\n[压缩告警] 未知块类型未纳入上下文：${list}。原文要按 seq 用会话日志核对（取回工具只认正文块），先确认它是不是新格式。`
}

/**
 * 把旧检查点条目折成指针行——这一步消掉雪球：上一次压缩的正文不再被原样重复。
 * @param entries - `{ seq, text, kind }[]`。
 * @returns 新数组。
 */
/**
 * 解析上一份检查点里的块行，认出每行原来的档位（2026-12-11 主人定：
 * 降级链要逐级退，不能每轮按距离重排一次跳两档）。
 *
 * 只认三种行：
 *   `[块 seq a-b] · 「标题」 · … · `  事件行（原档 1）
 *   `[块 seq a-b] 「标题」 词：a b`    关键词行（原档 2）
 *   `[块 seq N] 原文按 seq 取回`       界桩（已出局，不继承）
 * @param text - 上一份检查点正文。
 * @returns 块数组（带 carried = 原档位）；界桩行被丢掉。
 */
/**
 * 五合一（2026-12-11 主人定）：把连续几块并成一个"事实单元"，交给模型写一句。
 *
 * 只并相邻且同一来源性质的块（继承块已经是一行，不参与）；标题/起手取组内第一块，
 * 收尾取组内最后一块，工具与备注取并集，正文拼起来给模型看。
 * @param blocks - 已按 seq 排好的块。
 * @param size - 几块一组（1 = 不并）。
 * @returns 合并后的块数组。
 */
export function groupBlocksForFacts(blocks, size) {
  const list = Array.isArray(blocks) ? blocks : []
  const n = Math.max(1, Math.floor(Number(size) || 1))
  if (n === 1) return list
  const out = []
  let index = 0
  while (index < list.length) {
    const first = list[index]
    // 继承块和独立检查点卡片已经是“一行载体”，不跟新对话混组。
    if (first?.carried !== undefined || first?.checkpointCard === true) {
      out.push(first)
      index += 1
      continue
    }
    const group = []
    while (index < list.length && group.length < n && list[index]?.carried === undefined && list[index]?.checkpointCard !== true) {
      group.push(list[index])
      index += 1
    }
    if (group.length === 1) {
      out.push(group[0])
      continue
    }
    const last = group[group.length - 1]
    out.push({
      ...group[0],
      endSeq: last.endSeq,
      ending: String(last.ending ?? ''),
      tools: [...new Set(group.flatMap((b) => b.tools ?? []))].slice(0, 4),
      notes: group.flatMap((b) => b.notes ?? []).slice(-2),
      cards: group.flatMap((b) => b.cards ?? []),
      text: group.map((b) => String(b.text ?? '')).join('\n'),
      // 每组里各块的正文分开留一份：摘要按块各自截断，别让第一块的 700 字吃掉后四块。
      parts: group.map((b) => String(b.text ?? '')),
      // 原块也留着：这一组没拿到摘要时可以拆回「一回合一条」，不丢中间回合。
      members: group,
      grouped: group.length,
    })
  }
  return out
}

/**
 * 一行盖住的 seq 区间（2026-12-11：事实行改成两行句式后，识别不能再只认 `[块 seq]`）。
 * 认三种形状：老块行 `[块 seq a-b]`、新事实行 `『用户』… seq a / ↑『助手』… seq b`、单行事实行。
 * @param text - 行正文（可以多行）。
 * @returns `{ start, end }`，end 为开区间；认不出返回 null。
 */
export function blockSpanOf(text) {
  const source = String(text ?? '')
  // 老块行后面可能还有「 · 12-09 10:00」，所以不要求紧跟 `]`。
  const legacy = /^\[块 seq (\d+)(?:-(\d+))?(?!\d)/.exec(source)
  if (legacy !== null) {
    const from = Number(legacy[1])
    const to = legacy[2] === undefined ? from : Number(legacy[2])
    return { start: from, end: to + 1 }
  }
  const pair = /^『用户』[^\n]* seq (\d+)\n\s*↑『助手』[^\n]* seq (\d+)/.exec(source)
  if (pair !== null) return { start: Number(pair[1]), end: Number(pair[2]) + 1 }
  const single = /^『用户』[^\n]* seq (\d+)/.exec(source)
  if (single !== null) return { start: Number(single[1]), end: Number(single[1]) + 1 }
  return null
}

/** 只有 parseCarriedBlocks 解析出来的“行原文”才可直接冻结；合成块的 text 是正文。 */
function carriedSourceLine(block) {
  if (block === undefined || block === null) return ''
  const text = String(block.text ?? '')
  if (!text.startsWith('[块 seq ') && !text.startsWith('『用户』')) return ''
  return text
}

export function parseCarriedBlocks(text, options = {}) {
  const out = []
  const rawRanges = Array.isArray(options.rawRanges) ? options.rawRanges : []
  const lines = String(text ?? '').split('\n')
  const chunks = []
  let current = null
  // 先把“块头 + 它后面的卡片行”切成一个 chunk。模型摘要行只有一行，
  // 规则事实行是两行，两者都可能带事实+/关键词+卡片。
  for (const raw of lines) {
    const line = raw.trim()
    // 角色头一行代表后面是上一轮的原文（近段），不是生成的事实/关键词行。
    // 生成行都在原文之前；见到第一个角色头就停，避免把原文里引用的块行/卡片样例
    // 解析成可继承块（2026-12-14 修）。
    if (/^\[(?:user|assistant|tool|system)\]$/.test(line)) break
    if (line.startsWith('[块 seq ') || line.startsWith('『用户』')) {
      if (current !== null) chunks.push(current)
      current = [line]
      continue
    }
    if (current === null) continue
    if (line === '') continue
    // 两行事实的助手行必须跟在同一块里；否则下一轮继承时只剩『用户』那半，
    // blockSpanOf 也会退化成单行，助手行和它的 seq 都会丢。
    if (line.startsWith('↑『助手』')) {
      // 保留助手行前面的缩进，继承行才能逐字节沿用上一轮的文本。
      current.push(raw.replace(/\s+$/u, ''))
      continue
    }
    if (line.startsWith(HANDOFF_HEAD) || CARD_ROW_RE.test(line) || CARD_REPLY_RE.test(line)) {
      current.push(line)
      continue
    }
    chunks.push(current)
    current = null
  }
  if (current !== null) chunks.push(current)

  for (const chunk of chunks) {
    const source = chunk.join('\n')
    const span = blockSpanOf(source)
    if (span === null) continue
    // 近段原文范围已经由 source 另存并重建，正文里的同名行不能再当继承块。
    if (rawRanges.some((range) => Number(span.start) >= Number(range.start) && Number(span.start) <= Number(range.end))) continue
    if (source.startsWith('『用户』')) {
      // 上一轮的中间事实：原档 1（事实行），标题/我的那句从两行里各取一段。
      const userPart = /^『用户』(.*?) seq (\d+)$/m.exec(source)?.[1] ?? ''
      const replyPart = /↑『助手』(.*?) seq (\d+)$/m.exec(source)?.[1] ?? ''
      if (userPart.trim() === '') continue
      out.push({
        startSeq: span.start,
        endSeq: span.end,
        tier: 1,
        title: userPart,
        opening: replyPart,
        ending: '',
        replySeq: span.end - 1,
        carried: 1,
        notes: [],
        tools: [],
        cards: cardsInText(source),
        text: source,
      })
      continue
    }
    const head = /^\[块 seq (\d+)(?:-(\d+))?\](.*)$/.exec(chunk[0])
    if (head === null) continue
    const rest = head[3]
    // 界桩：已经出局，不再继承。
    if (/^\s*原文按 seq 取回\s*$/.test(rest)) continue
    const isKeyword = !/^\s*·/.test(rest) && /(?:^|\s)词：/.test(rest)
    const oldEvent = /(?:^|\s)动过\s|起手「|收尾「|原文按 seq 取回/.test(rest)
    const title = isKeyword || oldEvent ? (/「([^」]*)」/.exec(rest)?.[1] ?? '') : ''
    const opening = oldEvent ? (/起手「([^」]*)」/.exec(rest)?.[1] ?? '') : ''
    const ending = oldEvent ? (/收尾「([^」]*)」/.exec(rest)?.[1] ?? '') : ''
    // 模型摘要事实行 `[块 seq a-b] · 摘要` 没有 title/opening/ending，
    // 旧实现会把它误当界桩丢掉；这里把整段摘要留下来，下一轮才能逐级退到关键词。
    const summary = !isKeyword && !oldEvent ? rest.replace(/^[\s·]+/, '').trim() : ''
    if (!isKeyword && title === '' && opening === '' && ending === '' && summary === '') continue
    const startSeq = Number(head[1])
    const endSeq = Number(head[2] ?? head[1]) + 1
    if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq) || endSeq <= startSeq) continue
    const carriedKeywords = isKeyword
      ? (/词：(.+)$/.exec(rest)?.[1] ?? '').trim().split(/\s+/u).filter(Boolean)
      : []
    out.push({
      startSeq,
      endSeq,
      title,
      opening,
      ending,
      ...(summary === '' ? {} : { summary }),
      text: source,
      time: '',
      carried: isKeyword ? 2 : 1,
      carriedKeywords,
      cards: cardsInText(source),
    })
  }
  return out
}

export function pointerize(entries) {
  return entries.map((entry) =>
    entry.kind === 'checkpoint'
      ? {
          seq: entry.seq,
          text: `${BLOCK_HEAD} seq ${entry.seq}] 更早的检查点，正文已折成指针，原文按 seq ${entry.seq} 取回`,
          kind: 'text',
          // 给统计一个明确标记：检查点指针不是近段原文，不能拿去填 nearRawBlocks
          // （2026-12-14 修：带卡片的检查点块只剩指针时曾被误算成原文块）。
          pointer: true,
        }
      : entry,
  )
}


/**
 * 把一行裁到 token 上限以内（按 estimate 自己的刻度二分，不猜字符比）。
 * 2026-11-26：这是「单行成本封顶」的实现——中段事实行、远段关键词行各自限长，
 * 省下来的预算按同一条二分自动还给近段原文（keep 会自然变大）。
 * 只裁「新生成」的行；已冻结的行（上一次投影留下的）绝不重裁，否则前缀会漂。
 * @param text - 行文本。
 * @param cap - token 上限；<=0 表示不裁。
 * @param estimate - 估算函数。
 * @returns 裁剪后的文本。
 */
function capLine(text, cap, estimate) {
  const source = String(text ?? '')
  // 白名单：handoff 卡片进事实行时不吃 factCap / keywordCap（2026-12-04 主人定）。
  // 必须放在这里而不是只在 cappedLine 里——plan 的 costOf 也用 capLine 计价，
  // 两处若不一致，规划按 30 字装、实际写出 200 字，块会被降级成指针。
  if (source.startsWith(HANDOFF_HEAD)) return source
  if (!(cap > 0)) return text
  // 2026-12-11：卡片现在附在事实/关键词行后面（事实+/关键词+），裁行时不许裁到卡——
  // 把卡片整段切出来，只对正文部分计预算，卡片原样接回去。
  const cardAt = source.indexOf(`\n${HANDOFF_HEAD}`)
  if (cardAt >= 0) {
    const body = source.slice(0, cardAt)
    const cards = source.slice(cardAt + 1)
    // 卡片不计入这一行的预算（"卡片行按 0 计入档额"），所以只按 cap 裁正文，卡片原样接回。
    const keptBody = estimate(body) <= cap ? body : capLine(body, cap, estimate)
    return `${keptBody}\n${cards}`
  }
  if (estimate(source) <= cap) return source
  let lo = 0
  let hi = source.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (estimate(source.slice(0, mid)) <= cap - 1) lo = mid
    else hi = mid - 1
  }
  return `${source.slice(0, Math.max(0, lo - 1))}…`
}

/**
 * 主投影函数。
 * @param input - `entries`（编译器输出）、`blocks`、`targetTokens`、`estimate`、`nearBlocks`、`engine`。
 * @returns `{ entries, stats }`。
 */
export function projectRegion(input) {
  const entries = pointerize(Array.isArray(input.entries) ? input.entries : [])
  const blocks = Array.isArray(input.blocks) ? input.blocks : []
  const estimate = input.estimate ?? ((text) => String(text ?? '').length)
  const targetTokens = Math.max(0, Number(input.targetTokens ?? 0))
  const nearBlocks = Math.max(1, Number(input.nearBlocks ?? 3))
  const farWords = Math.max(1, Number(input.farWords ?? 6))
  // 近段上限与远段上限都可配；越界时夹到 0.1–1，宁可不生效也不要算出怪比例。
  const clampShare = (value, fallback) => {
    const n = Number(value ?? fallback)
    if (!Number.isFinite(n)) return fallback
    return Math.min(1, Math.max(0.1, n))
  }
  const farShare = clampShare(input.farShare, DEFAULT_FAR_SHARE)
  // 单行成本封顶（0 = 不裁）。中段事实行、远段关键词行各自限长。
  const factCap = Math.max(0, Number(input.factCap ?? 0))
  const keywordCap = Math.max(0, Number(input.keywordCap ?? 0))

  // 2026-12-09：事件策略（strategy='event'）。设计见 h-lab/jiyu-v2-event-plan.md：
  // 三段定长 FIFO —— 近段原文 79% / 中段事件 15% / 关键词 5%（结构约 1%），
  // 降级只在末尾发生，一次只降一级。默认 legacy，行为与 1.4.3 完全一致。
  const strategy = input.strategy === 'event' ? 'event' : 'legacy'
  const shareOf = (value, fallback) => {
    const n = Number(value ?? fallback)
    if (!Number.isFinite(n) || n <= 0) return fallback
    return Math.min(1, n)
  }
  // 卡片预留（2026-12-09 主人定）：卡只跟"近段原文"抢预算，不占中段/关键词的额度。
  // 块摘要（可选，2026-12-09）：key = "起-止"，value = 模型写的一句话。
  // 有就用它当事件行正文（更准、可检索），没有就退回两行句式（factLine）。
  const summaries = input.summaries instanceof Map ? input.summaries : new Map()
  // 模型判定的"可合并"对：键是**前一条**事件的区间（${from}-${to}）。
  // 给了它就只按它并，不再用词重合猜；没给（摘要关着）才退回词重合。
  // Map<前一条键, 后一条键>：模型批准的那一对，两条都要对上才能并。
  const mergeKeys = input.mergeKeys instanceof Map ? input.mergeKeys : (input.mergeKeys instanceof Set ? input.mergeKeys : null)
  // 模型对"合并后的那一对"重写的一句话：键是合并后的区间 ${a.from}-${b.to}。
  const mergedSummaries = input.mergedSummaries instanceof Map ? input.mergedSummaries : new Map()
  const summaryOf = (from, to) => String(summaries.get(blockKey(from, to)) ?? '')
  const handoffReserve = strategy === 'event' ? Math.max(0, Number(input.handoffReserve ?? 0) || 0) : 0
  const nearShare = strategy === 'event' ? shareOf(input.nearShare, 0.79) : 1
  const midShare = strategy === 'event' ? shareOf(input.midShare, 0.15) : 0
  const keywordShare = strategy === 'event' ? shareOf(input.keywordShare, 0.05) : 0

  if (blocks.length === 0) {
    const tokens = entries.reduce((sum, entry) => sum + estimate(entry.text), 0)
    return { entries, stats: { tokens, near: entries.length, mid: 0, far: 0, blocks: 0, indexWords: 0 } }
  }

  // 条目按块分桶；落在块外的（比如检查点指针）留到 near 桶尾部。
  const buckets = blocks.map(() => [])
  const loose = []
  // 正常来自 assignBlocks 的块按 seq 连续有序，二分定位是 O(log B)；
  // 外部直接调用若传入乱序/重叠块，则退回线性扫描，保持旧行为。
  const blocksAreOrdered = blocks.every((block, index) => {
    const start = Number(block?.startSeq)
    const end = Number(block?.endSeq)
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false
    return index === 0 || Number(blocks[index - 1].endSeq) <= start
  })
  const blockIndexFor = (seq) => {
    if (!blocksAreOrdered) {
      return blocks.findIndex((block) => seq >= Number(block.startSeq) && seq < Number(block.endSeq))
    }
    let lo = 0
    let hi = blocks.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const block = blocks[mid]
      if (seq < Number(block.startSeq)) hi = mid - 1
      else if (seq >= Number(block.endSeq)) lo = mid + 1
      else return mid
    }
    return -1
  }
  // 2026-12-06（主人定）：每个回合一行时间戳，正文不动。
  // 单独成行而不是拼进正文，重投影才逐字节稳定（前缀缓存），也有利于按 seq 取回原文。
  const STAMP_ONLY = /^\[\d{2}-\d{2} \d{2}:\d{2}\]$/
  for (const entry of entries) {
    // 上一轮投影注入的纯时间戳行：丢掉，这一轮按同样位置重新生成。
    if (STAMP_ONLY.test(String(entry.text ?? '').trim())) continue
    const index = blockIndexFor(Number(entry.seq))
    if (index >= 0) buckets[index].push(entry)
    else loose.push(entry)
  }

  // 上一次投影留下的块行：同一块的文字逐字节沿用，不重写。
  // append-only 的关键——已进过窗口的块一旦重写，前缀缓存作废，早期内容也跟着漂。
  const frozen = new Map()
  for (const entry of entries) {
    // 检查点指针只是折叠占位，不是该块上一轮的事实/关键词行，不能拿来冻结这一轮；
    // 否则带新卡的检查点块即使被踢出近段，也会被指针冻住，卡片正文还是出不来（2026-12-14 修）。
    if (entry.pointer === true) continue
    const span = blockSpanOf(entry?.text)
    if (span === null) continue
    frozen.set(span.start, { end: span.end - 1, text: String(entry.text) })
  }
  const frozenLine = (block, fallback) => {
    const hit = frozen.get(Number(block.startSeq))
    if (hit !== undefined && hit.end === Number(block.endSeq) - 1) return hit.text
    return fallback
  }
  /** 新行才裁；冻结行原样返回（裁了就等于改写已进过窗口的内容）。 */
  const cappedLine = (block, fallback, cap) => {
    const hit = frozen.get(Number(block.startSeq))
    if (hit !== undefined && hit.end === Number(block.endSeq) - 1) return hit.text
    // carryText 解析出来的继承行也不在 entries 里；只要本轮仍沿用原行，就同样冻结。
    const carried = carriedSourceLine(block)
    if (block?.carried !== undefined && carried !== '' && String(fallback) === carried) return carried
    return capLine(fallback, cap, estimate)
  }

  /**
   * 按「最近 keep 块保原文」投一次。
   * @param keep - 最近几块保原文。
   * @returns `{ entries, stats }`。
   */
  const build = (keep, forcedNearStart) => {
    let nearStart = Number.isInteger(forcedNearStart) ? Math.max(0, Math.min(blocks.length, forcedNearStart)) : Math.max(0, blocks.length - keep)
    // 继承块里，只有 carried=0（上一轮原文）能带原文条目进近段。
    // carried=1/2 没有原文，仍要先让给中段/远段；否则它们落进近段会变成空壳。
    const firstNearEligible = blocks.findIndex((block, index) =>
      block.carried === undefined || (Number(block.carried) === 0 && buckets[index].length > 0))
    const carriedPrefix = firstNearEligible < 0 ? blocks.length : firstNearEligible
    nearStart = Math.max(nearStart, carriedPrefix)
    // 边界 handoff 的 age=0 卡片必须进中段（和 legacy 的 tierOf 同一条保护）：
    // 否则卡片块留在近段只会剩检查点指针，卡片正文进不了上下文。
    // 近段是连续后缀，把起点推到最后一张新卡之后；新卡通常就在旧检查点位置。
    const lastFreshCard = blocks.reduce((last, block, index) => (freshHandoffText(block) !== '' ? index : last), -1)
    if (lastFreshCard >= nearStart) nearStart = lastFreshCard + 1
    /** 近段 token 预算：份额 − 卡片预留 − 块外条目。两处（复核与事件分档）共用这一个口径。 */
    const nearBudget = () =>
      Math.max(0, Math.floor(targetTokens * nearShare) - handoffReserve - loose.reduce((sum, entry) => sum + estimate(entry.text), 0))
    /** 从 start 往后的近段条目（含时间戳行与块外条目）。 */
    const nearOf = (start) => {
      const list = []
      for (let i = start; i < blocks.length; i += 1) {
        const roster = buckets[i]
        // 2026-12-06：回合的第一条前面插一行纯时间戳，正文不动。
        // 单独成行而不是拼进正文，是为了让重投影逐字节稳定（前缀缓存），
        // 验收脚本「重投一次逐字节不变」盯的就是这条。
        const time = stamp(blocks[i]?.time)
        if (time !== '' && roster.some((entry) => String(entry.text ?? '').trim() !== '')) {
          list.push({ seq: Number(blocks[i].startSeq), text: `[${time}]`, kind: 'stamp' })
        }
        list.push(...roster)
      }
      list.push(...loose)
      return list
    }
    let nearEntries = nearOf(nearStart)
    // 事件策略：近段按 token 硬预算。前面的估算和实际渲染可能差一点（时间戳、块外条目），
    // 所以这里按真渲染出来的行复核，超了就把最旧的块整体降级（不切半块）。
    if (strategy === 'event' && targetTokens > 0) {
      const nearCap = nearBudget()
      // 2026-12-09 修（审查 F10）：原来留了一手「最后一块必须留在近段」，
      // 于是单块就超过预算时，输出会塌成一行指针（什么都读不出）。
      // 事件策略里允许近段为空：宁可让那块整体降成事件行，也不要只留指针。
      let guard = 0
      while (nearEntries.reduce((sum, entry) => sum + estimate(entry.text), 0) > nearCap && nearStart < blocks.length && guard <= blocks.length) {
        nearStart += 1
        nearEntries = nearOf(nearStart)
        guard += 1
      }
    }

    // 当前话题：拿最近几块的关键词当「正在干的事」，远处的块据此提档。
    const queryWords = [...new Set(blocks.slice(nearStart).flatMap((block) => blockKeywords(block, 10)))].slice(0, 24)

  /**
   * 事件策略的中段/远段：把近段之外的块按时间升序排成事件行，
   * 装不下时先让模型判相邻两条能不能并（没模型就不并），仍装不下就把最旧的降成关键词行；
   * 关键词行超出份额就从最旧开始出局，只留一行界桩。降级只降"上一轮已经是事实行"的继承块，
   * 本轮新块最多到事实行（2026-12-11 主人定：一块一次只降一档）。
   */
  /**
   * 事件行正文：有摘要用摘要（一句话），否则退回两行句式（『用户』/↑『助手』）。
   * 摘要行不套 factCap：prompt 让它写 60（合并 80）字，而 factCap 60 token 减去行头只剩约 51 字，
   * 按上限写必被截尾，被截掉的正好是句末的数字（2026-12-09 审计 F6）。
   * 只留一道 200 字的安全阀，防模型写飞。
   */
  // 2026-12-11：模型不再按 60 字写，实测五回合摘要 367 字——200 的安全阀会在半句处截断。
  // 抬到 480：够五回合把数字/纠正/结论都写进去，又能在中段份额里装下（20 组 ≈ 8k token）。
  const SUMMARY_LINE_CAP = 480
  const eventBody = (block, summary) => {
    // 继承的事实行只要本轮仍留在事实档，就逐字节沿用；只有真正降级时才重写。
    const carried = carriedSourceLine(block)
    if (Number(block.carried) === 1 && carried !== '') return carried
    const said = summary === undefined ? (summaryOf(Number(block.startSeq), Number(block.endSeq) - 1) || String(block.summary ?? '')) : summary
    if (said !== '') {
      const line = summaryLine(Number(block.startSeq), Number(block.endSeq) - 1, said)
      return Array.from(line).length <= SUMMARY_LINE_CAP ? line : clipLine(line, SUMMARY_LINE_CAP - 1)
    }
    return cappedLine(block, factLine(block, { withEnding: true }), factCap)
  }

  const buildEventTiers = () => {
    const midCap = Math.floor(targetTokens * midShare)
    const keywordCapTokens = Math.floor(targetTokens * keywordShare)
    // 卡片随段落走（2026-12-09 主人定）：卡片内容始终完整，降的只是它挂在哪一层。
    // 原文+卡 → 事实+卡（age 0→1）→ 关键词+卡（age→2）→ 变成界桩时随段一起折掉。
    // 卡片只从 block.cards（检查点节点里的真卡）取，不扫正文（2026-12-10 修）。
    const cardOf = (block) => anyCardText(block)
    const events = []
    const keywordRows = []
    for (let i = 0; i < nearStart; i += 1) {
      const block = blocks[i]
      // 上一轮已经是关键词行的块直接留在关键词层，禁止“回档”成事实行。
      // 只有原档 1 的继承块才从中段开始，本轮最多再降到关键词。
      if (Number(block.carried) === 2) {
        keywordRows.push({
          seq: Number(block.startSeq),
          text: carriedSourceLine(block) || cappedLine(
            block,
            keywordLine(block, blockKeywords(block, farWords)),
            keywordCap,
          ),
          justDemoted: false,
          hasCard: cardOf(block) !== '',
        })
        continue
      }
      const card = cardOf(block)
      events.push({
        block,
        startSeq: Number(block.startSeq),
        endSeq: Number(block.endSeq) - 1,
        time: block.time,
        title: String(block.title ?? ''),
        tools: Array.isArray(block.tools) ? block.tools.filter((t) => String(t ?? '') !== '') : [],
        notes: Array.isArray(block.notes) ? block.notes.filter((n) => String(n ?? '') !== '') : [],
        opening: String(block.opening ?? ''),
        replySeq: Number(block.replySeq ?? 0),
        ending: String(block.ending ?? ''),
        // 卡片跟段走：事件层把 age 往前推一级（0→1）；推不动就原样保留。
        // 有块摘要时用它当事件行正文：摘要只描述这一段，卡片仍单独成行。
        // 2026-12-11（主人定）：卡片不再替换事实行，改成附在事实行后面（事实+）。
        text: eventBody(block),
        hasCard: card !== '',
        summary: summaryOf(Number(block.startSeq), Number(block.endSeq) - 1),
        // 每条事件最多参与一次合并（主人 2026-12-09 定）：合并只该是"两条说一件事"，
        // 不能连锁成四合一——那是摘要，不是降级。
        merges: 0,
      })
    }
    // 合并两条相邻事件：保留较早那句话当标题，收尾取较晚那条，工具取并集。
    const mergePair = (a, b) => {
      const block = {
        startSeq: a.startSeq,
        endSeq: b.endSeq + 1,
        time: a.time,
        title: a.title,
        tools: [...new Set([...a.tools, ...b.tools])].slice(0, 3),
        notes: [...a.notes, ...b.notes].slice(-2),
        // 起手必须跟标题同一个回合：标题取的是较早那块你的话（a.title），
        // 起手若取 b，读起来就变成「A 问、我答 B」——对不上（2026-12-11 主人指出）。
        opening: a.opening,
        ending: b.ending,
      }
      return {
        block: { ...block, startSeq: a.block.startSeq, endSeq: b.block.endSeq },
        startSeq: a.startSeq,
        endSeq: b.endSeq,
        time: a.time,
        title: a.title,
        tools: block.tools,
        notes: block.notes,
        opening: a.opening,
        ending: b.ending,
        // 合并后的正文优先用模型重写的那句（同一件事合成一句，比"A；B"短），
        // 拿不到才退回直接拼接（见 lib/event-merge.js mergeSentences）。
        text: eventBody(
          { startSeq: a.startSeq, endSeq: b.endSeq + 1 },
          mergedSummaries.get(`${a.startSeq}-${b.endSeq}`) ?? [a.summary, b.summary].filter((x) => x !== '' && x !== undefined).join('；'),
        ),
        summary: [a.summary, b.summary].filter((x) => x !== '' && x !== undefined).join('；'),
        merges: Math.max(Number(a.merges ?? 0), Number(b.merges ?? 0)) + 1,
        hasCard: false,
      }
    }
    let list = events
    let total = list.reduce((sum, event) => sum + estimate(event.text), 0)
    const demoted = []
    let guard = 0
    while (total > midCap && list.length > 0 && guard < 2000) {
      guard += 1
      let merged = false
      for (let i = 0; i + 1 < list.length; i += 1) {
        if (list[i].hasCard || list[i + 1].hasCard) continue
        // 最多合并一次：已经并过的、或被并过的，都不再参与。
        if (Number(list[i].merges ?? 0) >= 1 || Number(list[i + 1].merges ?? 0) >= 1) continue
        // 只允许**首尾相接**的两条合并：并完区间必须连续。
        // 中间夹一条无关事件就不并——跨过去等于把别人的内容也圈进区间，
        // 取回时会白读，时间线也会错位（主人 2026-12-09 定）。
        if (Number(list[i].endSeq) + 1 !== Number(list[i + 1].startSeq)) continue
        if (mergeKeys !== null) {
          // 模型说能并的才并，而且必须并的是它给的那一对：
          // 只认前一条会在"中间隔着没摘要的块"时并错对象（2026-12-09 审计 F3）。
          const firstKey = eventKey(list[i].startSeq, list[i].endSeq)
          const secondKey = eventKey(list[i + 1].startSeq, list[i + 1].endSeq)
          if (mergeKeys instanceof Map) {
            if (mergeKeys.get(firstKey) !== secondKey) continue
          } else if (!mergeKeys.has(firstKey)) {
            continue
          }
        } else {
          // 2026-12-11 主人定：不再用规则合并（共享词 ≥50% 判不准，会并错）。
          // 没有模型给的合并对，就不合并，直接降级。
          // （原先这里还有一条 sharedRatio ≥0.5 的分支，mergeKeys === null 已经先 continue，
          //   那条永远走不到，已删——留着会让人以为规则合并还在。）
          continue
        }
        const pair = mergePair(list[i], list[i + 1])
        total -= estimate(list[i].text) + estimate(list[i + 1].text)
        list.splice(i, 2, pair)
        total += estimate(pair.text)
        merged = true
        break
      }
      // 合并也救不下：把最旧的一条降成关键词（不跳条，保证时间轴上没有空洞）。
      if (!merged) {
        // 逐级退（2026-12-11 主人定）：本轮新块上一轮还在原文里（原档 0），
        // 这一次最多落到事实行，不许在同一次压缩里直接降到关键词；
        // 只有上一轮已经是事实行的继承块（carried=1）才允许降。
        const idx = list.findIndex((event) => Number(event.block?.carried) === 1)
        if (idx < 0) {
          midOverflowTokens = Math.max(0, total - midCap)
          break
        }
        const [target] = list.splice(idx, 1)
        if (target === undefined) break
        demoted.push(target)
        total -= estimate(target.text)
      }
    }
    if (process.env.JIYU_DEBUG_EVENT === '1') {
      console.error('[event tiers]', JSON.stringify({ events: events.length, mid: list.length, demoted: demoted.length, cards: events.filter((e) => e.hasCard).length }))
    }
    for (const event of list) {
      // 带卡的行走 kind='handoff'：后面裁剪时不许它让位（"印象"最后才丢）。
      midItems.push(event.hasCard ? { seq: event.startSeq, text: event.text, kind: 'handoff' } : { seq: event.startSeq, text: event.text })
    }
    // 2026-12-09 修（审查 F3）：tiers 只在 legacy 分支里 push，event 下 jiyu_inspect
    // 的「每块落在哪一档」整块消失。这里把 event 覆盖到的块都登记上，
    // 最终档位仍由 build 尾部按"真发出去的行"重算（三档判断逻辑不变）。
    for (let i = 0; i < nearStart; i += 1) {
      const block = blocks[i]
      tiers.push({
        start: Number(block.startSeq),
        end: Number(block.endSeq) - 1,
        tier: Number(block.carried) === 2 ? 2 : 1,
        reason: Number(block.carried) === 2 ? 'carried-keyword' : cardOf(block) !== '' ? 'handoff' : 'time',
        marks: hardMarks(block),
      })
    }
    for (const event of demoted) {
      // 卡片已在 keywordLine 里随行附上（关键词+），这里不再单独压一行卡片。
      // 这一轮刚从事实行降下来的（继承块原档 1）：记一笔，本轮不许再被淘汰——
      // 否则就是"事实行一步跳到界桩"，越过了关键词那一轮（2026-12-11 回放抓到的越级）。
      const justDemoted = Number(event.block?.carried) === 1
      keywordRows.push({
        seq: event.startSeq,
        text: cappedLine(
          event.block,
          keywordLine(event.block, blockKeywords(event.block, farWords)),
          keywordCap,
        ),
        justDemoted,
        hasCard: cardOf(event.block) !== '',
      })
    }
    keywordRows.sort((a, b) => a.seq - b.seq)
    let keywordTotal = keywordRows.reduce((sum, row) => sum + estimate(row.text), 0)
    // 关键词层溢出：从最旧的普通行开始出局；卡片行放到最后才动（"印象"最不该先丢）。
    const gone = []
    // 只淘汰"上一轮就已经是关键词行"的；这一轮刚降下来的宁可留着（略微超预算），
    // 也不在本轮直接淘汰——否则就是越级（2026-12-11 回放抓到的那次）。
    const dropOne = () => {
      // 先淘汰没有卡片的普通行；卡片行最后才让位。
      let index = keywordRows.findIndex((row) => row.justDemoted !== true && row.hasCard !== true)
      if (index < 0) index = keywordRows.findIndex((row) => row.justDemoted !== true)
      if (index < 0) {
        // 只剩"刚降下来的"行：让位结束，记账为越级压力（bypassed）。
        bypassedCount += 1
        return false
      }
      const [row] = keywordRows.splice(index, 1)
      if (row === undefined) return false
      keywordTotal -= estimate(row.text)
      if (row.hasCard !== true) gone.push(row.seq)
      return true
    }
    let guardKeyword = 0
    while (keywordRows.length > 0 && keywordTotal > keywordCapTokens && guardKeyword < 5000) {
      guardKeyword += 1
      if (!dropOne()) break
    }
    if (gone.length > 0) {
      const cut = keywordRows.length > 0 ? keywordRows[0].seq : Number(blocks[0]?.startSeq ?? 0) + 1
      keywordRows.unshift({
        seq: Math.max(0, cut - 1),
        text: `${BLOCK_HEAD} 更早的 ${gone.length} 块只在日志：seq < ${cut}，用 jiyu_recall 取回]`,
      })
    }
    farItems.push(...keywordRows)
  }

    const midItems = []
    const farItems = []
    const keywordIndex = new Map()
    const tiers = []
    // 关键词层被逼着淘汰"这一轮刚降下来的行"的次数（真越级，2026-12-11）。
    let bypassedCount = 0
    // 想降却没资格降（本轮新块不许跨级到关键词）而多出来的 token，记账用。
    let midOverflowTokens = 0
    if (strategy === 'event') {
      buildEventTiers()
    } else
    for (let i = 0; i < nearStart; i += 1) {
      const block = blocks[i]
      const tier = tierOf(i, blocks.length, keep, block, queryWords)
      // 2026-11-27 修：报告里 summary 数的是「真发出去的行」（mid/far），
      // blocks 原来记的是「计划给哪档」，两处口径不同——实测那次 summary 写
      // 42 事实 / 39 关键词，blocks 却是 41/40，差的那块是计划给指针、渲染
      // 时提不出词改留事实行。现在按落地的那一档记，两处从同一个账本出。
      let placed = tier
      if (tier === 1) {
        const carried = carriedSourceLine(block)
        const text = Number(block.carried) === 1 && carried !== ''
          ? carried
          : factLine(block, { withEnding: true })
        midItems.push({ seq: block.startSeq, text: cappedLine(block, text, factCap) })
        tiers.push({
          start: block.startSeq,
          end: block.endSeq - 1,
          tier: placed,
          reason: explainTier(i, blocks.length, keep, block, queryWords),
          marks: hardMarks(block),
        })
        continue
      }
      const words = blockKeywords(block, farWords)
      if (words.length === 0 && Number(block.carried) !== 2) {
        // 提不出词（块太短、整块都是工具输出）：别留空壳，退一步留事实行，
        // 至少写清标题、动过什么、收尾说了什么；实在什么都没有才只留指针。
        const text = hasFactContent(block)
          ? factLine(block, { withEnding: true })
          : `${BLOCK_HEAD} seq ${block.startSeq}-${block.endSeq - 1}] 原文按 seq 取回`
        midItems.push({ seq: block.startSeq, text: cappedLine(block, text, factCap) })
        placed = 1
        tiers.push({
          start: block.startSeq,
          end: block.endSeq - 1,
          tier: placed,
          reason: explainTier(i, blocks.length, keep, block, queryWords),
          marks: hardMarks(block),
        })
        continue
      }
      // 逐条装用的优先级：work*10 + related（硬的当主序，软的当次序）。
      // 与 tierOf 不同，这里不升档、只排序——升档会让中段变大，改动面太大。
      const related = relatedTier(block, queryWords) === 1 ? 1 : 0
      const work = isWorkBlock(block) ? 1 : 0
      const keywordText = Number(block.carried) === 2 && carriedSourceLine(block) !== ''
        ? carriedSourceLine(block)
        : keywordLine(block, words)
      farItems.push({ seq: block.startSeq, text: cappedLine(block, keywordText, keywordCap), priority: work * 10 + related })
      placed = 2
      tiers.push({
        start: block.startSeq,
        end: block.endSeq - 1,
        tier: placed,
        reason: explainTier(i, blocks.length, keep, block, queryWords),
        marks: hardMarks(block),
      })
      for (const word of words) {
        const list = keywordIndex.get(word) ?? []
        list.push([block.startSeq, block.endSeq - 1])
        keywordIndex.set(word, list)
      }
    }

    const estimateAll = (list) => list.reduce((sum, entry) => sum + estimate(entry.text), 0)
    // 卡片行按 0 计入档额：它们的 token 由近段的预留支付（主人定：只有原文最宽裕）。
    const billable = (list) => list.filter((entry) => entry.kind !== 'handoff')
    const billableTokens = (list) => estimateAll(billable(list))
    const nearTokens = estimateAll(nearEntries)
    const midTokens = billableTokens(midItems)
    const farTokens = billableTokens(farItems)
    const indexLine = buildIndexLine(keywordIndex)
    const indexTokens = indexLine === null ? 0 : estimate(indexLine.text)

    let out = []
    // 2026-12-06：整份装得下时也要看远段占比。以前这里只要总量不超就直接全装，
    // 远段能吃到 target 的 30%+（实测 287/900），把「远段最多 15%」这条设计绕过去了。
    const farHardCap = Math.floor(targetTokens * farShare)
    const farFitsShare = targetTokens <= 0 || farTokens <= farHardCap
    if (targetTokens <= 0 || (nearTokens + midTokens + farTokens + indexTokens <= targetTokens && farFitsShare)) {
      out = [...midItems, ...farItems, ...nearEntries]
      if (indexLine !== null) out.push(indexLine)
    } else if (nearTokens + midTokens + indexTokens <= targetTokens) {
      // 2026-11-25 为什么改：以前这里是「远段整份装不下就整段丢」，超 20 字符和超 2 万
      // 一样归零。实测那次 target 68,812、压完 64,504，箱子还空 4.3k，远段 15 条只要
      // 约 1.4k——多超一点就全没了。现在按剩余空间逐条装，装不下就停（不跳着装，
      // 否则关键词行在时间轴上留空洞，取回时判不清边界）。
      const ordered = [...farItems].sort(
        (a, b) => (Number(b.priority ?? 0) - Number(a.priority ?? 0)) || Number(b.seq) - Number(a.seq),
      )
      // 硬上限：远块特别多时逐条装会把近段吃穿，所以最多吃到 target × farShare。
      const farBudget = Math.min(Math.floor(targetTokens * farShare), targetTokens - midTokens - indexTokens)
      const picked = []
      let used = 0
      if (farBudget >= MIN_FAR_LINE) {
        for (const item of ordered) {
          const cost = estimate(item.text)
          if (used + cost > farBudget) break
          picked.push(item)
          used += cost
        }
      }
      out = [...midItems, ...picked, ...nearEntries]
      if (indexLine !== null) out.push(indexLine)
    } else if (nearTokens + midTokens <= targetTokens) {
      // 中段也超：丢索引，中段保留事实行。
      out = [...midItems, ...nearEntries]
    } else {
      // 近段自己就超：只留近段，交给 vcc 的 cap 裁剪。
      out = [...nearEntries]
    }

    const nearSet = new Set(nearEntries)
    const midSet = new Set(midItems)
    const farSet = new Set(farItems)

    /** 每块的最小落脚点（一行 `原文按 seq 取回` 指针）。 */
    const pointerOf = (block) =>
      frozenLine(block, `${BLOCK_HEAD} seq ${block.startSeq}-${block.endSeq - 1}] 原文按 seq 取回`)

    /**
     * 当前这批行还盖住了哪些块；没盖住的块要补指针。
     *
     * 2026-11-27：一开始写成「每轮重扫全部条目 × 全部块」，2000 块的真实规模下
     * 是 O(条目 × 块)、还要在裁的每一轮重跑——投影跑在 agent/pre-step 里，是同步的，
     * 这条必须一次算好再增量维护。现在按 seq 二分一次，之后每丢一条只减它所属块的计数。
     */
    /**
     * 一行盖住了哪些块。合并事件的行头是 `[块 seq 1-48]`，它顶的是 5 个块，
     * 不能只算起始块——否则其余块会被补一行冗余指针（2026-12-09 审查 F1 实测：1 行 43t 事件 + 4 行指针）。
     * 块按 startSeq 有序，先二分到第一个可能相交的块，再顺序扫到右端。
     */
    const coveredIndices = (entry) => {
      const text = String(entry?.text ?? '')
      const span = blockSpanOf(text)
      if (span === null) {
        const index = blockIndexFor(Number(entry.seq))
        return index >= 0 ? [index] : []
      }
      const from = span.start
      const to = span.end - 1
      let lo = 0
      let hi = blocks.length - 1
      let first = blocks.length
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (Number(blocks[mid].startSeq) >= from) {
          first = mid
          hi = mid - 1
        } else lo = mid + 1
      }
      const list = []
      for (let i = Math.max(0, first - 1); i < blocks.length; i += 1) {
        const block = blocks[i]
        if (Number(block.endSeq) - 1 < from) continue
        if (Number(block.startSeq) > to) break
        list.push(i)
      }
      return list
    }
    const hitCount = new Array(blocks.length).fill(0)
    for (const entry of out) {
      for (const index of coveredIndices(entry)) hitCount[index] += 1
    }
    const pads = []
    let padTokens = 0
    const syncPads = () => {
      for (let i = 0; i < blocks.length; i += 1) {
        if (hitCount[i] > 0) continue
        if (pads[i] !== undefined) continue
        pads[i] = { seq: blocks[i].startSeq, text: pointerOf(blocks[i]) }
        padTokens += estimate(pads[i].text)
      }
    }
    syncPads()
    let outTokens = estimateAll(out)
    while (targetTokens > 0 && outTokens + padTokens > targetTokens) {
      // 让的顺序按引擎分：
      //   time（二分）沿用老行为，先牺牲近段原文——它的分支已先装好中/远段；
      //   plan 的设计是「原文优先」，块多时如果先让近段，就退化成一条原文都不留
      //   （审查 B1 的实质）。所以 plan 先让远段、再让事实行，最后才动原文。
      // 只剩 plan 一条路：先让远段、再让事实行，最后才动原文。
      // 2026-12-09：卡片行不参与让位——"印象"这一层是最后才该丢的东西。
      const removable = (entry) => entry.kind !== 'handoff'
      // 旧实现每丢一条都 find + filter 整份 out，极端情况下是 O(n²)。
      // 三类候选的优先级固定，先一次排好，再增量记账、最后统一过滤。
      const present = new Set(out)
      const removalOrder = [
        ...farItems,
        ...midItems,
        ...nearEntries,
      ].filter((entry) => present.has(entry) && removable(entry))
      const removed = new Set()
      for (const victim of removalOrder) {
        if (outTokens + padTokens <= targetTokens) break
        if (removed.has(victim)) continue
        removed.add(victim)
        outTokens -= estimate(victim.text)
        for (const index of coveredIndices(victim)) {
          hitCount[index] = Math.max(0, hitCount[index] - 1)
          if (hitCount[index] === 0 && pads[index] === undefined) {
            pads[index] = { seq: blocks[index].startSeq, text: pointerOf(blocks[index]) }
            padTokens += estimate(pads[index].text)
          }
        }
      }
      if (removed.size > 0) out = out.filter((entry) => !removed.has(entry))
      if (removed.size === 0) break
    }
    out.push(...pads.filter((pad) => pad !== undefined))
    const outSet = new Set(out)
    // 报告口径：tiers 原来记的是「计划给哪一档」，裁剪/补指针之后会和真发出去的行
    // 不一致（审查 B3：summary 写 mid 0/far 0，报告 117 块全标成事实行）。
    // 现在按最终 out 里真实存在的那一行重新定档：词行=2、事实行=1、只剩指针=0。
    const bySeq = new Map()
    for (const entry of out) {
      const seq = Number(entry.seq)
      if (!bySeq.has(seq)) bySeq.set(seq, [])
      bySeq.get(seq).push(String(entry.text ?? ''))
    }
    // 卡片行不以「[块」开头，纯文本判档会把它当成"只剩指针"。先记下哪些落点有卡片。
    const seqHasCard = new Set()
    for (const entry of out) {
      if (entry.kind === 'handoff') seqHasCard.add(Number(entry.seq))
    }
    for (const tier of tiers) {
      const texts = bySeq.get(Number(tier.start)) ?? []
      // 2026-12-06 修：keywordLine 加了话题前缀后形如 `] 「话题」 词：…`，旧匹配 `'] 词：'`
      // 认不出，关键词块被误标成事实行。事实行/指针行都以「原文按 seq 取回」收尾，关键词行没有；
      // 据此区分，兼容新旧两种关键词行格式。
      if (texts.some((text) => text.startsWith(BLOCK_HEAD) && !text.includes('原文按 seq 取回'))) tier.tier = 2
      else if (texts.some((text) => text.startsWith(BLOCK_HEAD))) tier.tier = 1
      else if (seqHasCard.has(Number(tier.start))) tier.tier = tier.tier === 2 ? 2 : 1
      else tier.tier = 0
    }

    out.sort((a, b) => Number(a.seq) - Number(b.seq))
    const tokens = estimateAll(out)
    // 2026-11-27：keep 以前报的是「请求保留几块」，预算裁剪之后可能比实际多。
    // 现在报真实值：近段里还有行落在它区间内的块才算保住了。
    // 2026-11-27 修（审查 B5）：指针也算「有行落在区间里」，于是只剩指针的块被报成
    // 保住了原文（实测 keep=10、实际原文条目 1）。现在只认原文条目。
    const rawSeqs = [...new Set(out.filter((entry) => nearSet.has(entry)).map((entry) => Number(entry.seq)))]
    // 真正留在近段的原文块范围：只认该块自己的 bucket 里还有条目既在 nearSet 里、
    // 又在最终 out 里（裁剪掉的不算）；时间戳/块外条目不算。这是下一轮检查点 source 要接回的原文块，不是 tiers。
    const nearRawBlocks = blocks
      .map((block, index) => ({ block, entries: buckets[index] }))
      .filter(({ block, entries }) => block.checkpointCard !== true && entries.some((entry) =>
        outSet.has(entry)
        && nearSet.has(entry)
        // 指针行、时间戳、卡片都不是原文条目：只剩它们时这块没有可继承的原文。
        && entry.pointer !== true
        && entry.kind !== 'stamp'
        && entry.kind !== 'handoff',
      ))
      .map(({ block }) => ({ start: Number(block.startSeq), end: Number(block.endSeq) - 1 }))
    let keptBlocks = 0
    // 2026-12-09 修（审查 F4）：event 下近段起点是 nearStart（按 token 预算算出来的），
    // 不是 legacy 的 blocks.length - keep，否则 keep 会报成 1。
    for (let i = nearStart; i < blocks.length; i += 1) {
      const block = blocks[i]
      if (rawSeqs.some((seq) => seq >= Number(block.startSeq) && seq < Number(block.endSeq))) keptBlocks += 1
    }
    // 2026-12-09 修（审查 F3）：tierTokens 原来报的是 trim 前的计划值（等于 demand），
    // 报告里"各档之和 = 实际输出"不成立。现在按真正留在 out 里的行重算。
    const actualTokens = (set) => out.filter((entry) => set.has(entry)).reduce((sum, entry) => sum + estimate(entry.text), 0)
    const rawTokensActual = actualTokens(nearSet)
    const factTokensActual = actualTokens(midSet)
    const keywordTokensActual = actualTokens(farSet)
    const indexTokensActual = indexLine !== null && out.includes(indexLine) ? estimate(indexLine.text) : 0
    // 下一轮要继承的生成行（事实/关键词）原文。只收真正发出去的行：
    // 近段原文由 rawBlocks 重建，不再从检查点正文里解析（2026-12-14 修）。
    const carriedLines = out
      .filter((entry) => midSet.has(entry) || farSet.has(entry))
      .map((entry) => String(entry?.text ?? ''))
      .filter((text) => text.startsWith('[块 seq ') || text.startsWith('『用户』'))
    return {
      entries: out,
      carriedLines,
      stats: {
        tokens,
        // 数的是真发出去的行，不是「算出来的」——否则报告会骗人
        near: out.filter((entry) => nearSet.has(entry)).length,
        mid: out.filter((entry) => midSet.has(entry)).length,
        far: out.filter((entry) => farSet.has(entry)).length,
        blocks: blocks.length,
        // 2026-11-27 修（审查 B6）：索引行只印前 INDEX_LIMIT 个词，这里原来报整个
        // keywordIndex.size（实测报 242、行里只有 24 个）。报告要和真发出去的行同口径。
        indexWords: indexLine !== null && out.includes(indexLine) ? Math.min(keywordIndex.size, INDEX_LIMIT) : 0,
        keep: keptBlocks,
        keepRequested: keep,
        // 2026-11-27：打包（裁到目标 + 补指针）之后 tokens 永远 ≤ 目标，
        // 二分若拿它当尺子，就会一路把 keep 抬到最大（实测 keep=23 把远段全挤掉）。
        // demand 是「不裁的话要多少」，二分拿它判断「这一档装不装得下」。
        demand: nearTokens + midTokens + farTokens + indexTokens,
        // 每档实际花掉多少 token：块数会骗人（块碎了原文块就多），字数是真账。
        tierTokens: { raw: rawTokensActual, fact: factTokensActual, keyword: keywordTokensActual, index: indexTokensActual, pads: Math.max(0, tokens - (rawTokensActual + factTokensActual + keywordTokensActual + indexTokensActual)) },
        // 这一轮刚降下来的关键词行被预算逼出局几次：0 才是干净的单向逐级退。
        bypassed: bypassedCount,
        // 近段里仍以原文条目存在的块范围（下一轮检查点接回原文用；不含只有时间戳/卡片的块）。
        nearRawBlocks,
        // 想降却没资格降（本轮新块不许跨级到关键词）而多出来的 token。
        midOverflow: midOverflowTokens,
        tiers: tiers.filter((tier) => out.some((entry) => Number(entry.seq) === Number(tier.start))),
      },
    }
  }

  // 从最小保留区开始，预算还有余就多保一段原文——「近的尽量保全」靠这一步，
  // 而不是写死「最近 3 块」。
  // 2026-11-22 为什么：原来是「从 nearBlocks 一路试到块数」，每试一次都重建一遍
  // 全部块的关键词，263 块的真实会话要 24.6 秒——而投影跑在 agent/pre-step 里，是同步的。
  // 二分之后同一份验收 3.0 秒。
  // 验：用真实 263 块会话手工对照；当前 test/ 没有 acceptance 脚本。
  // keep 越大、保留的原文越多。二分找「还能塞进预算的最大 keep」，
  // 比从 nearBlocks 一路试到块数少一个量级的构建次数。
  // 2026-11-28：二分已删，plan 是唯一路径。预算为 0 时退回最小保留区，
  if (strategy === 'event' && targetTokens > 0) {
    // 事件策略：近段按 token 预算（79%）从最新往回吃，不按块数规划。
    // loose（落在块外的条目，比如旧检查点指针）也算在近段预算里，否则近段会悄悄超 79%。
    const looseTokens = loose.reduce((sum, entry) => sum + estimate(entry.text), 0)
    const nearCap = Math.max(0, Math.floor(targetTokens * nearShare) - handoffReserve - looseTokens)
    let used = 0
    let start = blocks.length
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const time = stamp(blocks[i]?.time)
      const stampCost = time !== '' ? estimate(`[${time}]`) : 0
      const rosterCost = buckets[i].reduce((sum, entry) => sum + estimate(entry.text), 0)
      if (start < blocks.length && used + stampCost + rosterCost > nearCap) break
      used += stampCost + rosterCost
      start = i
    }
    if (process.env.JIYU_DEBUG_EVENT === '1') {
      console.error('[event estimate]', JSON.stringify({ target: targetTokens, nearCap, used, start, blocks: blocks.length, firstBlock: blocks[start]?.startSeq }))
    }
    return build(nearBlocks, start)
  }
  // 其余情况用 planProjection 一次算出 keep，再走同一个 build（渲染、冻结、
  // 落脚点、索引复用）。
  if (targetTokens > 0) {
    const costOf = (index, tier) => {
      const block = blocks[index]
      const frozenHit = frozen.get(Number(block.startSeq))
      if (tier === TIER_RAW) return (buckets[index] ?? []).reduce((sum, entry) => sum + estimate(entry.text), 0)
      if (tier === TIER_FACT) return estimate(frozenHit !== undefined ? frozenHit.text : capLine(factLine(block, { withEnding: true }), factCap, estimate))
      const words = blockKeywords(block, farWords)
      // 2026-11-27 修（审查 B1）：TIER_POINTER 这个档在 build 里真的只发一行
      // `原文按 seq 取回`（约 13 token），而这里原来按关键词行（约 37）计价。
      // 垫底价虚高 2.8 倍 → 块一多（实测 2000 块）plan 判定「连垫底都装不下」，
      // 直接 k=0：一条原文都不留，全部退成事实/关键词/指针。
      if (tier === TIER_POINTER) {
        const pointer = frozenHit !== undefined
          ? frozenHit.text
          : `${BLOCK_HEAD} seq ${block.startSeq}-${block.endSeq - 1}] 原文按 seq 取回`
        return estimate(pointer)
      }
      if (frozenHit !== undefined) return estimate(frozenHit.text)
      // 和 build 对齐：提不出词的块会被留成事实行（不是指针），这里必须按事实行算价，
      // 否则规划按便宜的指针价装，渲染出来却贵一截——0.4.24 实测超出目标 1.2% 就是这个。
      if (words.length === 0) {
        const text = hasFactContent(block) ? factLine(block, { withEnding: true }) : `${BLOCK_HEAD} seq ${block.startSeq}-${block.endSeq - 1}] 原文按 seq 取回`
        return estimate(capLine(text, factCap, estimate))
      }
      return estimate(capLine(keywordLine(block, words), keywordCap, estimate))
    }
    const planArgs = {
      blocks,
      target: targetTokens,
      indexCost: 0,
      factShare: Number(input.factShare ?? 0.2),
    }
    // 第一遍：按「指针价」估。第二遍：按第一遍的 keep 推出当前话题，
    // 把会被相关性/工具提档成事实行的块按事实行计价——否则规划以为它便宜。
    const first = planProjection({ ...planArgs, costOf })
    const planWords = [...new Set(blocks.slice(Math.max(0, blocks.length - first.k)).flatMap((block) => blockKeywords(block, 10)))].slice(0, 24)
    const costOfRepriced = (index, tier) => {
      if (tier !== TIER_POINTER) return costOf(index, tier)
      const block = blocks[index]
      if (block === undefined) return 0
      if (tierOf(index, blocks.length, first.k, block, planWords) !== 1) return costOf(index, tier)
      return estimate(capLine(factLine(block, { withEnding: true }), factCap, estimate))
    }
    const plan = planProjection({ ...planArgs, costOf: costOfRepriced })
    // 2026-11-27 修（审查 B1）：重定价那一遍会把「当前话题里会被提档成事实行」的块
    // 按事实行计价，块一多，光垫底就超预算 → 返回 k=0，一条原文都不留。
    // 实测 2000 块：time 留 274 块原文，plan 留 0。回退到第一遍（按真实指针价）算出的 k，
    // 至少保证「原文优先」这条设计没被计价方式吃掉。
    const chosen = plan.k > 0 ? plan : first
    if (process.env.JIYU_DEBUG_PLAN === '1') {
      console.error('[plan]', JSON.stringify({ target: targetTokens, first: first.k, repriced: plan.k, k: chosen.k, tokens: chosen.tokens }))
    }
    return build(chosen.k)
  }

  // 没有预算（target=0）时不做规划，保最小保留区。
  return build(nearBlocks)
}

/**
 * 全局关键词索引：词 → 出现在哪些远块（记区间，最多列 3 段）。
 * @param map - 词到 `[start, end]` 段数组。
 * @param limit - 最多几个词。
 * @returns 一条条目，没词时为 null。
 */
export const INDEX_LIMIT = 24

export function buildIndexLine(map, limit = INDEX_LIMIT) {
  const words = [...map.entries()]
    .filter(([, ranges]) => Array.isArray(ranges) && ranges.length > 0)
    .sort((x, y) => y[1].length - x[1].length || (x[0] < y[0] ? -1 : 1))
    .slice(0, limit)
  if (words.length === 0) return null
  const parts = words.map(([word, ranges]) => {
    const shown = ranges.slice(0, 3).map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`))
    return `${word}→${shown.join(',')}`
  })
  return {
    seq: words[0][1][0][0],
    text: `[关键词索引] ${parts.join('; ')}`,
    kind: 'note',
  }
}

/**
 * 解析索引行里的区间：`词→12-30,45; 词2→90`。
 * @param text - 索引行文本。
 * @returns `{ word, ranges: [start, end][] }[]`。
 */
export function parseIndex(text) {
  const out = []
  const body = String(text ?? '').replace(/^\[关键词索引\]\s*/, '')
  for (const part of body.split(';')) {
    const [word, rangesRaw] = part.split('→')
    if (word === undefined || rangesRaw === undefined) continue
    const ranges = []
    for (const chunk of rangesRaw.split(',')) {
      const [a, b] = chunk.split('-')
      const start = Number(a)
      const end = b === undefined ? Number(a) : Number(b)
      if (Number.isFinite(start) && Number.isFinite(end)) ranges.push([start, end])
    }
    out.push({ word: word.trim(), ranges })
  }
  return out
}

/**
 * 取回测试：关键词索引能不能把查询指回某块。
 * @param indexText - 索引行文本。
 * @param query - 查询文本。
 * @param limit - 最多几个查询词。
 * @returns 命中的 `{ word, ranges }[]`。
 */
export function matchIndex(indexText, query, limit = 5) {
  const entries = parseIndex(indexText)
  const hits = []
  for (const word of extractKeywords(query, limit)) {
    const entry = entries.find((item) => item.word === word)
    if (entry !== undefined) hits.push(entry)
  }
  return hits
}
