# Changelog

本文件记录用户可见的变化。格式遵循 Keep a Changelog，版本规则见 `AGENTS.md §版本号管理`。
日常改动只追加到「未发布」；只有发版提交才动 `dsh-plugin/package.json` 的 `version`。

## 0.3.1 — 2026-12-18

### 变更

- **会话列表默认只发最近窗口**：网关转发 `/api/session/list` 时只保留最近 200 个根会话锚点、
  它们的子代理后代、运行中的会话及祖先链，省略旧会话与空闲空白占位；保留行原样、顺序不变。
  需要翻旧会话时访问 `/?devbridge_sessions=all` 恢复全量，`/?devbridge_sessions=<数字>` 改窗口，
  `default` 恢复默认；偏好 Cookie 不转发给 DSH。
- **长会话首屏快照与历史分页瘦身**：网关向远端首页注入同源脚本，把 DSH 客户端的
  `session/follow` 首屏请求从默认最多 500 条消息收窄为 5 条消息 / 1 个回合，并在转发
  `POST /api/session/page` 前把分页请求收窄为 20 条消息 / 5 条最小 / 1 个回合。重会话实测
  首屏快照 2,604,717 → 169,826 字节（-93.5%），事件 1364 → 33，本地生成 38 → 11 ms；
  实时更新仍是增量，更早历史仍可按页加载。不新增配置或状态字段。
- **声明 DSH 版本要求**：`package.json` 的 `engines` 增加 `dsh: ^0.3.0-rc.1`，DSH 安装与
  激活按它判定——版本不匹配会明确拒绝（`incompatible-version`）并报出运行版本，而不是装上
  之后才在运行期发现接口不存在。0.2.x 的启动令牌回退代码保留，但不在支持范围内
  （没有 0.2.x 的回归环境）。

## 0.3.0 — 2026-12-14

### 变更

- **适配 DSH 0.3：自动获取启动令牌。** DSH 0.3 不再把启动令牌挂到进程内服务，
  改为在 `webserver/entry-url` 事件里交出带 `token=` 的入口 URL。插件现在监听该
  事件，并在启动 / 热重载时主动请求一次（web-app 只在启动时广播一次）；
  网关用新令牌兑换 DSH 会话 Cookie，远端扫码后不再需要手工粘贴启动链接。
  旧版 DSH 仍按「进程内服务 → `~/.dsh/web-token` → 手工粘贴」回退。

### 修复

- **插件热重载不再累积入口事件监听器**：监听器与兜底定时器随插件卸载一起清理，
  profile 反复热更新不会在长生命周期的 webServer 上下文上留闭包。

## 0.2.3 — 2026-12-09

### 变更

- **动态 JSON 不再现场 brotli q10**：`/api/session/list` 这类每次都会变的 JSON 改用
  q6 快压（458 KB vs 427 KB，但 31 ms vs 1035 ms），网关本地 TTFB 从 1.87 s 降到
  0.56–0.90 s，经隧道从浏览器口径的 2.11 s 降到约 1.3–1.6 s。静态构建产物仍走
  在线 q10 / 预热 q11 + 内容寻址缓存。
- **首屏导航的 103 Early Hints 暂不启用**：本地验证能省一个下载 RTT，但实测
  DevBridge 中继不透传 1xx——浏览器带 `Accept: text/html` 访问时最终响应会被吞成
  空 200，远端整站打不开。代码保留在 `DSH_DEVBRIDGE_EARLY_HINTS=1` 开关后面，
  默认关闭，等中继支持后再打开。
- **首屏预热失败自动重试**：启动瞬间 DSH 未就绪时最多重试 3 轮，避免首屏资源一直冷着。

## 0.2.2 — 2026-12-05

### 变更

