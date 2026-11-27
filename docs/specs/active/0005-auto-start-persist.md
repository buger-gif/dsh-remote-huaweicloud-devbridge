# 0005 · 自启动开关真正持久化并生效

- 状态：实施中
- 目标版本：0.2.0
- 日期：2026-11-27

## 背景

面板勾选「DSH 启动后自动开启远控」并保存后，`config.json` 里确实写入了
`autoStart: true`，但重启 DSH 后插件仍按 `false` 启动，隧道保持 `idle`。

三个事实叠加造成「开关是假的」：

1. 插件自带的 `dsh-plugin/cordis.patch.yml` 在插入插件行时写死了
   `config.autoStart: false`（以及其他可调项）。按
   `docs/specs/contracts/02-config.md §优先级`，Cordis entry config 覆盖
   `config.json`，于是面板写入的值每次启动都被自己的 bundle 默认值盖掉。
2. `GET /api/status` 的 `config` 对象没有带 `autoStart`。面板每 5 秒刷新时
   用 `s.config.autoStart` 回填复选框，永远是 `undefined → false`；保存成功后
   看起来也像没保存。
3. `POST /api/config` 只写文件，不更新进程内配置。保存后顶部状态与复选框
   在本进程内一直显示旧值，直到重启；这加重了「保存是假的」的观感。

## 方案

1. **bundle patch 不再钉死运行时可调配置。** `dsh-plugin/cordis.patch.yml`
   只保留插件行（id / name），`enabled`、`autoStart`、`gatePort` 等一律交给
   `DEFAULTS`。面板写入的 `config.json` 因此能覆盖默认值；profile 补丁层里
   **显式**写的 config 仍优先（运维可固定关死），环境变量仍然最高。
2. **状态回显补齐。** `GET /api/status` 的 `config` 增加 `autoStart`；
   `GET /api/config` 自然同源返回。
3. **保存后本进程立即回显。** `POST /api/config` 在写文件成功后，把
   `autoStart` 合并进进程内配置；响应增加 `applied` 列出已生效键。
   面板把自启动复选框改成「勾选即保存」：`change` 时直接 POST，成功后刷新状态，
   失败回滚勾选；批量「保存配置」按钮仍保留。
   `gatePort` / `devbridgeBin` 仍需重启 DSH，`tunnelName` 与隧道参数需重建隧道，
   保持返回 `note` 说明。
4. **回归测试。** 契约测试扫描 `cordis.patch.yml`，禁止再把 `autoStart` /
   `enabled` / `gatePort` / `allowAnonymous` 等写进 bundle config；
   集成测试保存 `autoStart: true` 后断言状态、配置文件与权限。
5. **文档。** 契约 02 写清「bundle 默认值不落 patch」；插件 README 与
   `CHANGELOG.md` 未发布段同步；`PROGRESS.md` 记下断点。

会动到的文件：

- `dsh-plugin/cordis.patch.yml`
- `dsh-plugin/lib/control.js`、`dsh-plugin/lib/index.js`
- `dsh-plugin/tests/contracts.test.mjs`、`dsh-plugin/tests/integration.test.mjs`
- `docs/specs/contracts/02-config.md`、`dsh-plugin/README.md`、`CHANGELOG.md`、
  `docs/implementation/PROGRESS.md`

## 非目标

- 不改变 `autoStart` 的默认值（仍为 `false`，必须由人开启）。
- 不在勾选保存的当下立刻启动隧道；`autoStart` 只作用于下一次 DSH 启动，
  需要立即联网仍点「开启远控」。
- 不调整配置优先级本身：`DEFAULTS < config.json < Cordis entry config < 环境变量`。
- 不改成监听公网或放宽鉴权。

## 验收

- [ ] `dsh-plugin/cordis.patch.yml` 的 config 段不再出现 `autoStart` 等键；
      干净环境下 `resolveConfig({}, env)` 读到 `config.json` 的 `autoStart: true`。
- [ ] `GET /api/status` 与 `GET /api/config` 都返回 `config.autoStart`。
- [ ] `POST /api/config {autoStart:true}` 后：`config.json` 为 `true`（0600），
      本进程 `GET /api/status` 的 `autoStart` 与 `config.autoStart` 均为 `true`。
- [ ] 面板勾选自启动即保存（无需再点「保存配置」），5 秒轮询后勾选状态不被刷回；
      保存失败时勾选回滚并提示原因。
- [ ] 重启 DSH 后日志出现自动启动路径，隧道不再停留在 `idle`（需本机真实重启验收）。
- [ ] `bash scripts/gate.sh --quick` 与 `bash scripts/gate.sh` 全绿。
- [ ] 相关文档与 `CHANGELOG.md` 未发布段已同步。

## 契约影响

- [x] `docs/specs/contracts/01-api.md`：`/api/status` 的 `config` 增加
      `autoStart`；`/api/config` 写接口返回 `applied`。
- [x] `docs/specs/contracts/02-config.md`：补充 bundle patch 不钉死默认值的优先级说明。
- [ ] `docs/specs/contracts/03-state.md`：不涉及，仍是 `state.json`，字段不变。