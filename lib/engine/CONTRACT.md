# 引擎契约（dsh-compack-carp）

**内部实现随便重写，输出形状不许变。** 这是这个盒子唯一的承诺。

## 入口

只有 `lib/engine/api.js`。插件 `index.js` 里出现任何 `from './lib/linear.js'`、`from './lib/plan.js'` 都算违规（有测试扫）。

## 对外导出

### `projectRegion(input)`

输入：

| 字段 | 类型 | 说明 |
|---|---|---|
| `entries` | `{ seq, kind?, text }[]` | 待投影条目，seq 升序 |
| `blocks` | `{ startSeq, endSeq, title?, tools? }[]` | 块，endSeq 为开区间 |
| `targetTokens` | number | 预算；0 = 不压缩 |
| `estimate` | `(text) => number` | token 估算 |
| `factCap` / `keywordCap` | number | 单行上限，0 = 不裁 |
| `farShare` | number | 远段预算上限（仍生效） |
| `engine` | — | **已弃用**：接受但不生效（无运行效果，也不再打印提示） |
| `strategy` | `legacy` | 压缩策略：`legacy`（默认，块投影同 1.4.3；旧逐块指针会按前沿归并成一条界桩）/ `event`（三段定长 FIFO，同样启用界桩） |
| `nearShare` | `0.79` | **仅 event 生效**：近段原文占 target 的比例（legacy 下忽略） |
| `midShare` | `0.15` | **仅 event 生效**：中段事件占 target 的比例 |
| `keywordShare` | `0.05` | **仅 event 生效**：关键词占 target 的比例；三者之和必须 ≤ 1 |

输出：

```
{ entries: { seq, text }[], stats: { tokens, near, mid, far, keep, blocks, indexWords, tiers } }
```

`stats.near` 是**条目数**，`stats.keep` 才是**块数**——这两个数别再混。

### `planProjection(input)`

输入：`{ blocks, costOf(index, tier), target, indexCost?, headroom?, factShare? }`
输出：`{ tiers, k, m, tokens, counts }`

### 常量

`DEFAULT_FAR_SHARE=0.15`、`DEFAULT_FACT_CAP=140`、`DEFAULT_KEYWORD_CAP=24`、`DEFAULT_HEADROOM=0.05`、`DEFAULT_FACT_SHARE=0.2`。改数值算契约变更。

## 不属于引擎的

- 文件读写、报告落盘、配置解析、约束区渲染、工具注册——都在插件层。
- 会话日志解析（`session.events` / `snapshotEvents` 那一层）也不在这里。
