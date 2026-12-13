# CHANGES 1.5.2（2026-12-13）

## 兼容：DSH 0.3.0-rc.1

DSH 0.3 在加载 profile bundle 时会用 `dsh-app-boot` 的 `evaluatePluginCompatibility` 比对
`engines.dsh`：不满足就把整个 bundle 丢进 `skippedBundles`，**不报错、不打印**，插件直接消失。

- `engines.dsh`：`^0.2.2-rc.1` → `^0.3.0-rc.1`。
- `peerDependencies` 同步到 `^0.3.0-rc.1`：`dsh-compaction`、`dsh-llm`、`dsh-util-values`；
  `schemastery` 提到 `^3.20.0`（0.3 带的是 3.20.0）。

`engines.dsh` 是唯一裁决者，`peerDependencies` 在它存在时不会被用来判定；两边一起改是为了
安装告警与以后去掉 `engines.dsh` 时仍然正确。

## 测试：跟着 0.3 的会话 API 走

`test/tool-prune.test.mjs` 原来用 `Session.create(id, events, header)`，0.3 里 `Session` 从
`@deepseek-ai/dsh-session` 挪到了 `@deepseek-ai/dsh-session-store`，构造方式变成
`Session.fromData(data, { mode })`。现在改成公开构造路径：

```js
const log = checkSessionLog(header.id, header, [], 0)
const data = new ArraySessionData(log, undefined)
const session = Session.fromData(data, { mode: 'create' })
```

顺带把断言里的 seq 从 1 起改成 0 起：真实会话日志本来就是 0 起（现网会话文件里最小 seq 是 0），
旧的测试夹具只是因为 `Session.create` 多垫了一条事件才从 1 开始。

## 验证

- 在 DSH 0.3 的宿主包里跑全量测试：385 项、0 失败（`node scripts/test.mjs` 退出码 0）。
- 用 0.3 asar 里抽出来的 `dsh-compaction` / `dsh-llm` / `dsh-util-values` / `schemastery`
  `import` 插件入口成功，静态接口没有断。
- 尚未验证：真正在 0.3 会话里跑一次压缩（要重启客户端并触发阈值），以及 0.2.x 上的回归
  —— 0.2 的宿主包已经随客户端升级被替换，本地没法再跑。
