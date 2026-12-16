# dsh-compack-carp（原 dsh-fish-jiyu / 鲫鱼）· 线性投影压缩

给 DeepSeek Harness 的**无损回取**压缩引擎：按距离把待压历史投成三档，近的保原文、中间的提纯、远的只剩关键词和 seq 指针，原文全部留在会话日志里，需要时按指针取回。

> 1.5.0 起发布包包含 `test/`（`package.json` 的 `files` 列了它），在安装目录就能跑 `node --test test/*.mjs`：394 项。

## 为什么做这个

摘要式压缩压一次就丢了意图，压多次是在概括上再概括，越往后越误导。
纯确定性压缩单次可复现，但多数到最后留着滚雪球的尾巴，压缩次数失控。
dsh-compack-carp 换一条：让原文随时间降档、降信息量，最后被剔除。

## 怎么工作

宿主内核只提供四个包：`@deepseek-ai/dsh-compaction`、`dsh-llm`、`dsh-util-values`、`schemastery`，那是本体自带的（`lib/host.js` 是唯一的适配入口）。

内核最初搬自 dsh-compaction-vcc（MIT，2026-11-27 起由本包接管维护，`lib/vcc/` 已删除）：触发与事务通道沿用它的做法，条目渲染则由 `lib/compiler/` 按放宽的尺度自己编（每段正文 2048/4096 token），所以近段拿到的是接近原话的行。来源、偏离与许可约定见 [`vcc-fork.md`](vcc-fork.md)。

预算挂在**触发线**上，两个数不同源，分开记：

- **要不要压**：由设定阈值的百分比决定——`thresholdRatio` 0.35，窗口 1,048,576 → 367,001。
- **压到多小**：由算式决定——`target = max(1024, floor(min(cap × thresholdRatio × 0.5, 宽松编译体积 × 0.85)))`，本机 68,812。
- **压不动就不压**：压完没比基类结果小 2% 以上，直接把基类结果交上去（`skipped: not-smaller`）。

然后从最近几块开始往里加原文，加到预算为止，剩下的按距离退档：

| 档 | 内容 | 例子 |
| --- | --- | --- |
| 近段 | 原文逐条保留；块数不写死，预算有余就多保一段（「近的尽量保全」） | 完整对话 |
| 中段（`event`） | 每块一条事实，两行：你那句话（40 字预算）+ 我那回话（80 字），各带 seq；开模型摘要时换成 `[块 seq a-b] · 一句` | `『用户』… seq 3323` / `↑『助手』… seq 3325` |
| 中段（`legacy`） | 每块一行：时间、原话、动过的工具、结果、收尾、`seq` 区间 | `[块 seq 3323-3325 · 23:16] 「…」 · 收尾「…」 · 原文按 seq 取回` |
| 远段 | 每块只剩关键词 + `seq` 区间；另有一条全局「词 → 区间」索引 | `[块 seq 9-44] 词：风扇 bug 修复 扇设定数` |
| 界桩 | 关键词额度满了按末位淘汰，最旧的那批只留位置 | `[块 seq 1-2] 原文按 seq 取回` |

取回：自带四个只读工具——`jiyu_search(关键词)` 在原文里搜出 `seq`，`jiyu_recall(seq 区间)` 分页读回原话，`jiyu_blocks()` 列出每块的档位与区间，`jiyu_find(query)` 在块索引里做本地 BM25 定位。底层读的是当前会话的事件日志（`session.snapshotEvents()`），一个字都没删。

工具结果单独处理：原文不进上下文（整段是百万 token 级）。2026-12-10 起**成功结果连摘要都不留**——正文里已经写了做了什么；失败留一行 `compactFailure`（类型 · 短语 · 文件:行）。成败先看协议里的 `isError`，没有这个字段才回退看文本。近段只给失败补一句结果。

**小切**（`lib/tool-prune.js`）：回合末按整回合合计判定，≥2000 token 或有失败就整刀切，换成汇总行 + 占位行（默认 `『QAQ』`）。被切的原文仍在日志里，按 seq 可取回。

检查点最前还拼一块**操作账本**：只从本次待压区抽文件、命令、失败、产物，按「失败 > 产物 > 文件 > 命令」排，6 行 / 360 字符（硬上限 8 行 / 480）。它每次压缩整体替换，不继承上一代；没有工具调用就不占字。账本只负责指路，不保存长期事实。**`strategy: event` 下不生成账本**（`index.js:947`），账本只在 `legacy` 里拼。

上一份检查点里的块行按**原档位**接在最前面（`carried`）：原文块仍是原文块、事实行仍是事实行、关键词仍是关键词，只在预算允许时活下来，降到头就出局。模型摘要只喂**本轮从原文掉下来的块**（1.5.1 修），继承块不重摘要、事实行逐字节沿用——所以上下文里不会出现「摘要的摘要」。只有无档位的老格式检查点条目才折成一行指针。

## 能做什么 / 不能做什么

能：

