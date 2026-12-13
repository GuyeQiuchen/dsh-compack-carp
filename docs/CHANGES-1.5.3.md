# CHANGES 1.5.3（2026-12-13）

## 默认关掉宿主自带的工具结果裁剪

DSH 自带 `dsh-compaction-tool-result-pruner`，功能和小切（`toolPrune`）重叠：都是把工具结果
的中间挖掉、只留头尾。区别在刀口——它挑较早的结果下刀，一次改写就让从那个位置往后的缓存
全部作废；小切只在回合收尾切刚产生的那些，刀口天然靠后。两个同时开着时，下一条请求会从
最早的那个刀口整段重读。

所以本版在 `cordis.patch.yml` 里默认关掉宿主那个：

```yaml
- id: tool-result-pruner
  disabled: true
```

想用宿主裁剪（例如把小切的 `toolPrune.mode` 关掉），把上面两行删掉即可。

## 与 1.5.2 的关系

代码只多这一条 patch 声明与相关文档；1.5.2 的 0.3 兼容改动（`engines.dsh`、`peerDependencies`、
`schemastery`、测试夹具）全部包含在内。
