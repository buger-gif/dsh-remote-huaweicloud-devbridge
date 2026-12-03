# 当前断点与发布前待办

> 新会话第一读取点。本文是**唯一允许写时效指针**的地方：就地改写，不做沿革。
> 开源标准与红线在 `AGENTS.md`，文档规矩在 `docs/README.md`。

## 现在到哪了（2026-11-27 16:20 核对）

**已公开发布 0.2.0，发布通道仍是 OIDC。** GitHub 公开仓库
<https://github.com/buger-gif/dsh-remote-huaweicloud-devbridge>（topics `dsh` / `dsh-plugin`）；
npm 包最新版 `dsh-remote-huaweicloud-devbridge@0.2.0`，由 `v0.2.0` tag 经
Trusted Publishing 发布，仓库与账号里都不存在长期发布令牌。

已核对的读数：

- `bash scripts/gate.sh`：**6/6 全绿**（js-check / docs / contracts / secrets / tests / redlines）；
  `v0.2.0` 的 GitHub Actions `test`
  （[45964112030](https://github.com/buger-gif/dsh-remote-huaweicloud-devbridge/actions/runs/45964112030)）与
  `publish`（[45964112044](https://github.com/buger-gif/dsh-remote-huaweicloud-devbridge/actions/runs/45964112044)）均 success；
- npm 侧：`dist-tags.latest = 0.2.0`，tarball 直连 **HTTP 200 / 63,330 字节**，
  `shasum 0cdd3a24...`，22 个文件；`0.2.0` 带 SLSA provenance（`dist.attestations`）；
- 包页 <https://www.npmjs.com/package/dsh-remote-huaweicloud-devbridge> 正常渲染 `0.2.0` 与中文 README；
- 0.1.2 的端口自动对账已在临时隧道实测；spec 0001 已归档；
- 0.1.3 修复 DSH 重启后的旧会话 Cookie：网关内存缓存 launch token 兑换结果，并在每个
  已鉴权 HTTP / WebSocket 请求转发前注入上游。已重启实测根路径 200；spec 0002 已归档；
- 0.1.4 修复控制面 DNS rebinding：`hostIsLocal` 只接受精确 `127.0.0.1` / `localhost` /
  `::1`，伪造 Host 即使带正确 API token 也 403；spec 0003 已归档（本机 0.1.4 实测 403）；
- 本机 desktop profile 是 `link:` 到工作区，运行进程仍是旧 `0.1.4`（Web `64637`、网关 `3081`）；
  重启 DSH 后加载 `0.2.0`；伪造 Host 实测 403（`127.0.0.1.evil.com` / `127.0.0.1.nip.io` /
  `localhost.evil.com`）；
- 0.2.0 已发布：失败限流 `10 → 100`、面板「重置失败计数」与
  `POST /api/gate/fails/reset`（spec 0004）；自启动开关持久化（spec 0005）——
  bundle patch 不再写死 `autoStart`，状态回显与保存后即时生效已补；
- 本机 `~/.dsh/devbridge-remote/config.json` 已写入 `autoStart: true`（`600`），
  重启 DSH 后应由 `0.2.0` 自动起隧道；spec 0004 / 0005 实测通过后再归档。
- 包设置页 Trusted Publisher：`buger-gif` / 本仓库 / `publish.yml`，状态 **Valid**，
  权限 `npm publish` + `npm stage publish` + `npm dist-tag`；
- 发布访问策略已收紧为 **disallow bypass 2fa tokens**（npm 推荐项）；
- `NPM_TOKEN` secret 已删除；历史 granular token 已全部吊销；
- 仓库描述已按实际改为「中继只是数据管道、可见明文；保护来自令牌网关而非加密」；
- 插件市场：收录 PR
  [#12334](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/12334)
  已于 **2026-11-07T17:06Z 合并**（merge commit `4f9a2d2`），条目进入
  `data/plugins/buger-gif__dsh-remote-huaweicloud-devbridge--dsh-plugin.yml`；
  市场目录已收录：<https://awesome-dsh-plugin.com/p/buger-gif/dsh-remote-huaweicloud-devbridge--dsh-plugin/>。
  目录当前先给 GitHub 源安装命令，npm 映射要等每日 02:23Z 的 build-site 探测补齐。

## 还没做完（不阻塞首发，但要盯）

1. **应用层加密已否决（ADR 0001）**：密码学核心与单测已随决策移除，`lib/` 下不再有
   `e2ee.js`。对外一律按「中继可见明文」表述；这不是待办，翻案须新起 ADR。
2. **`0.0.0-stage` 残留版本**：仍在版本列表（`7 Versions`），但不指向 `latest`、
   不影响安装、不再出现在包页首屏。删除它需要 OTP，而 `npm unpublish` 被 npm 新策略
   拒绝（bypass-2FA 令牌不得执行该操作），网页亦不提供删除单版本入口。
   需要清掉时用支持 WebAuthn 的设备带 OTP 执行 `npm unpublish ...@0.0.0-stage`。
3. **版本硬编码三处**：`lib/index.js`（2 处）/ `lib/control.js`（1 处），当前 `0.2.0`，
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
8. **残留 host 抢占隧道（spec 0006，待随重启验收）**：DSH 强制退出会留下
   `devbridge host` 孤儿继续持有隧道，新启动只会无限重连。已实现「只清理父进程为 1
   的同隧道残留 → 重试一次 → 仍占用则 `tunnel-busy` 阻塞」；12-03 14:42 本机手工
   结束孤儿后自愈拿到 URL，新逻辑需重启 DSH 后复验一次。

## 发布流程（现状）

1. 改 `CHANGELOG.md`「未发布」小节 → 改成 `## X.Y.Z — YYYY-MM-DD`；
2. 同步 `dsh-plugin/package.json` 与 `lib/index.js`（2 处）、`lib/control.js`（1 处）的版本号；
3. `bash scripts/gate.sh` 全绿 → 提交 `chore(release): vX.Y.Z` → 打 tag 并推送；
4. `publish.yml` 用 OIDC 发布并附 provenance，自检查 packument `versions` + tarball 直连。