- **远端首屏传输优化**：网关把上游 DSH 的 gzip 响应重压成 brotli（q10）并缓存到
  `~/.dsh/devbridge-remote/cache/`，带内容哈希的构建产物（`/assets/*-<hash>.*`）改发
  `public, max-age=31536000, immutable`，启动后后台预热首屏大包。实测首屏 wire 从
  4.76 MB 降到约 2.89 MB（插件包 1.65→0.94 MB、1.91→1.13 MB，`index` 370→276 KB，
  `/api/session/list` 593→361 KB），远端 headless 冷加载（清缓存、62 请求）导航到 load
  结束约 1.6 s。不支持 `br` 的客户端、WebSocket 行为不变（GET 之外只额外压缩 JSON
  响应）；压缩失败自动回退原样。

### 修复

- **插件被热更新重载后，侧边栏不再永久「未就绪」**：控制面 `x-devbridge-api` 令牌改为
  同一 DSH 进程内稳定，跨插件重载复用，DSH 重启才换。此前插件每次被 profile 热更新
  重新 apply 都会生成新令牌，而 DSH 桌面壳只在 Host 启动时取一次页面注入，旧页面拿不到
  新值，只能一直 401；隧道、网关和 host 其实都在正常运行。
- **令牌过期时面板说清原因并给出恢复入口**：401 不再笼统显示「控制面不可达」，而是提示
  页面令牌已过期、隧道不受影响；Web 端给「刷新页面」，桌面端给「转到独立控制页」，
  侧边栏标签也不再显示误导性的「未就绪」。

## 0.2.1 — 2026-12-03

### 修复

- **隧道被残留 host 占用后能自动恢复**：DSH 被强制退出或崩溃时，`devbridge host`
  子进程会被 reparent 到 PID 1 并继续占用隧道，新启动的 host 立刻被中继拒绝
  （`duplicate host, tunnel already has a listener`，退出码仍是 0），面板只会无限重连。
  现在插件只清理「父进程已退出」的同隧道残留（父进程仍在的实例一律不碰，避免打断
  另一个 DSH），清完重试一次；清不掉则给出 `tunnel-busy` 与 `ps ax | grep "devbridge host"`
  排查指引，不再空转。

## 0.2.0 — 2026-11-27

### 变更

- **失败限流阈值放宽到 100 次 / 10 分钟**：保持按次数限流的机制不变，避免一次页面
  刷新因并发 401 就把正常会话锁住 10 分钟。
- **面板新增「重置失败计数」按钮**：远端出现「尝试过多，请稍后再试」时，在本机面板
  点一下即可立即解除，不必等窗口过期或重启 DSH；「运行状态」会显示当前计数与阈值。
  计数仍只在网关进程内存，不落盘。

### 修复

- **自启动开关真正生效**：bundle 的 `cordis.patch.yml` 不再写死 `autoStart: false`
  等可调项，面板保存到 `config.json` 的值不会再被启动时的默认值覆盖；`/api/status`
  与 `/api/config` 补上 `autoStart` 回显，保存后本进程立即反映，下次 DSH 启动按开关
  自动开隧道。默认仍是关，必须由人在面板开启。

## 0.1.4 — 2026-11-05

### 安全

- **控制面 Host 校验收紧**：只接受精确的 `127.0.0.1`、`localhost`、`::1`，拒绝
  `127.0.0.1.evil.com`、`127.0.0.1.nip.io` 等前缀变体。修复 DNS rebinding
  可从同源脚本读取控制页注入的 `x-devbridge-api` token、进而接管远控配置的问题。
- 集成测试覆盖：伪造 Host 与正确 API token 组合仍返回 403；正常回环 Host 不受影响。

## 0.1.3 — 2026-11-05

### 修复

- **DSH 重启后远端页面不再要求重新扫码**：网关把 launch token 兑换到的 DSH 会话 Cookie
  只缓存在内存，并在每个已鉴权 HTTP / WebSocket 请求转发前注入上游，覆盖浏览器里上一次
  进程留下的旧 `dsh-auth-*`；缓存为空时按需兑换，失败冷却 5 秒。
