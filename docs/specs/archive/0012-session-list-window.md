# 0012 · 会话列表按最近窗口播放（`/api/session/list` 瘦身）

- 状态：已验收（2026-12-17，待发 0.3.1）
- 目标版本：0.3.1
- 日期：2026-12-17

## 背景

远端每刷新一次页面，DSH 的 `/api/session/list` 都会回全量会话：2026-12-17 实测 8027 行、
10.4 MB，其中 4938 行是几乎不会在侧边栏单独展示的子代理、1228 行是空白占位会话；即使
网关已用 brotli q6，线上仍有约 914 KB，隧道内单次要 1.3–1.6 s，成了翻会话的主要卡点。
DSH 宿主接口没有分页参数，客户端又把「响应里没有的行」当成已删除，不能靠原生分页。

## 方案

1. 新增 `lib/session-list.js` 纯函数，只整形网关转发的 `POST /api/session/list` 成功响应：
   - 根会话按列表原顺序取最近 `N` 个「有内容或仍在运行」的锚点（默认 200）：非空白、
     或 `running` / `agentAvailable`、或被选中的父会话；
   - 保留锚点的整棵子代理后代、所有运行中的会话及其祖先链，其余旧会话与空闲空白占位
     不下发；不改写任何保留行的字段，保持原顺序；
   - 非该接口、非 200、非 JSON、结构不认识或体积超上限时一律原样透传。
2. 逃生口：访问 `/?devbridge_sessions=all` 写入偏好 Cookie，之后会话列表不再裁剪；
   `/?devbridge_sessions=<数字>` 改最近窗口大小（1–10000）；`/?devbridge_sessions=default`
   恢复默认。偏好 Cookie `dbr_sessions` 只含 `all`/数字，`HttpOnly; SameSite=Lax; Path=/`，
   网关不转发给 DSH，登出不清除；带 `t=` 的入口链接也可同时带该参数。
3. `gate.js` 对需要整形的响应走缓冲：上游 gzip 先解压，整形后按协商重新 brotli q6；
   不支持 `br` 的客户端拿到整形后的明文 JSON。加 `x-devbridge-sessions: kept/total` 响应头
   便于核对（仅在发生整形时）。
4. 文档：`docs/specs/contracts/01-api.md`、两份 README、`CHANGELOG.md` 未发布段、
   `docs/implementation/PROGRESS.md` 同步。

## 非目标

- 不改 DSH 原生代码或客户端 store；不提供无限滚动的新 UI，旧会话需要时用 `all` 打开。
- 不改变鉴权、`DEFAULTS` 与 `state.json`；不加配置键。窗口大小是网关内部默认值，
  个别需要可走查询参数。
- 不缓存会话列表；列表随会话更新，裁剪只省传输，不省 DSH 宿主生成全量列表的时间。

## 验收

- [x] 纯函数单测：旧根与它的子代理被省略；最近锚点、运行中会话及祖先链、后代保留；
      空白空闲占位省略；原数组与行对象不被修改；畸形响应返回 `null`。
- [x] 网关单测：br 与无 br 客户端都拿到裁剪后的 JSON；`dbr_sessions=all` 返回全量且该
      Cookie 不出现在发给上游的请求里；带 `t=` 的入口能同时写偏好 Cookie。
- [x] 真实远端：`/api/session/list` 响应行数与字节显著下降、页面可用，`?devbridge_sessions=all`
      可恢复全量。
- [x] `bash scripts/gate.sh --quick` 与 `cd dsh-plugin && npm test` 全绿。

## 契约影响

- [x] `docs/specs/contracts/01-api.md`：网关自身路径补充 `/?devbridge_sessions=<值>` 与偏好 Cookie
- [x] `docs/specs/contracts/02-config.md`：不新增配置键
- [x] `docs/specs/contracts/03-state.md`：不写状态字段
