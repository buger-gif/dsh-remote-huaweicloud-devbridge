# 0013 · 长会话首屏快照与历史分页窗口收窄

- 状态：已验收（2026-12-18，待发 0.3.1）
- 目标版本：0.3.1
- 日期：2026-12-18

## 背景

远端打开一个工具调用很多的长会话时，DSH 客户端在 `session/follow` 首帧请求默认最多
500 条消息、50 条最小、2 个回合；实测一个重会话首屏快照为 2,604,717 字节、1364 条事件，
其中大部分是工具调用历史，隧道里单次就要数秒。每次实时连接重连都会重发这份快照。
「加载更早」走 `POST /api/session/page`，默认每页同样可能拉回很大的历史窗口。

## 方案

1. 新增 `lib/stream-optimize.js` 纯函数：`shrinkHistoryRequest()` 只调小 `maxMessages`
   与 `turnWindow`，不放大调用方本来就要求的更小窗口，不修改原对象，保留其余字段；
   `FOLLOW_LIMITS = 5 条 / 1 条最小 / 1 回合`，`PAGE_LIMITS = 20 条 / 5 条最小 / 1 回合`。
2. 网关在返回远端首页 HTML 时，于 `<head>` 后注入幂等同源内联脚本
   （`id="devbridge-stream-window"`），只包装 `WebSocket.prototype.send` 的文本帧：
   仅当帧是 `type:"open"`、`endpoint:"session/follow"` 时改写
   `payload.args.request`；其他帧、非文本帧、解析失败一律原样发送。网关不解析 WS 帧。
3. 网关对 `POST /api/session/page` 请求体（上限 1 MiB）在转发前调用
   `transformPageBody()`，仅改写 `type:"client-request"` + `method:"session/page"` 的窗口参数；
   其他路径、方法、畸形或超限请求体保持原行为。
4. 只改网关注入脚本与转发行为，不改 DSH 客户端构建产物、鉴权、Cookie 转发或压缩策略。

## 非目标

- 不实现跨重连的增量同步或断点续传：DSH 的 `session/follow` 请求没有 afterSeq/cursor，
  每次重连都会重发快照，需要改 DSH 协议，不在插件里伪造。
- 不把历史存进 localStorage，也不把静态资源改走第三方公共 CDN；大 bundle 已有内容哈希
  与 `immutable` 长缓存，同页复用命中浏览器 HTTP 缓存。
- 不改 DSH 客户端 UI；更早历史仍使用原「加载更早」交互。

## 验收

- [x] 纯函数与注入脚本单测覆盖：只收窄不放大、不改原对象、非目标帧/方法原样返回、
      注入幂等、无 `<head>` 不改 HTML；网关集成覆盖 br/明文首页注入与 `session/page` 改写。
- [x] 本地浏览器实测同一重会话：首屏 2,604,717 → 169,826 字节（-93.5%），事件 1364 → 33，
      生成耗时 38 → 11 ms；注入标记为真，projections 约 100 KB 为剩余下限。
- [x] 插件热重载后网关首页已注入 5/1/1 常量，本地探针读到新窗口；`npm test` 与全量门禁全绿。

## 契约影响

- [ ] `docs/specs/contracts/01-api.md`（未新增或修改插件控制面 `/api/*` 路由；网关代理的
      DSH `/api/session/page` 请求体内部收窄，不改变控制面契约）
- [ ] `docs/specs/contracts/02-config.md`（未新增配置键或默认值）
- [ ] `docs/specs/contracts/03-state.md`（未写入状态字段）
