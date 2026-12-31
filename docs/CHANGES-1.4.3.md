# 1.4.3 · 缺陷修复转正（2026-12-06）

在 1.4.2.neo.1 之上转正式版：修完外审报告里的九处缺陷，去掉 `.neo` 后缀。
功能未变，只修缺陷。

## 修了什么

- **Windows 路径**（B1）`shadow-check.js` 的 `selfDir` 改用 `fileURLToPath`。
  `new URL(moduleUrl).pathname` 在 Windows 上返回 `/C:/...`，盘符前多一个斜杠，
  后续 `readManifest` / `realpathSync` / node_modules 祖先扫描全基于非法路径，自检恒失效。
- **小切默认值**（B2）`resolveToolPruneConfig` 的兜底从写死 `'off'` 改成跟随
  `TOOL_PRUNE_DEFAULTS.mode`。此前"默认开"只写在常量里，从未生效。
- **pwsh 裸奔**（B5）保护规则与命令分类原来只对 `bash` 生效，`pwsh` 无退出码也切、
  diff/测试输出也切。现在两者同等处理。
- **关键词分档**（B6）`keywordLine` 加话题前缀后形如 `] 「话题」 词：…`，
  旧匹配 `'] 词：'` 认不出，关键词块被误标成事实行。改按"块头但不含『原文按 seq 取回』"判定。
- **Windows 安装链路**（B3/B4/B7）`install.ps1` 用 `List.Insert` 代替降序切片
  （vcc 是最后一个元素时会重复）；vcc 行没有 `disabled` 字段时也能插入 `disabled: true`；
  `setup.mjs` 的自检改用 `pathToFileURL`，不再把裸 Windows 路径当 ESM 说明符。

## 没改的

- `keepTurns` 仍是未被读取的配置项：删或实现都要改行为，留到下一版。

## 测试

259 项全通过（含新增的撞预算回归、符号链接布局自检）。
