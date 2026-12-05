# 0008 · 隧道传输优化：brotli 重压缩、静态资源长缓存、首页预热

- 状态：已实施（2026-12-05 远端实测通过，已归档）
- 目标版本：0.2.2
- 日期：2026-12-05

## 背景

远端经 DevBridge 打开 DSH Web 首屏约 40 秒，实测归因（2026-12-05）：

- 隧道下行当时测得是硬上限：单连接 113–116 KB/s，4 路并发聚合 120 KB/s，8 路并发仍是
  122 KB/s；本机宽带下行 2.5 MB/s，所以慢不在用户网络、也不在本机。**2026-12-05 复测
  修正**：隧道 host 重启后下行约 2 MB/s，120 KB/s 的限速未再复现，所以下面「按 122 KB/s
  折算」只作旧口径参考，真实冷加载以末条实测为准。
- 首屏 wire 总量约 4.76 MB，其中两个插件拼接包占 3.56 MB：
  `plugins/??`（57 个内置模块）1.65 MB、`plugins/??`（30 个已装模块，含
  mnemon/ai-team 等）1.91 MB；`assets/index-*.js` 370 KB、`vendor-*.js` 210 KB。
- DSH 的 Web 服务端用 `compression` 中间件且默认 `level = 1`，只发 gzip；同样的
  内容用 brotli-11 压：U2 1,655,141 → 938,929（−43%），U3 1,907,508 → 1,132,328
  （−41%），四个大资源合计 4.14 MB → 2.50 MB（−40%）。
- `assets/*-<hash>.js|css` 由 DSH 以 `cache-control: no-cache` 发出，远端每次进入
  都要重验证（1 个 RTT ≈ 266 ms）；而文件名带内容哈希，本可以永久缓存。

用户要求：不关任何插件、不改 DSH 原生代码，只在插件里把能优化的优化到最好。

## 方案

新增 `lib/optimize.js`，由网关在**已鉴权**的代理路径内调用：

1. **brotli 重压缩 + 磁盘缓存**
   - 仅处理 `text/javascript`、`text/css`、`application/json`、`text/html`、
     `image/svg+xml`、`application/manifest+json`，且客户端的
     `Accept-Encoding` 含 `br`、响应 200、无 `Range`、无 `no-transform`、
     体积 ≤ 32 MB、非 `text/event-stream`。
   - GET 之外只处理 JSON 响应（`fetch().json()` 本来就要等完整 body，缓冲不增加
     可感知延迟）；`HEAD` 与流式类型一律原样透传。
   - 用 `zlib.brotliCompress`（异步，走线程池）压缩：在线请求 quality 10
     （7 MB 的包约 2.2 s，比 q11 只大 1.7%），预热 quality 11（后台跑，不吃首屏时间）。
   - 结果写入 `<stateDir>/cache/<sha256(v1|url|etag|last-modified|解码后内容哈希)>.br`
     （目录 700、文件 600），内存 LRU 保留最近 96 MB、磁盘上限 512 MB、30 天未用清理。
     缓存键按**解码后**内容算：上游 gzip 是流式压的，同一内容每次线上字节不同，
     按线上字节做键会永远命不中。
   - 并发同 key 只压一次（in-flight 表）；命中缓存直接回 `content-encoding: br`。
   - 响应头：去掉 `content-length` / `content-encoding` / `transfer-encoding`，
     写新的 `content-length`、`content-encoding: br`、`vary: accept-encoding`；
     `etag` 原样保留（弱 ETag 语义不变，304 仍走上游）。
   - 压缩失败、超限、流式响应一律回退到原来的 `up.pipe(res)`，绝不把页面弄坏。
   - 不支持的客户端（`Accept-Encoding` 无 `br`）完全走原路径。

2. **带哈希静态资源改长缓存**
   - 路径匹配 `/assets/<name>-<hash8+>.(js|css|woff2?|svg|png|webp)` 的 200/304
     响应，把 `cache-control` 改成 `public, max-age=31536000, immutable`。
   - 文件名含内容哈希，换版本必换名，所以不会读到旧内容；`plugins/??…&rev=`
     本来就是 `immutable`，不动。

3. **启动预热**
   - 网关监听成功后，后台用 DSH 会话 Cookie 取一次 `/`，从 HTML 里抽出
     `./assets/…` 与 `plugins/??…` 的 `href/src`，逐个取回并压缩进缓存。
   - 只做一次、顺序执行、失败只记 debug；不影响启动与首访。

4. 新增 `status().optimizer` 只读计数（命中/压缩/字节），面板不展示，排障用。

## 非目标

- 不改 DSH 的压缩中间件或前端构建，不做插件懒加载；
- 不动 `/api/session/list` 的响应裁剪（原生代码）；
- 不引入第三方依赖，不新增配置键（常量在 `lib/optimize.js`）；
- 不改隧道参数（CLI 无带宽档位）。

## 验收

- [x] `bash scripts/gate.sh --quick` 绿。
- [x] `node --test tests/optimize.test.mjs tests/gate-optimize.test.mjs` 绿（新增 12 个用例，全量 78+ 通过）。
- [x] 实测：`accept-encoding: br` 经网关取 U3 拼接包返回 `content-encoding: br`
      （1,907,508 → 1,151,083 B），解码后与上游内容一致；二次请求 `x-devbridge-cache: hit`
      且不再重复压缩（12 ms 返回）。
- [x] 实测：`/assets/*-<hash>.js` 响应头为 `cache-control: public, max-age=31536000, immutable`。
- [x] 实测：不带 `br` 的客户端仍拿到原样 gzip（1,907,508 B，无 `x-devbridge-cache`）；WebSocket 与 `/api/*` 走原路径。
- [x] 远端冷加载（新浏览器上下文）实测通过：首屏 wire 4.76 MB → 2.89 MB，页面导航到
      load 结束 **1.6 s**（62 个请求；最大两个拼接包 1,107 KB / 918 KB，`/api/session/list`
      593 KB gzip → 361 KB br）；隧道同一时段测得约 2 MB/s。脚本口径见
      `docs/implementation/PROGRESS.md §现在到哪了`。

## 契约影响

不动 `docs/specs/contracts/` 三份契约：不新增 `/api/*` 路由、不新增 `DEFAULTS` 配置键
（常量在 `lib/optimize.js`）、不改 `state.json` 字段。`status().optimizer` 只是内存计数，
不落盘、面板不展示。