# dsh-compack-carp

> English: Tiered by recency, linearly projected — verbatim near, one fact line mid, keywords far. Deterministic rules at the core, with optional model summaries to enrich detail. Summaries are not there to chase longer memory at the cost of detail; they exist to keep a limited window tidy.

> 按时间把上下文分成三档：近段原文、中段事实、远段关键词，做线性投影压缩。确定性规则为底，可选模型摘要增强记忆细节。不为了长记忆而摘要污染细节，而是为了在有限记忆里尽量整洁。

## 它解决什么

对话做久了，上下文里杂乱不堪。宿主自带压缩把旧内容摘要成一段新文本，每压一次就多一层转述——聊得越久，离原话越远，而且没法回头核对。

它每一轮从**原始会话日志**重新投影一次，按离现在的远近分成三档渲染：近段保原文，中段每块一行事实，远段留一个重要的关键词。

原文不会被删掉，只是折叠。于是它有两个性质：不累积失真，被折叠的内容仍能取回。

> 一句话：**省的是上下文，不是记忆**。保留着能顺着 `seq` 走回原话的机会。

## 更名

这个包原来叫 `dsh-fish-jiyu`（鲫鱼），从 1.5.6 起 npm 包名和 GitHub 仓库都改为 `dsh-compack-carp`。旧 npm 包已弃用；旧会话里的检查点、配置块 `compaction-jiyu` 和模型工具名 `jiyu_*` 保持原样，升级不需要重写历史。

装新包前先把旧包 `dsh-fish-jiyu` 从 profile 里卸掉。两个包注册的是同一个压缩引擎条目，不能并存。

## 安装

npm：

```sh
dsh plugin --profile web add dsh-compack-carp
```

本地 tgz / 源码：

```sh
.\install.ps1            # Windows
./install.sh             # macOS / Linux
```

脚本会把包**复制**进 profile 的 `node_modules`，并在 profile 自己的 `local-packages/` 留一份副本（依赖指向副本，下载目录之后可以删），同时在 `package.json` 里挂上依赖与 bundle 项、关掉它替代的 vcc 引擎。改之前两份文件都带时间戳备份。装完重启 DSH。

用别的 profile 名：`.\install.ps1 -Profile other` 或 `PROFILE=other ./install.sh`。

两个坑写在前面：

- **装 tgz 或复制成真目录，不要 `dsh plugin add <目录>`。** 目录安装会写 `link:`，包留在原地，宿主只为住在 profile 里的包解析 `@deepseek-ai/*`——症状是外壳加载了、引擎静默不激活，或重启后 `ERR_MODULE_NOT_FOUND: @deepseek-ai/schemastery`。
- **必须是真目录，不能是符号链接 / junction。** 链接能加载，但引擎不激活；而且 pnpm 下次装别的插件会把依赖改回链接，所以再装插件后要重跑一次安装脚本。

> 卸载：`.\uninstall.ps1` 或 `./uninstall.sh`。

## 取回原文

压缩只折叠不删除。四个只读工具负责取回，它们不触发压缩、不改投影，删掉只是少了取回通道。

| 工具 | 用途 |
| --- | --- |
| `jiyu_search(query, limit, all)` | 按关键词搜会话原文（含已折叠与在窗口内的），返回 `seq` 与摘录，标注「已折叠 / 在窗口内」 |
| `jiyu_recall(from, to, offset, maxChars)` / `jiyu_recall(id, ...)` | 按 `seq` 区间读回会话原文，或按 `id` 读回被即时卸载的工具输出归档，默认 6000 字一页，页尾给下一页 offset；传 `id + query` 可先在归档内做不区分大小写的字面检索，返回命中 offset / 行号 / 摘录，再用同一个 id 加 `offset` 读取那一小段 |
| `jiyu_blocks(tier, limit)` | 列最近一次压缩的块：档位、`seq` 区间、分档理由 |
| `jiyu_find(query, limit)` | 在最近一次压缩的块索引里做本地 BM25 定位（零模型调用），拿 1–3 个区间再去 `jiyu_recall` |