- 把长历史压进预算，同时保住最近那段的原文。
- 远处历史仍可检索：关键词行和索引都带 `seq`，能落回日志取原文。
- 结果是「投影」不是「续写摘要」：总量有上限，不滚雪球。
- 同一块的行进过窗口就不再重写，前缀缓存不失效。

不能：

- 不能凭空扩窗口，压得再好也只是延迟爆窗。
- 中段事实行是规则抽取，只负责导航，不复述细节。
- 短寒暄没可检索的词，远段会退化成一两个词。
- 中文靠词表分词，表外的词走单字合并，偶尔出现半截词。

## 配置

配置写在 `cordis.patch.yml` 的 `compaction-jiyu` 段：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `thresholdRatio` | 0.5（`DEFAULT_THRESHOLD`）；本机配 0.35 | 上下文到**窗口**多少比例时触发压缩 |
| `checkpointCap` / `DEFAULT_CHECKPOINT_CAP` | 393216 | 检查点总量上限；决定「压到多小」，不参与触发 |
| `retainTurns` | 1 | 保留最近几轮原文 |
| `retainTokens` | 16384 | 保留区 token 上限 |
| `strategy` | legacy（本机 event） | `legacy` 整块降关键词；`event` 三段定长、逐级退 |
| `toolPrune.mode` | off（本机 on） | 小切开关，详见 README |
| `blockSummary` | 默认 off | 模型摘要（需 provider + model），只喂新块 |
| `handoff` | 默认 off | H 边界交接卡，`maxTokens` 默认 700（本机 1,200） |

投影本身的常数也在 `index.js` 顶部：`TARGET_SHARE` 0.5 与 `SHRINK_KEEP` 0.85 决定目标，其余是渲染尺度与兜底值。

## 冻结与 KEEP

- **冻结**：同一块已有行、区间也对得上，就直接沿用那行文本，不重新生成——保前缀缓存（实测 21 块，0 块被改写）。
- **KEEP**：中段事实行从原话里抓最多两条碎片（路径 → 精确报错 → 带单位数值 → 带理由的决策），写进「留「…」」；其余靠 `seq` 取回。

## 相关性提档（仅 legacy）

`strategy: legacy` 才生效：远处的块与近段关键词重合到两个以上，就从关键词升到事实行，不调模型、只看字面（`tierOf` 第五个参数 `queryWords`）。

`strategy: event` 走 `buildEventTiers`，按位置分档，不做相关性提档（`lib/linear.js:1386-1392`）。

## 决策报告：jiyu_inspect

每次投影成功写 `$DSH_HOME/fish-jiyu/reports/<会话>.json`（各留最近 10 次），另有全局 `last-report.json` 兜底。`jiyu_inspect` 三种用法：默认看最新一次、`index` 看往前第几次、`list` 列最近几次的压前压后。只读，写不出也不影响压缩。

界面那套（`client.js` / `view.js` / `inspect.html`）是死代码：客户端模块始终注册不上，删干净要同时动三个文件和三处清单，先加注释留着，跑不到也不报错。

## 边界与已知限制

- 同一 `ctx.compaction` 只能一个实现；bundle patch 会关掉 `compaction-fold` 与 `compaction-basic`。
- 中段事实行只导航，不复述细节；要细节按 `seq` 取原文。
- 短寒暄没有可检索的词，远段不保证取回。
- 账本按规则抽，重定向改文件、复杂参数可能漏。

## 与肥鱼记忆体配合

不做特殊处理：分档只看距离和「有没有动过工具」，不给规则词提档，也不生成跨压缩的约束区。

## 文件

```
index.js             引擎类（继承 lib/engine/base.js）
lib/compiler/        编译器与投影
lib/linear.js        投影纯函数（分块、分档、关键词、索引、取回、逐级退）
lib/segment.js       中文词表分词
lib/tool-prune.js    小切
lib/block-index.js   块级检索索引（BM25，落本机 side 文件）
lib/block-summary.js 可选块摘要（默认 off）
lib/event-merge.js   可选事件合并（默认 off）
lib/handoff.js       H 边界交接卡（默认 off）
docs/DETAIL.md       本文件
test/                账本、报告、小切、投影等测试
```

## 原文取回

四个只读工具，不参与压缩决策：

| 工具 | 做什么 |
| --- | --- |
| `jiyu_search(query, limit, all)` | 按词搜事件正文，返回 `seq` + 摘录，标「已折叠 / 在窗口内」 |
| `jiyu_recall(from, to, offset, maxChars)` | 按 `seq` 区间读原文，默认 6000 字一页，页尾给下一个 offset |
| `jiyu_blocks(tier, limit)` | 读最近一次报告，列档位、区间、分档理由 |
| `jiyu_find(query, limit)` | 在最近一次压缩的块索引里做本地 BM25，返回块区间 + 摘录 |

删掉 `lib/recall.js` 与 `tool.js` 里那一行注册，工具就没了，引擎不受影响。

## 安装 / 卸载

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1    # 装进 profile，重启 DSH 生效
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1  # 回滚到安装前配置
```

脚本先带时间戳备份 `package.json` 与 `cordis.patch.yml`，只做幂等修改。
