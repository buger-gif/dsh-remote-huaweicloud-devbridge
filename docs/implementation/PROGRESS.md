# 当前断点与发布前待办

> 新会话第一读取点。本文是**唯一允许写时效指针**的地方：就地改写，不做沿革。
> 开源标准与红线在 `AGENTS.md`，文档规矩在 `docs/README.md`。

## 现在到哪了（2026-12-18 00:15 核对）

**最新发布 0.3.0，发布通道仍是 OIDC。** GitHub 公开仓库
<https://github.com/buger-gif/dsh-remote-huaweicloud-devbridge>（topics `dsh` / `dsh-plugin`）；
npm 包 `dsh-remote-huaweicloud-devbridge@0.3.0` 由 `v0.3.0` tag 经 Trusted Publishing 发布，
仓库与账号里都不存在长期发布令牌。

已核对的读数：

- `bash scripts/gate.sh`：**6/6 全绿**（js-check / docs / contracts / secrets / tests / redlines），
  本地 83 用例通过；`v0.3.0` 的 `publish`
  （[49224449074](https://github.com/buger-gif/dsh-remote-huaweicloud-devbridge/actions/runs/49224449074)）
  整条 success（版本校验 → 全量门禁 → 打包预演 → OIDC 发布 → 发布后自检）；
- npm 侧：`dist-tags.latest = 0.3.0`，tarball 直连 **HTTP 200 / 75,171 字节**，
  `shasum 78aa54f1...`，24 个文件、解包 221,111 字节；带 SLSA provenance（`dist.attestations`）；
- 0.2.1 修复（spec 0006）：DSH 异常退出留下的 `devbridge host` 会占住隧道，新启动只会无限重连。
  现在只清理父进程为 1 的同隧道残留并重试一次，清不掉就给 `tunnel-busy` 与排查命令；
  12-03 14:46 用真实 CLI 实测占用判定（不动父进程仍在的 host），自愈链路待重启 DSH 复验；
- 本机 desktop profile 是 `link:` 到工作区；2026-12-17 23:31 用插件管理禁/启一次重新 apply，
  控制面令牌进程内稳定、隧道 URL 未变（新 host pid），新网关代码已生效（版本号待发版时核对）；
  `~/.dsh/devbridge-remote/config.json` 已写 `autoStart: true`（`600`）；
- **远端首屏慢已修复（spec 0008 已归档，随 0.2.2 发布）**：网关新增 brotli 重压缩（在线 q10、预热 q11）
  + 磁盘缓存 + hashed 资源 `immutable` + 启动预热，经插件热重载与隧道 host 重启后已上远端。
  实测首屏 wire 4.76 MB → **2.89 MB**，headless Chrome 冷加载（清缓存、62 请求）
  导航到 load 结束 **1.6 s**；同口径隧道下行约 2 MB/s——注意这与 12-05 上午测到的
  122 KB/s 硬上限不一致，重启隧道后限速未再复现，早前慢里至少有一部分是中继侧状态问题，
  不能全算在首屏体积上；
- **动态 JSON 快压 + 预热重试（spec 0009 已归档，随 0.2.3 发布）**：`/api/session/list` 改 br q6
  且不写缓存，网关 TTFB 1.87 s → 0.56–0.90 s，经隧道 2.11 s → 约 1.3–1.6 s；
  首屏预热失败最多重试 3 轮。103 Early Hints 本地可用，但实测 DevBridge 中继不透传
  1xx、会把 HTML 导航吞成空 200，已默认关闭（`DSH_DEVBRIDGE_EARLY_HINTS=1` 才开）。
  81 用例 + 静态门禁全绿。Service Worker 离线首屏、HTML stale-while-revalidate 未动手；
- **会话列表与长会话首屏瘦身（spec 0012/0013 已归档，待发 0.3.1）**：网关整形 `/api/session/list`，
  默认最近 200 个根锚点 + 子代理/运行中/祖先链；线上 8027 行/915,938 B → 361 行/43,304 B（-95.3%），
  `?devbridge_sessions=all` 恢复全量。会话详情 `session/follow` 首屏由 500 收窄为 5 条/1 回合，
  `session/page` 为 20 条/5 条/1 回合；重会话首屏 2,604,717→169,826 B（-93.5%）、1364→33 事件；101 用例 + 全量门禁全绿，未提交/未发版。
- 0.2.0 的失败限流 10→100、重置失败计数（0004）与自启动持久化（0005）已发布待重启验收；
  0.1.x 的 0001 端口对账、0002 会话 Cookie 刷新、0003 DNS rebinding 修复均已归档实测；
- 包设置页 Trusted Publisher：`buger-gif` / 本仓库 / `publish.yml`，状态 **Valid**，
  权限 `npm publish` + `npm stage publish` + `npm dist-tag`；`NPM_TOKEN` 已删除，历史 token 已吊销；
- 插件市场：收录 PR
  [#12334](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/12334)
  于 **2026-11-07T17:06Z 合并**（merge commit `4f9a2d2`），目录页
  <https://awesome-dsh-plugin.com/p/buger-gif/dsh-remote-huaweicloud-devbridge--dsh-plugin/>；
  目录先给 GitHub 源安装命令，npm 映射等每日探测补齐。

## 还没做完（不阻塞首发，但要盯）

1. **应用层加密已否决（ADR 0001）**：密码学核心与单测已随决策移除，`lib/` 下不再有
   `e2ee.js`。对外一律按「中继可见明文」表述；这不是待办，翻案须新起 ADR。
2. **`0.0.0-stage` 残留版本**：仍在版本列表，但不指向 `latest`、
   不影响安装、不再出现在包页首屏。删除它需要 OTP，而 `npm unpublish` 被 npm 新策略
   拒绝（bypass-2FA 令牌不得执行该操作），网页亦不提供删除单版本入口。
   需要清掉时用支持 WebAuthn 的设备带 OTP 执行 `npm unpublish ...@0.0.0-stage`。
3. **版本硬编码三处**：`lib/index.js`（2 处）/ `lib/control.js`（1 处），当前与
   `package.json` 一致（`0.3.0`），
   长期改为从 `package.json` 读取；契约测试保证一致且不允许新增第四处。
4. **本地发版已不可用 bypass 令牌**：策略收紧后只能走 OIDC（打 tag）或带 OTP 的交互式发布。
   这是预期行为，不要为了「图方便」把策略调回去。
5. **端口对账假设隧道专用**：启动时会删除 `gatePort` 以外的端口；若未来允许把其他服务
   挂进同一条隧道，必须先重新设计清理边界并补 ADR。
6. **安全硬化项（不阻塞，但记着）**：`/__devbridge__/health` 对公网返回 upstream/stats
   （低敏信息）；限流已放宽到 100 次 / 10 分钟、面板可一键清零，但计数键在隧道后恒为
   `127.0.0.1`，一次刷新仍可能攒满次数把所有人锁住（可用性 DoS），按设备分桶尚未做；
   `POST /__devbridge__/login` 的错误令牌未计入失败限流；`dbr_session` 未加 `Secure`。
7. **spec 0004 / 0005 待重启验收**：重启后确认「重置失败计数」按钮可用；在面板保存
   `autoStart: true` 再重启，隧道应自动离开 `idle`（否则看 `/api/logs` 的 blocker）。
8. **spec 0006 待重启复验自愈链路**：0.2.1 已发布「清理父进程为 1 的残留 host →
   重试一次 → 仍占用则 `tunnel-busy`」；本机 12-03 14:42 手工结束孤儿后自愈拿到 URL，
   新代码需重启 DSH 后跑一次真实占用场景再归档。
9. **spec 0007 待重启验收**：控制面令牌已改为进程内稳定、面板区分 401；重启 DSH 后确认
   席位在线，再触发一次无关的 profile 热更新（插件重新 apply），不刷新页面确认席位仍在线。
10. **103 Early Hints 待中继支持**：DevBridge 中继不透传 1xx，代码已默认关闭；等中继
    修好后去掉 `DSH_DEVBRIDGE_EARLY_HINTS` 开关并复验首屏。
11. **0.3.0 发版验收**：本机已 23:31 重新 apply；发版时核对控制面 `version: 0.3.0`、
    `hasLaunchToken: true`、`launchTokenSource: event:webserver/entry-url` 与监听器不累积。
12. **spec 0011 待重启复验**：`engines.dsh` 已声明为 `^0.3.0-rc.1`；重启 DSH 后插件应仍为
    active，临时改成 `^0.4.0` 应被拒并报 `incompatible-version`，验完恢复再归档 spec。

## 发布流程（现状）

1. 改 `CHANGELOG.md`「未发布」小节 → 改成 `## X.Y.Z — YYYY-MM-DD`；
2. 同步 `dsh-plugin/package.json` 与 `lib/index.js`（2 处）、`lib/control.js`（1 处）的版本号；
3. `bash scripts/gate.sh` 全绿 → 提交 `chore(release): vX.Y.Z` → 打 tag 并推送；
4. `publish.yml` 用 OIDC 发布并附 provenance，自检查 packument `versions` + tarball 直连。
