# 0006 · 清理残留 host，隧道被占时给出可执行原因

- 状态：实施中（仅剩重启复验）
- 目标版本：0.2.1
- 日期：2026-12-03

## 背景

2026-12-03 14:40 本机点「开启远控」后，鉴权网关 `127.0.0.1:3081` 已监听，
`state.json` 的 `tunnelUrl` 却一直为空，面板停在重连，远控起不来。

三个事实叠加：

1. `devbridge host` 子进程是 `detached` 的独立进程组，DSH 被强制退出或崩溃时
   来不及跑 dispose，子进程被 reparent 到 PID 1，继续持有隧道监听（实测 12-02
   11:44 启动的 `devbridge host c5ih2ok5` 存活到 12-03，`ESTABLISHED` 到中继）。
2. 新 host 一启动就被服务端拒绝，stderr 只有一行
   `level=ERROR msg="duplicate host, tunnel already has a listener"`，
   然后**以退出码 0 退出**。插件只看「有没有拿到 Tunnel URL」，把它当成超时，
   30s 后无限重连。
3. 面板只显示通用的「没给出可用入口」，用户看不到真正的占用原因，
   也没有可执行的处置指引（违反 `AGENTS.md §设计铁律 8`）。

同一条隧道可能被另一个 DSH 实例或手动启动的 host 正常使用，因此**不能见一个杀一个**：
误杀会打断别人的远控，也可能被当成提权面。

## 方案

1. **只认孤儿残留。** 新增纯函数 `findStaleHosts(tunnelId, psText)`：从
   `ps -axo pid=,ppid=,command=` 里只挑 `ppid === 1`（原责任人已退出）且命令行末段
   恰好是 `devbridge host <本隧道 ID>` 的进程；隧道 ID 必须整段相等，
   `c5ih2ok5x` 这类子串不算。父进程仍在的 host 一律不碰。
2. **失败自愈一次。** `startHost()` 捕获 host 输出里的 duplicate 特征后：结束这次
   无用的子进程 → 清理孤儿（SIGTERM，3s 不退再 SIGKILL）→ 重跑一次 `startHost()`。
   最多自愈 1 次，避免和服务端注册残留互相拉扯。
3. **清不掉就明确阻塞。** 没有孤儿、或自愈后仍 duplicate：置 `blocker: "tunnel-busy"`，
   `lastError` 写清隧道 ID 与「另一个 devbridge host / DSH 实例占用」，
   面板 `blockerHelp` 给出 `ps ax | grep "devbridge host"` 排查与「重启远控」重试。
   进入 `blocked` 后**不再自动重连**；手动点「重启远控」走 `reset()` → `start()` 重试。
4. **不误报。** 只有 `phase === "blocked"` 时跳过通用文案；正常拿 URL 的路径不变。
5. 跨平台：orphan 扫描只在 darwin / linux 执行，win32 直接按「已占用」阻塞并提示。

改动文件：

- `dsh-plugin/lib/tunnel.js`：`DUPLICATE_HOST_RE`、`findStaleHosts`、`#killHostChild`、
  `#reclaimStaleHost`、`startHost()` 的 duplicate 分支与退出处理。
- `dsh-plugin/lib/control.js`：`BLOCKER_HELP["tunnel-busy"]`。
- `dsh-plugin/tests/tunnel.test.mjs`：纯函数与两条链路测试。
- `dsh-plugin/README.md`：连不上怎么办表补一行。

## 非目标

- 不清理别的用户、别的机器上的 host，不改隧道归属，不动服务端注册记录。
- 不在 `state.json` 增加字段，不新增配置键，不新增 `/api/*` 路由。
- 不对父进程仍在的 host 做任何自动处置（宁可报错，也不打断别的实例）。

## 验收

- [x] `findStaleHosts` 单测：孤儿命中；父进程仍在、隧道 ID 子串、别的隧道 ID 都不命中。
- [x] 链路测试：host 先报 duplicate 后退出，ps 里有孤儿 → 清理并重启，最终拿到 URL，
      `blocker` 为空，`phase === "hosting"`（`tests/tunnel.test.mjs`）。
- [x] 链路测试：duplicate 且 ps 里没有孤儿 → `phase === "blocked"`、
      `blocker === "tunnel-busy"`，且不无限重连（spawn 次数受限）。
- [x] 真实 CLI 实测（2026-12-03 14:46）：隧道被本 DSH 的正常 host 占用时判为
      `tunnel-busy`，且**没有**动那个父进程仍在的 host；真实 `ps` 采样只命中 ppid=1 的桩进程。
- [x] `bash scripts/gate.sh` 全绿（6/6）。
- [ ] 重启 DSH 加载新代码后复验自愈链路（当前进程仍跑旧代码，见 PROGRESS）。
- [x] 相关文档与 `CHANGELOG.md` 未发布段已同步。

## 契约影响

- [ ] `docs/specs/contracts/01-api.md`（路由）
- [ ] `docs/specs/contracts/02-config.md`（配置键 / 默认值）
- [ ] `docs/specs/contracts/03-state.md`（状态字段）
- [x] 都不涉及：`tunnel.blocker` 是既有字符串字段，新增取值 `tunnel-busy` 不改变形状；
      路由、配置键、`state.json` 字段均未改动。