典型路径：`jiyu_find("部署脚本")` → `seq 1200-1204` → `jiyu_recall(1200, 1204)` 只读这五条；`jiyu_find` 覆盖不到时用 `jiyu_search` 找到 `seq` 再 `recall`。归档的工具输出是 `jiyu_recall(id, query="关键词")` → 命中 `offset` → `jiyu_recall(id, offset=命中, maxChars=2000)`，不用从第 0 页盲翻。

> 先 `find`（便宜、只读索引），`find` 不中就 `search`（扫原文），最后才 `recall`（读正文）。顺序反了会白读很多字。

## 怎么压

三档按「离现在多远」重算，每次压缩都重新分配，不继承上一轮的档位：

```
近段  你：这根线接在哪                        ← 原文逐条保留
中段  『用户』那根线到底接在哪 seq 3323       ← 事实行（没模型时两行）
        ↑『助手』接在左上角第二个孔 seq 3324
远段  [块 seq 9-44] 「部署脚本」 词：部署 回滚   ← 关键词行
索引  [关键词索引] 部署→9-44,2774-2776; 脚本→…
```

- **事实行**（中段）：没模型时两行——`『用户』你那句话（40 字预算）seq` / `↑『助手』我那句（80 字预算）seq`；有模型摘要时换成 `[块 seq a-b] · 一句话`。
- **关键词行**（远段）：话题 + 若干关键词，词来自词表分词（`lib/data/zh-words.txt.br`，jieba 词表），不用滑窗碎片；模型模式下词数跟着合并回合数走（合并 5 回合给 5 个词）。
- **份额**：不用模型 79 / 15 / 5，用模型 69 / 20 / 10（配置里显式写的键优先）。
- **降级**：一块一次只降一档——原文 → 事实 → 关键词 → 界桩。掉出的块合并成一条 `[块 seq a-b] 【界桩】旧内容已折，原文按 seq 取回`，`a-b` 只增不减，下一轮直接继承，不再逐块补指针。本轮新块最多到事实行，下一轮成了继承块才允许继续降。
- **迁移**：旧检查点里遗留的逐块指针，会在下一次压缩时把第一段旧指针连同前面的旧块合并成一条界桩；后面的零散旧指针直接丢弃，不再带进新检查点。

> 三档不追求「压得最小」，追求**每一档都还能认出来这段是什么**。真要细节，`seq` 一直在。

## 小切：工具结果返回后立即把大输出换成短预览

1.5.8-next 起，小切不再等回合末，而是挂在 `tools/post-execute`：**每条工具结果执行完、下一次模型请求之前**单独判断，逐条处理。

```
时机   tools/post-execute（单条工具结果返回后）
门槛   文本 token < 200 → 不处理；处理后节省不足 25% → 跳过
      → 都通过才换成 [已卸载] 工具 · 退出状态 · 原 N tokens + 按输出类型保留的短预览
模式   legacy / event 都走同一套逐条门槛：
      legacy 保持工具白名单、失败/非零退出/受保护命令保护；
      event 普通文本仍豁免工具白名单；失败结果也按上述门槛判断；
      附带图片/附件/音频的结果两种模式都走工具白名单，替换时只换文本块，图片等非文本块原样保留
保护   ask_user_question、jiyu_* 内部工具不切
归档   替换前把原始文本写入 $DSH_HOME/fish-jiyu/tool-out/<session-hash>/<id>.txt（0600）；
      预览尾部带 回查：jiyu_recall id=<id>，可按 id 加 query 查关键词，或用 offset/maxChars 分页读原文；
      归档写失败时跳过本次卸载，保留原结果
去向   短预览在结果进入会话日志前替换；会话日志里只剩预览，原文由磁盘归档层负责
```

