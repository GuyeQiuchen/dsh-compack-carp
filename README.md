# dsh-fish-jiyu

> English: Tiered by recency, linearly projected — verbatim near, one fact line mid, keywords far. Deterministic rules at the core, with optional model summaries to enrich detail. Summaries are not there to chase longer memory at the cost of detail; they exist to keep a limited window tidy.

> 按时间把上下文分成三档：近段原文、中段事实、远段关键词，做线性投影压缩。确定性规则为底，可选模型摘要增强记忆细节。不为了长记忆而摘要污染细节，而是为了在有限记忆里尽量整洁。

## 它解决什么

对话做久了，工具输出越积越多。传统压缩把旧内容摘要成一段新文本，每压一次就多一层转述——聊得越久，离原话越远，而且没法回头核对。

它每一轮从**原始会话日志**重新投影一次，按离现在的远近分成三档渲染：近段保原文，中段每块一行事实，远段留一个重要的关键词。

原文不会被删掉，只是折叠。于是它有两个性质：不累积失真，被折叠的内容仍能取回。

> 一句话：**省的是上下文，不是记忆**。任何时候都能顺着 `seq` 走回原话。

## 安装

npm：

```sh
dsh plugin --profile web add dsh-fish-jiyu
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
| `jiyu_recall(from, to, offset, maxChars)` | 按 `seq` 区间读回原文，默认 6000 字一页，页尾给下一页 offset |
| `jiyu_blocks(tier, limit)` | 列最近一次压缩的块：档位、`seq` 区间、分档理由 |
| `jiyu_find(query, limit)` | 在最近一次压缩的块索引里做本地 BM25 定位（零模型调用），拿 1–3 个区间再去 `jiyu_recall` |

典型路径：`jiyu_find("部署脚本")` → `seq 1200-1204` → `jiyu_recall(1200, 1204)` 只读这五条；`jiyu_find` 覆盖不到时用 `jiyu_search` 找到 `seq` 再 `recall`。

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
- **降级**：一块一次只降一档——原文 → 事实 → 关键词 → 界桩（`[块 seq N] 原文按 seq 取回`）。本轮新块最多到事实行，下一轮成了继承块才允许继续降。

> 三档不追求「压得最小」，追求**每一档都还能认出来这段是什么**。真要细节，`seq` 一直在。

## 小切：回合末把工具结果换成一行

每回合的工具输出往往在上下文里占有极大的面积：一方面稀释了模型的注意力，另一方面旧的结果会误导模型，所以我们在回合末把它们替换掉。由于是从尾部切除，在下一句开始前这部分已是缓存的一部分，所以不影响前缀缓存。

```
判定   这一回合除「我的回答」和「快照」之外的内容合计 ≥ 2000 token → 全切（有多少切多少，不限条数）
       合计不到 → 成功的一条都不切；失败（isError / 非零退出码）不论大小都切
形状   第一条：『已切』成功 12 条 · 跑命令/跑测试 · 答「我当时那句话」 · seq 50220-50276
       其余：『QAQ』（占位样式可配，见配置 allowMissingExit/placeholder）
