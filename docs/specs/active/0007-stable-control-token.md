# 0007 · 控制面令牌跨插件重载保持稳定

- 状态：实施中（代码与自动测试完成，待重启 DSH 做手动验收）
- 目标版本：0.2.2
- 日期：2026-12-03

## 背景

侧边栏席位每 20 秒读一次 `/api/status`，失败就把标签改成「华为云远控（未就绪）」。
2026-12-03 16:01 本机 profile 因一处无关配置热更新重新 apply 了插件：日志从头开始、
`devbridge host` 新起、`/api/status` 的 `phase` 是 `hosting`、网关也在监听，但已打开的
DSH 桌面窗口里席位一直显示「未就绪」。

原因不在隧道，而在控制面令牌的生命周期：

- `lib/index.js` 在模块求值时执行 `crypto.randomBytes(24)` 生成 `x-devbridge-api`，
  插件被重新 import/apply 就换一个新值；
- 页面里的令牌来自 DSH 的 index 注入（桌面版经 `DESKTOP_IPC.boot` 取一次
  `ready.injections`，Host 启动后不再刷新），旧页面拿不到新值；
- 于是旧页面的每次轮询都 401，面板只能显示「未就绪」；隧道、网关、host 全是好的，
  远端经网关访问 `/api/status` 也返回 200。

用户能做的只有重启 DSH 或改开独立控制页；面板上的「刷新」「重启隧道」都救不了，
因为问题在页面持有的令牌，不在隧道状态。这种「重载一次插件，面板就永久掉线」
必须消掉。

## 方案

1. 新增 `lib/control-token.js`：令牌放进
   `globalThis[Symbol.for("dsh-remote-huaweicloud-devbridge.controlToken")]`，
   首次调用时生成 24 字节 hex，之后同一 DSH 进程内复用。
   - `Symbol.for` 保证插件模块被重新求值时仍指向同一个键；
   - 令牌仍只存在进程内存，不落盘、不进日志、不进 `/api/status`；
   - DSH 进程重启才换新值，与 `docs/specs/contracts/03-state.md` 的「进程内」口径一致。
2. `lib/index.js` 改用 `controlToken()`，不再在模块顶层直接 `randomBytes`；
   三层校验的判定逻辑不变。
3. `web/panel.js` 把 401 与网络失败分开：
   - 席位标签在 401 时显示「华为云远控 · 需重启 DSH」，不再笼统写「未就绪」；
   - 面板内提示「插件在后台重载过，页面里的控制台令牌已过期；隧道不受影响」；
   - 提供按平台匹配的恢复入口：Web 端「刷新页面」，桌面端「转到独立控制页」，
     独立页自身只需刷新；桌面壳缓存了旧注入，刷新页面并不能拿到新令牌。
   - `lib/client.js` 由 `npm run build:client` 重建，不手改。
4. 文档同步：`CHANGELOG.md` 未发布段、`README.md` / `dsh-plugin/README.md` 的排障说明、
   `docs/architecture.md` 与控制面令牌有关的措辞（「一次性」改为「进程级」）、
   `docs/implementation/PROGRESS.md` 断点。
5. 单测 `tests/control-token.test.mjs`：用带查询串的动态 import 造出两个模块实例，
   断言拿到同一个令牌、格式为 48 位 hex、值就在约定的 `globalThis` 键上。

## 非目标

- 不改 DevBridge 访问令牌（`state.json` 的 `accessToken`）与轮换流程；
- 不把控制面令牌写到磁盘，也不新增换取令牌的公开接口；
- 不在 401 时自动刷新整页：用户可能正在输入，自动 reload 会打断；只给明确按钮；
- 不改 DSH 桌面壳的注入缓存（那是宿主行为，插件只能保证自己的值稳定）；
- 不放宽回环来源、回环 Host、Origin 三层校验。

## 验收

- [x] 同一进程内连续两次动态 import `lib/control-token.js`，`controlToken()` 返回值相同，
      且匹配 `/^[0-9a-f]{48}$/`（`node --test tests/control-token.test.mjs`）。
- [ ] 手动：重启 DSH 加载本改动后，侧边栏显示在线；再触发一次无关的 profile 热更新
      （插件被重新 apply），不刷新页面，席位仍能读到 `/api/status`。
- [ ] 手动：把页面注入的令牌改坏后调 `/api/status`，面板显示「页面令牌过期」而不是
      「未就绪」，Web 端有「刷新页面」、桌面端有「转到独立控制页」。
- [x] `bash scripts/gate.sh --quick` 全绿。
- [x] 相关文档与 `CHANGELOG.md` 未发布段已同步。

## 契约影响

- [ ] `docs/specs/contracts/01-api.md`：路由与请求头不变；只把令牌说明从
      「进程启动时生成」改成「进程内首次生成、跨插件重载复用」。
- [ ] `docs/specs/contracts/02-config.md`：不涉及（无新配置键）。
- [ ] `docs/specs/contracts/03-state.md`：不涉及（仍为进程内、不落盘、DSH 重启即换）。