短预览先认输出类型，再选保留方式。各类型默认预算 900 tokens，超出时少列同类条目并明确写还有多少条没列出：

- **源码**：文件路径、文件头用途、声明/类/函数签名与行号；函数体、常量原值和注释只说明未展示，不再用尾部的几个大括号凑数。
- **grep**：保留每处命中的行号和行首摘录，单行超过 96 字只截尾；命中多到放不下时写清剩余数量。
- **命令里的路径:行片段**：按文件归并，每条命中仍计入总数；能认出声明、方法和字段的列符号与行号，普通语句只计条数。
- **JSON**：数组留长度、元素字段名和首尾样例；对象留顶层键与值类型，不展开完整正文。
- **其他文本**：兜底仍留开头、结尾和省略行数；被截掉的中间若有错误行，单独提为 `关键错误`。

预览的用途是让模型认出这段是什么、值不值得回查，不能替代完整阅读。源码函数体、长行余文和 JSON 的中间项没有进入上下文，需要时按 id 回查。

> 小切省的是**上下文体积**，不是费用保证：被切掉的原文如果频繁回查，新增模型请求的缓存读取、未缓存输入和输出费用可能超过首次节省；它是否改善工作质量也还缺少对照结论。即时卸载不走 `agent/turn-stopping`，旧的回合末『已切』/『QAQ』整批逻辑不再由钩子触发（相关辅助函数仅保留作兼容与回归测试）。归档文件不会自动清理，确认不再需要后可手动删除对应 `tool-out` 目录。

## H 边界交接卡（可选，默认关闭）

压缩本身不需要模型，所以这项是可选件：每次压缩把即将折掉的近段原文交给模型，挑出最要紧的几句原话，写成一张带 `seq` 的卡片放进新检查点。

卡片跟着段落走，四个阶段一步步退，在掉出界桩之前始终保留完整文本：

```
原文+  卡在原文里
事实+  段落降成事实行，卡整张附在后面（age 1）
关键词+ 再降一级，卡继续跟着（age 2）
被折叠  段落变成界桩，卡随之消失
```

开启（profile patch 里，挂在 dsh-compack-carp 引擎条目下）：

```yaml
- id: compaction-jiyu
  config:
    handoff:
      mode: on
      provider: your-provider
      model: deepseek-flash
      maxTokens: 1200      # 单次卡片预算；预留按它算
      ratio: 2             # 用户 : 助手
      temperature: 0
      timeoutMs: 12000     # 超时当没出卡，不拖住压缩
      reasoningEffort: off # 抽取任务不需要思考
```

> 代价是多一次模型调用（压缩慢 1–2 秒），超时或不成形按「没出卡」处理，不影响压缩的执行。

## 配置

写进 profile 的 `cordis.patch.yml`，挂在 `- id: compaction-jiyu` 的 `config` 下。改完重启。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `thresholdRatio` | 0.5 | 窗口用到这个比例就压缩 |
| `retainTurns` / `retainTokens` | 1 / 20480 | 最近几轮、多少 token 不折 |
| `strategy` | `legacy` | `legacy` 旧策略 / `event` 长记忆优先 |
| `nearShare` / `midShare` / `keywordShare` | 79 / 15 / 5（有摘要 69 / 20 / 10） | 三档份额 |
| `factCap` / `keywordCap` | 140 / 24 | 单行 token 上限，0 = 不裁 |
| `blockSummary.mode` | `off` | `on` 时五回合一条事实，由模型写；`groupBlocks` 默认 5 |
| `toolPrune.mode` | `on` | 小切开关（`shadow` 只算不写，仅供测试与诊断） |
| `toolPrune.strategy` | 跟 `strategy` | `legacy` 保留工具白名单等保护 / `event` 普通文本豁免工具白名单 |
| `toolPrune.immediateMinTokens` | 200 | 单条结果低于该 token 数不处理 |
| `toolPrune.immediateMinSavedRatio` | 0.25 | 替换后至少比原文少 25% 才生效 |
| `toolPrune.preview` | `true` | 换 `[已卸载]` 分类短预览；`false` 换短指针 |
| `toolPrune.previewMaxTokens` | 900 | 源码/grep/路径:行/JSON 预览的 token 预算；超出时少列条目并标明省略数量 |
| `handoff.mode` | `off` | H 卡片开关（`shadow` 同上，不对外） |