白名单 ask_user_question 的回执恒不切——那是主人选了什么、填了什么
去向   『已切』汇总行、占位行、工具调用行，在下次压缩时整条丢弃，不进检查点；原文按 seq 可取
```

两套模式：`toolPrune.strategy: legacy` 按工具挑着切（条数/总量有上限），`event` 就是上面这套整回合判定。它跟压缩策略解耦——压缩用长记忆优先、小切用旧策略也能配。

> 小切省的是**上下文体积**，不是记忆：切掉的东西只在当时那个窗口里消失，日志里一条没少。

## H 边界交接卡（可选，默认关闭）

压缩本身不需要模型，所以这项是可选件：每次压缩把即将折掉的近段原文交给模型，挑出最要紧的几句原话，写成一张带 `seq` 的卡片放进新检查点。

卡片跟着段落走，四个阶段一步步退，正文始终不裁：

```
原文+  卡在原文里
事实+  段落降成事实行，卡整张附在后面（age 1）
关键词+ 再降一级，卡继续跟着（age 2）
被折叠  段落变成界桩，卡随之消失
```

开启（profile patch 里，挂在鲫鱼引擎条目下）：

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

> 代价是多一次模型调用（压缩慢 1–2 秒），超时或不成形按「没出卡」处理，压缩照常完成。

## 配置

写进 profile 的 `cordis.patch.yml`，挂在 `- id: compaction-jiyu` 的 `config` 下。改完重启。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `thresholdRatio` | 0.5 | 窗口用到这个比例就压缩 |
| `retainTurns` / `retainTokens` | 1 / 20480 | 最近几轮、多少 token 不折 |
| `strategy` | `legacy` | `legacy` 旧策略 / `event` 长记忆优先 |
| `nearShare` / `midShare` / `keywordShare` | 79 / 15 / 5（有摘要 69 / 20 / 10） | 三档份额 |
| `factCap` / `keywordCap` | 60 / 24（有摘要 60） | 单行 token 上限，0 = 不裁 |
| `blockSummary.mode` | `off` | `on` 时五回合一条事实，由模型写；`groupBlocks` 默认 5 |
| `toolPrune.mode` | `on` | 小切开关（`shadow` 只算不写，仅供测试与诊断） |
| `toolPrune.strategy` | 跟 `strategy` | `legacy` 挑着切 / `event` 整回合判定 |
| `toolPrune.eventModeMinTokens` | 2000 | 整回合合计门槛 |
| `toolPrune.placeholder` | `『QAQ』` | 占位行样式，支持 `{seq}` `{tool}` `{action}` |
| `handoff.mode` | `off` | H 卡片开关（`shadow` 同上，不对外） |

> 默认值只有一处来源：`lib/engine/base.js` 与各模块的 `*_DEFAULTS`。面板显示的就是引擎真用的值，不另写字面量。

## 变更

**1.5.2（2026-12-13）**

- 兼容 DSH 0.3.0-rc.1：`engines.dsh` 与 `peerDependencies`（`dsh-compaction` / `dsh-llm` /
  `dsh-util-values`）升到 `^0.3.0-rc.1`，`schemastery` 升到 `^3.20.0`。0.3 的加载器只认
  `engines.dsh`，不满足就把整个 bundle 静默跳过——升级客户端后插件「消失」就是这个原因。
- 测试跟着 0.3 的会话 API 走：`Session` 从 `dsh-session` 挪到 `dsh-session-store`，构造改成
  `checkSessionLog` + `ArraySessionData` + `Session.fromData`；断言里的 seq 改成 0 起（真实会话日志
  本来就是 0 起）。全量 385 项通过。

**1.5.1（2026-12-13）**

- 修掉「摘要的摘要」：模型摘要只喂本轮从原文掉下来的块，继承块与独立检查点卡片不再送模型；
  它们的事实行逐字节沿用检查点里那一行，措辞不会在两轮之间漂。
- 摘要覆盖率的分母改成"本轮需摘要的块数"，继承块不计入，避免顶满后误切 69/20/10 份额。
- `summarizeBlocks` 内部再挡一次 `carried` / `checkpointCard`，防止别的调用点漏筛。
- 新增两条测试（继承块不进 prompt、全是继承块时不发请求、卡片块同样不进），共 394 项。

**1.5.0（2026-12-12）**

- 新增 `strategy: legacy | event`；`event` 把检查点改成三档定长结构，一块一次只降一档。
- 中段事实行统一成两行句式（`『用户』… seq` / `↑『助手』… seq`），只在模型摘要成功时换成 `[块 seq a-b] · 一句`。
- 小切重做：按整回合合计判定（≥2000 全切、失败必切、不设条数上限），汇总行 + 占位行，`placeholder` 可配；`ask_user_question` 回执恒不切；修掉 turn-stopping 重入把上一批汇总二次采集的问题。
- 关键词改用词表分词（`lib/data/zh-words.txt.br`），模型模式下词数跟着合并回合数走。
- 新增 `jiyu_find`（本地 BM25 块索引，零模型调用）。
- H 卡片四阶段统一（原文+ / 事实+ / 关键词+ / 折叠），不再区分新旧策略。
- 工具调用行不再进检查点；被小切换掉的结果连调用行一起丢，失败结果也不留摘要（要回看请查会话原始日志）。
- 调参页重写：按小切模式分组显隐、控件宽度统一、跟随宿主主题（同源 iframe 推导底色）。
- 摘要在桌面端做过一轮性能与健壮性优化（正则缓存、Set 白名单、seq 归一化、无 error 字段不假定成功），测试 391 项。

历史变更（1.4.3 及更早）收在 [docs/CHANGES.md](docs/CHANGES.md)，逐版细节在 `docs/CHANGES-<版本>.md`。

## 开发与测试

```sh
npm test                     # 全量：38 个测试文件、391 个用例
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
