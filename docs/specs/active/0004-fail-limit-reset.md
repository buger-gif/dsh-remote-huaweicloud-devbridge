# 0004 · 限流阈值放宽与面板重置失败计数

- 状态：实施中
- 目标版本：0.2.0
- 日期：2026-11-07

## 背景

公网侧鉴权网关（`dsh-plugin/lib/gate.js`）按「同 IP 失败次数」限流：任一请求 401
记一次，10 分钟内累计 10 次就对所有请求返回 429「尝试过多，请稍后再试」。隧道链路里
`devbridge host` 从本机连到回环网关，`req.socket.remoteAddress` 恒为 `127.0.0.1`，
所有远端设备与并发请求共用一个计数桶。一次未登录页面刷新即可攒满 10 次 401，把已登录
的正常会话一并锁住；429 发生在身份校验之前，输对令牌也进不去，只能等窗口过期或重启
进程。`docs/implementation/PROGRESS.md` 已把共桶记为可用性 DoS 风险。

用户拍板：限流机制保持按次数不变，只把默认阈值放宽到 100，并在面板提供按钮立即清空
计数，作为人工兜底。

## 方案

- `DEFAULTS.maxFails` 由 `10` 改为 `100`；`failWindowMs` 与判定顺序不变。
- `Gate` 增加 `failStats()`（当前窗口内累计失败数与阈值，顺手清掉过期桶）和
  `resetFails()`（清空全部桶并返回清除数）；`status()` 带出 `fails`。
- 控制面新增 `POST /api/gate/fails/reset`：仍走同源三层校验与 `x-devbridge-api`，调用
  `gate.resetFails()`，返回 `{ ok, cleared, fails }`；日志只记次数，不记 IP 与令牌。
- 面板「控制」区加「重置失败计数」按钮，「运行状态」加一行 `N / 100` 读数；改完
  `web/panel.js` 必须重建 `lib/client.js`。
- 单测覆盖默认值、429 后重置立即解除；集成测试覆盖新路由与 `gate.fails` 读数。

涉及文件：`dsh-plugin/lib/config.js`、`lib/gate.js`、`lib/control.js`、`web/panel.js`、
`lib/client.js`（构建产物）、`tests/core.test.mjs`、`tests/gate.test.mjs`、
`tests/integration.test.mjs`、`docs/specs/contracts/01-api.md`、
`docs/specs/contracts/02-config.md`、`SECURITY.md`、`dsh-plugin/README.md`、
`CHANGELOG.md`、`docs/implementation/PROGRESS.md`。

## 非目标

- 不改限流算法（固定窗口 + 次数）、不改判定顺序、不改 `allowAnonymous` 语义。
- 不按设备 / 会话拆分计数桶，不给 `POST /__devbridge__/login` 的错误令牌计数，
  不补 `dbr_session` 的 `Secure`；共桶导致的可用性 DoS 仍在，只在
  `docs/implementation/PROGRESS.md` 保留风险说明。
- 不把失败计数写进 `state.json`（仍只在进程内存，重启即清零）。
- 不提供自动定时重置；重置只能由人在面板点一次。

## 验收

- [x] `DEFAULTS.maxFails === 100`，`docs/specs/contracts/02-config.md` 与
      `dsh-plugin/README.md` 的速查表同步。
- [x] 触发 429 后清空计数，正确令牌随即可用（单测）；
      `POST /api/gate/fails/reset` 返回 200 且缺控制面 token 时 401（集成测试）。
- [x] `/api/status` 带出 `gate.fails` 的当前计数与阈值；面板显示读数与按钮。
- [x] `bash scripts/gate.sh` 全绿（6/6）。
- [ ] 重启 DSH 进程加载新版本后，在真实隧道链路上点按钮实测 429 解除。

## 契约影响

- [x] `docs/specs/contracts/01-api.md`（新增 POST 路由，`/api/status` 返回要点）
- [x] `docs/specs/contracts/02-config.md`（`maxFails` 默认值与内存计数说明）
- [ ] `docs/specs/contracts/03-state.md`（计数只在内存，无 state 字段变化）