> 默认值只有一处来源：`lib/engine/base.js` 与各模块的 `*_DEFAULTS`。面板显示的就是引擎真用的值，不另写字面量。

## 变更

**1.5.8-next（2026-12-25，实验版）**

- 小切时机从 `agent/turn-stopping` 改为 `tools/post-execute`，legacy/event 都逐条监控：≥200 token 且替换后至少省 25% 才替换为 `[已卸载]` 短预览；附带图片的结果仍走工具白名单并保留非文本块。
- 检查点头部新增 `[上下文目录]`；新增按回合/用户块计算的当前任务保护，预算淘汰和界桩不能折走当前任务。
- 细节见 [docs/CHANGES-1.5.8-next.md](docs/CHANGES-1.5.8-next.md)。

**1.5.7（2026-12-18）**

- 事件策略继承两行事实时保留 `↑『助手』` 行和完整 seq 范围，不再丢失助手内容。
- 默认事实行预算对齐：用户标题 40 字、助手起手 80 字、`factCap` 140 token；旧默认值会把两行事实截短。
- 细节见 [docs/CHANGES-1.5.7.md](docs/CHANGES-1.5.7.md)。

历史变更（1.5.6 及更早）收在 [docs/CHANGES.md](docs/CHANGES.md)，逐版细节在 `docs/CHANGES-<版本>.md`。

## 开发与测试

```sh
npm test                     # 全量：50 个测试文件
node --test test/linear.test.mjs        # 单个文件
node --test --test-name-pattern="事实行" test/*.test.mjs   # 按用例名筛
```

跑测试不需要真会话，全部用合成夹具；缺宿主包时相关用例自动跳过。真实会话回放（验证投影形状）用 `scripts/replay.mjs`，它不花模型钱：

```sh
node scripts/replay.mjs <session.v4.jsonl> --from 42345 --to 44500 --target 2000 --passes 2
```

设计取向先读 [docs/ORIENTATION.md](docs/ORIENTATION.md)，详细机制与实测数据见 [docs/DETAIL.md](docs/DETAIL.md)。

> 判定「改动生效」要三个证据一起看：进程启动时间晚于文件 mtime、`loaded.txt` 已更新、一次真实调用通过。少一个都只是"我以为生效了"。

## 仓库结构

```
index.js            引擎本体：压缩调度、收集、投影、报告
tool.js             四个取回工具（search / recall / blocks / find）
view.js             页面路由与配置读写（settings.html / inspect.html / report.json）
client.js           浏览器半边（宿主按约定从包根读）
cordis.patch.yml    接管官方压缩的 bundle patch
lib/                投影与策略：linear.js（三档）、tool-prune.js（小切）、
                    handoff.js（H 卡）、block-summary.js（模型摘要）、segment.js（分词）
lib/engine/         宿主适配与压缩引擎（base / region / compiler）
lib/compiler/       检查点渲染与 token 估算
lib/data/           zh-words.txt.br（jieba 词表，402 KB）
test/               单元测试（合成夹具，不需要真会话）
scripts/            回放、模拟、数据抽取、发布辅助（不进运行时）
docs/               设计、机制、变更记录
```

## 许可

MIT。Copyright (c) 2026 GuyeQiuchen，见 [LICENSE](LICENSE)。

`lib/engine/`、`lib/compiler/` 两个目录的内核搬自 [dsh-compaction-vcc](https://github.com/tingfeng-droid/dsh-compaction-vcc)（MIT，作者 TsFreddie / Tingfeng）。
