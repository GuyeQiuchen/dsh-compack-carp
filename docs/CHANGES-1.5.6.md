# CHANGES 1.5.6（2026-12-16）

## 包名迁移

`dsh-fish-jiyu`（鲫鱼）更名为 `dsh-compack-carp`。npm 包名和 GitHub 仓库名一起改，旧 npm 包 `dsh-fish-jiyu` 标记为弃用，不再继续发版。旧包不能和新包并存，升级前要先从 profile 里卸掉旧包。

## 为了旧会话硬保留的内部名称

这次只换包和仓库的身份，以下持久化或模型可见的名字没有动，老配置和检查点还能继续读：

- 配置块和引擎条目 `compaction-jiyu`
- 模型工具 `jiyu_search` / `jiyu_recall` / `jiyu_blocks` / `jiyu_hold`
- 检查点 `source` 里的 `jiyuRawBlocks` / `jiyuCarriedLines`
- 报告历史里的 `model: jiyu-v1`

包内模块子路径、客户端入口和路由改到 `dsh-compack-carp`；预设自检与重复安装自检同时认识新名和旧名，避免旧副本被漏掉。

## 验证

测试 401 项，全部通过。
