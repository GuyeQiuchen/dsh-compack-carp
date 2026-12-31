# dsh-compack-carp 1.5.8-next

实验版本，基线 `1.5.7-OR`。这一版只加确定性规则，不调用模型：

## 1. 大工具输出：工具结果返回后即时短预览（tools/post-execute）

1.5.8-next 把小切时机从回合末 `agent/turn-stopping` 调整到 `tools/post-execute`，和 Penro Loop 的大工具输出卸载时机一致：**每条工具结果执行完、下一次模型请求前逐条判断**。

- 统一门槛（legacy / event 两个模式都生效）：
  - 原文文本 token `< 200` → 不处理；
  - 替换后节省比例 `< 25%` → 跳过；
  - 两项都通过才替换为 `[已卸载]` 短预览：

  ```text
  [已卸载] bash · exit 0 · 原 18,200 tokens · 120 行
  关键错误：L73 Error: …
  开头：前几行输出预览…
  结尾：末尾几行输出预览…
  未展示：中间 115 行
  回查：jiyu_recall id=t-xxxxxxxx-xxxxxxxx，可加 query=<关键词>…
  ```

- 预览改成先识别输出类型，再在 `toolPrune.previewMaxTokens`（默认 900）内保留对下一步有用的索引：
  - 源码：路径、用途、声明/方法/函数签名与行号，不放函数体、常量原值和注释正文；
  - grep：保留全部命中行号，长行只留开头 96 字，预算放不下时列明未列出的命中数；
  - 路径:行片段：按文件归并，保留总数、符号名和行号，普通语句只计条数；
  - JSON：保留数组长度、元素字段名、首尾样例或对象顶层键与类型；
  - 普通文本仍用开头/结尾兜底，中间被截掉的错误行单独提为 `关键错误`。
- 预览尾部从 `原文：…` 改为 `回查：jiyu_recall id=…`，并提示按关键词或分页取回；旧 `seq` 回退入口保留，不再把归档 id 当原文本身。

- 替换前先把原始文本落盘到 `$DSH_HOME/fish-jiyu/tool-out/<session-hash>/<id>.txt`（默认 `~/.dsh`，文件 0600）；归档写失败时跳过卸载并保留原结果，不会出现“没保存就替换”。
- `jiyu_recall` 新增 `id` 参数，可按 id 读回归档全文并支持 `offset` / `maxChars` 分页；原有的 `from` / `to` seq 区间用法不变。
- `jiyu_recall` 传 `id + query` 时先在归档文件内做不区分大小写的字面检索（`maxHits` 默认 5，上限 20），返回每处命中的 `offset`、行号和前后文摘录，并给出可直接续读的 `jiyu_recall id=... offset=...`；命中 offset 与分页读取共用同一套字符口径，模型不用从第 0 页盲翻。只传 `query` 不给 `id` 会明确报错。
- 归档文件不自动清理，避免模型之后按 id 取回时已被删掉。

- 不再等到回合末尾整批处理；旧回合末的整回合合计、`『QAQ』` 占位和 `agent/turn-stopping` 钩子不再由引擎挂载（旧辅助函数保留作兼容与回归测试）。
- 两种模式：
  - `legacy`：保留工具白名单、失败/非零退出/受保护命令等保护；
  - `event`：普通文本结果继续豁免工具白名单；失败结果也按 200 token / 25% 门槛判断。
- 附带图片/附件/音频的结果：两种模式都必须通过工具白名单；通过后只替换文本块，图片等非文本块原样保留，不会因卸载文本被丢掉。
- `ask_user_question`、`jiyu_*` 内部工具始终不切。
- 相关配置：`toolPrune.immediateMinTokens`（默认 200）、`toolPrune.immediateMinSavedRatio`（默认 0.25）、`toolPrune.preview`（默认 true）、`toolPrune.previewMaxTokens`（默认 900）、`toolPrune.mode`（`on | shadow | off`）。
- 调参面板同步：`settings.html` 小切区改为逐条即时小切的 `immediateMinTokens`、`immediateMinSavedRatio`、`preview`，以及 `toolPruneStrategy` 的新模式说明；不再显示已不参与运行的旧回合末阈值/占位控件（`eventModeMinTokens`、`placeholder`、`minTokens`、`minTokensRead`、`minTokensGrep`、`bashFileReadMinTokens`、`allowMissingExit`），这些旧配置键在 `lib/tuner.js` 中保留读写兼容，不会被面板覆盖。

## 3a. 检查点头部上下文目录

- 默认开启：`contextDirectory: { mode: 'on', maxRows: 10, maxTokens: 320 }`。
- 压缩后检查点第一条插入 `[上下文目录]`，列出本次最终保留的区间、档位、当前任务标记、一行主题线索，以及 `jiyu_recall` / `jiyu_find` 入口。
- 目录根据最终投影的 `stats.tiers` 和 `nearRawBlocks` 生成，不参与分档，不调用模型；超行数或超 token 时自动省略中间行。
- 关闭：`contextDirectory: { mode: 'off' }`。

## 3b. 当前任务保护

- 默认开启：`activeProtection: { mode: 'on', turns: 1 }`。
- 按事件 `turn` 号确定当前任务起点（覆盖最近 `turns` 个回合）；没有 turn 字段时退回最后一个真人用户块。
- `endSeq > activeFromSeq` 的块被视为活跃块：
  - 投影的近段起点不允许越过活跃块；
  - event 近段预算收缩在活跃块之前停止；
  - 活跃块里的条目不允许被预算淘汰；
  - 界桩候选只扫描活跃块之前的区间，不能跨过或覆盖当前任务。
- 活跃块里的大工具结果仍可由 toolPrune 换成预览；保护的是任务结构，不是要求保留全部字节。
- 关闭：`activeProtection: { mode: 'off' }`。

## 测试

新增 `test/next-158.test.mjs`（12 项）：即时预览格式/阈值、200 token 与 25% 门槛、event/legacy 差异、图片结果白名单、上下文目录、当前任务保护、小预算 pinning、compile 集成与报告字段。

兼容性调整：`test/summary-selection.test.mjs` 的近段 seq 过滤排除了新增的 `kind === 'directory'` 目录条目；`test/tool-prune.test.mjs` 的钩子回归改为验证 `tools/post-execute` 且不再挂 `agent/turn-stopping`；`test/recall-tools.test.mjs` 新增归档 id 取回、分页与 `id + query` 归档内检索测试；`test/tuner.test.mjs` / `test/defaults.test.mjs` 新增面板新阈值读写与旧控件移除断言。
