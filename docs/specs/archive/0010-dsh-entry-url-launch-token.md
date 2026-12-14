# 0010 · 适配 DSH 0.3：从 entry-url 事件获取启动令牌

- 状态：已验收（2026-12-14 实测，已归档）
- 目标版本：0.3.0
- 日期：2026-12-14

## 背景

DSH 0.3.0-rc.1 的鉴权插件不再把 `launchToken` / `authenticatedUrl()` 挂到进程内服务上，
只在 `webserver/entry-url` 事件的 `entries` 里 push 带 `token=` 的入口 URL
（`dsh-host-authentication-token` → `ctx.on('webserver/entry-url', …)`）。web-app 在
loader 稳定后只广播一次，且仅在 `printUrl` / `openBrowser` 打开时才广播。

插件原先的发现顺序（进程内服务 → `~/.dsh/web-token`）在桌面端拿不到 DSH 0.3 的新令牌：
网关用旧令牌去 `/connect` 兑换会话静默 401，远端页面报 `authentication required`，
用户只能手工把 `dsh web` 打印的启动链接粘进面板。

## 方案

1. `lib/launch-token.js`：新增 `entryUrlFromEntries(entries)`（取第一条带 token 的
   `entry.url`）；`discoverLaunchToken` 增加 `entryUrl` 参数，发现顺序改为
   人工粘贴 → `event:webserver/entry-url` → 进程内服务 → `file:web-token`。
2. `lib/index.js`：boot 时在 `webCtx` 与根 `ctx` 上监听 `webserver/entry-url`，用
   `queueMicrotask` 延后读取 entries（等 auth 插件的监听器同步 push 完）；web-app 只
   广播一次、热重载会错过，所以 boot 时以 WebServer 为 thisArg 主动
   `emit('webserver/entry-url', origin, entries)`，让 auth 插件同步回填；500 ms 后
   再兜底请求一次，避免 auth 服务晚于插件就绪。
3. 生命周期：卸载时移除两处监听器；兜底定时器挂插件自己的 `ctx.effect`，不在长生命周期
   的 `webCtx` 上累积（profile 热重载不泄漏监听器与闭包）。
4. 回归测试：单元覆盖入口事件优先级与 entries 提取；集成覆盖「热重载后主动请求拿到
   launch token」与「卸载后监听器被移除」。

## 非目标

- 不改 DSH 启动参数，不改 `/connect` 与会话兑换逻辑。
- 不把启动令牌写进 `state.json` / 日志 / 浏览器地址栏；仍只存进程内存，由网关在服务端兑换。
- 不为控制面路由放开匿名访问：DSH 0.3 默认 `auth: required`，由网关注入 DSH 会话 Cookie 满足。

## 验收

- [x] DSH 0.3.0-rc.1（桌面端插件于 12:41 热重载）实测日志出现
      「已从 DSH 入口事件捕获启动链接（主动请求）」；`/api/status` 为
      `hasLaunchToken: true`、`launchTokenSource: "event:webserver/entry-url"`。
- [x] 经网关兑换：`GET /?t=<访问令牌>` 302 并同时下发 `dbr_session` 与 DSH
      `dsh-auth-*` Cookie；带 Cookie 取 `/` 200（页面注入的 `DEVBRIDGE_REMOTE_TOKEN`
      存在），控制面 `/api/status` 200。
- [x] `cd dsh-plugin && npm test` 83 用例全绿；`bash scripts/gate.sh --quick` 全绿。
- [x] `docs/architecture.md`、`docs/implementation/PROGRESS.md`、`CHANGELOG.md`、
      `dsh-plugin/README.md` 已同步。

## 契约影响

- [ ] `docs/specs/contracts/01-api.md`：不涉及，`/api/*` 形状未变。
- [ ] `docs/specs/contracts/02-config.md`：不涉及，配置键与默认值未变。
- [ ] `docs/specs/contracts/03-state.md`：不涉及，`state.json` 字段未变；入口 URL 只在内存。