- DSH Cookie 与 launch token 仍不落盘、不进日志、不出现在 `/api/status`；网关自己的
  `dbr_session` 校验逻辑不变。

## 0.1.2 — 2026-11-05

### 修复

- **隧道端口自动对账**：每次开启/重启远控时，自动清理隧道里网关端口以外的历史残留端口，
  再启动 `host`；不再需要手动执行 `devbridge port delete`，也不再为每个残留端口生成链接。
- **多入口只发布可用 URL**：`host` 输出多条 `Tunnel URL` 时，优先选择网关端口那一条；
  跨 chunk 断行也能正确拼接，不再把不可达端口写进 `state.tunnelUrl`、面板与二维码。
- 清理能力缺失或单个端口删除失败只降级并继续启动；端口级日志降为 `debug`，
  默认面板不展示清理细节。

## 0.1.1 — 2026-11-05

### 变更

- **移除应用层加密核心**（`lib/e2ee.js` 与对应单测）。在「手机纯浏览器 + 保留原生 UI +
  中继不可信」三条同时成立时，这层只能防被动留存、防不了中继改写下发脚本窃取密钥，
  已按 ADR 0001 否决。README、`SECURITY.md`、架构文档统一声明「中继可见明文」，
  不再保留默认未启用的加密设施。推理与被否决的备选见
  `docs/decisions/rejected/0001-drop-application-layer-e2ee.md`。
- **发布凭据改为 OIDC 可信发布**：`publish.yml` 不再读取 `NPM_TOKEN`，改用 npm
  Trusted Publishing（GitHub Actions OIDC + `id-token: write`），发布时附 provenance。
  仓库与包设置里都不再需要长期令牌。

### 修复

- 发布后自检改用 packument `versions` + tarball 直连判定，轮询窗口从 3 分钟拉到 6 分钟，
  避免 registry 传播慢导致的假红。

## 0.1.0 — 2026-11-05

首个公开版本。

### 功能（现状）

- DSH 插件形态：DevBridge 出站隧道 + 回环鉴权网关（令牌 / HMAC 会话 Cookie / 失败限流 /
  外部身份头剥离）、侧边栏席位与不依赖客户端注入的独立控制页。
- 隧道生命周期：CLI v0.2.x 预检、隧道与端口复用、host 看护与重连、`blocker` 归因；
  DSH 启动令牌多来源发现与面板手工兑换。
- 安装体验：npm 包按需安装 devbridge CLI、DSH 侧懒安装兜底、`npm run doctor` 独立体检。
- 应用层端到端加密**核心**：`dsh-plugin/lib/e2ee.js`（ECDH P-256 / HKDF-SHA256 /
  AES-256-GCM，AAD 绑定会话、方向与序号防重放，二维码带网关公钥指纹）与
  `dsh-plugin/tests/e2ee.test.mjs`。**浏览器侧实现与网关 / 面板接线进行中，默认未启用**，
  见 `README.md §传输与加密现状`。

### 开源与工程

- 新增 `AGENTS.md`（开源标准十条、仓库红线、设计铁律、开发流程）与
  README / CONTRIBUTING / SECURITY / CODE_OF_CONDUCT / LICENSE / 插件 README。
- 新增 `docs/`：文档导航与规矩、架构、API / 配置 / 状态三份冻结契约、spec 与 ADR 流程、
  当前断点与发布前待办。
- 新增机械闸门：`scripts/gate.sh`、`verify_docs.py`、`scan-secrets.sh`、提交钩子、
  CI 回归工作流，以及 `dsh-plugin/tests/contracts.test.mjs`（路由 / 配置 / 状态 / 版本 /
  构建产物对账）。
- 新增自动发布：`.github/workflows/publish.yml` 在打 `vX.Y.Z` tag 后校验版本一致、
  跑全量门禁、打包预演，并发布到 `registry.npmjs.org`。
