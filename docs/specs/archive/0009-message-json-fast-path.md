# 0009 动态 JSON 快压与首屏 Early Hints

- 状态：已实施（2026-12-09 实测，已归档）
- 目标版本：0.2.3
- 日期：2026-12-09

## 背景

spec 0008 上线后，静态构建产物的 wire 已从 4.76 MB 降到约 2.89 MB，但真实浏览器的
冷加载里 `POST /api/session/list` 仍是最大单点：它返回 4.99 MB JSON，上游 gzip 后
696 KB，网关按静态资源的 brotli q10 现场重压要 **1.0 s**，而这份数据每次会话变化都会
变，永远命中不了内容寻址缓存。实测该请求在远端浏览器里 `2.11 s`，仅它一项就明显拖慢
首屏进入会话的等待。

另外首屏两个插件包（57/30 模块，预热后约 0.94/1.13 MB）要等 HTML 抵达、浏览器解析出
`<link rel=preload>` 后才开始下载，白等一个 RTT。

## 方案

1. **动态 JSON 用 br q6、不写缓存**（`lib/optimize.js`）：`decide()` 识别
   `content-type: application/json`，返回 `quality: 6, cache: false`；`encodeBuffered`
   在 `cache=false` 时跳过 memory/disk/inflight。静态资源仍是在线 q10 / 预热 q11 +
   内容寻址缓存，互不影响。q6 比 q10 少约 30 KB（458 KB vs 427 KB），但快 33 倍
   （31 ms vs 1035 ms），对该响应是净胜。
2. **预热失败重试**：`#prewarm()` 最多 3 轮、每轮间隔 1.5 s，避免启动瞬间 DSH 未就绪
   时首屏资源一直冷着。
3. **HTML 导航回 103 Early Hints（已实现，默认关闭）**（`lib/gate.js`）：预热拿到首屏
   目标后缓存 `hintLinks`（插件包 + 入口脚本/样式，前 6 个）；`GET` 且 `accept: text/html`
   的导航在代理上游之前先 `writeEarlyHints({ link: … rel=preload })`，浏览器不必等首页
   body 就开始下载。**2026-12-09 实测**：DevBridge 中继不透传 1xx，带 `Accept: text/html`
   的请求最终响应被吞成空 200（`content-length: 0`），远端整站打不开；不带 Accept 的
   请求正常。这是中继侧限制，插件自身兜不住，因此默认关闭，只在
   `DSH_DEVBRIDGE_EARLY_HINTS=1` 时开启，等中继支持后再默认打开。

## 非目标

- 不缓存动态 JSON（省 30 KB 不值得冒会话数据过期的风险）。
- 不改 DSH 上游、不压缩 WebSocket、不动 `immutable` 的适用范围。
- 不做 Service Worker 级别的离线缓存（另议）。

## 验收

- 单元：JSON 走 q6 且 `cache=false`、静态走 q10 且可缓存；预热 3 轮重试；开关打开时
  103 带 `rel=preload` 的 link。
- 实测（经隧道）：`POST /api/session/list` 从浏览器 2.11 s 降到约 1.3–1.6 s（curl，
  458 KB），网关本地 TTFB 从 1.87 s 降到 0.56–0.90 s；103 在本地直连可用，但经
  DevBridge 中继会把 HTML 导航打成空 200，故默认关闭（见方案 3）。
- `bash scripts/gate.sh --quick` 与全量测试全绿（81 用例）。

## 契约影响

不改 `/api/*`、`DEFAULTS` 配置键、`state.json` 字段，`docs/specs/contracts/` 三份文件
无需改动。
