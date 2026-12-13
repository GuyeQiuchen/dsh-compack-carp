# CHANGES 1.5.1（2026-12-13）

## 修复：摘要的摘要

模型摘要只喂「本轮从原文掉下来的块」。继承块（`carried`）与独立检查点卡片（`checkpointCard`）不再送模型。

- 继承块的 `text` 是上一轮压成的那行，再摘要就是把摘要当原料重写，措辞逐轮漂。
- 它们的事实行改为逐字节沿用检查点里那一行，措辞不再变。
- `summarizeBlocks` 内部再挡一次，防止别的调用点漏筛。

```js
// index.js:773
const summaryInput = blocks.filter((block) => block.carried === undefined && block.checkpointCard !== true)
```

## 修复：覆盖率分母

`summaryCoverage` 的分母从「全部块」改成「本轮需摘要的块」。继承块不计入，避免覆盖率虚高、误把份额切到 69/20/10。

## 测试

新增三条：继承块不进 prompt（carried 1 与 2 各一条）、全是继承块时一次调用都不发、卡片块同样不进。合计 394 项。

## 文档

- `docs/DETAIL.md`：按当前代码重写（三档示例分 event / legacy，补小切、账本仅 legacy、逐级退继承、词表分词、配置表），旧策略的验证数据删掉，「相关性提档」标注仅 legacy。
- `README.md`：1.5.1 变更条目。
