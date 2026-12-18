# 0011 · 声明 DSH 版本要求（`engines.dsh`）

- 状态：实施中（清单与自动测试完成，待重启 DSH 复验激活门禁）
- 目标版本：0.3.1
- 日期：2026-12-14

## 背景

插件从不声明自己支持哪些 DSH 版本：`dsh-plugin/package.json` 只有 `engines.node`，`dsh` 侧
既没有 `engines.dsh`，也没有任何 `@deepseek-ai/dsh*` 的 `peerDependencies`。DSH 的判定规则是
「`engines.dsh` 存在时由它单独判定；否则每个 DSH peer 区间都必须匹配；两者都没有就放行任意
版本」——所以现在装到任何 DSH 上都算兼容。

代价在 0.3.0 已经付过一次：DSH 0.3.0-rc.1 改了启动令牌的交付方式（spec 0010），旧代码不会在
加载期报错，而是隧道起来、远端扫码后才以 `authentication required` 暴露；用户看不出是
「插件与 DSH 版本不匹配」。市场里其他插件（如 `dsh-mnemon`）已经用 `engines.dsh` 划了支持线，
继续不声明会让用户以为它能在任何 DSH 上跑。

## 方案

1. `dsh-plugin/package.json` 的 `engines` 增加 `"dsh": "^0.3.0-rc.1"`：
   - 下界取当前运行版本 `0.3.0-rc.1` 并保留预发布后缀——写成 `^0.3.0` 会拒绝
     `0.3.0-rc.1`，装不上正在用的这一版；
   - caret 在 `0.x` 上落在 `0.3.x`，`0.3.0` 正式版与后续 `0.3.z` 都能装，`0.4.0` 会要求重新声明。
   - **0.2.x 的回退代码保留但不在支持范围内**：spec 0010 的进程内服务 / `~/.dsh/web-token`
     路径仍留在 `lib/launch-token.js` 里（单测也还在跑），但没有 0.2.x 的回归环境，不对外承诺；
     要重新放开就先补 0.2.x 实测，再把区间改成 `>=0.2.0 <0.4.0-0`。
2. `dsh-plugin/tests/contracts.test.mjs` 的「包声明」用例补三项对账：`engines.dsh` 存在且非空、
   不含 `workspace:`（该形状会让所有版本都被拒）、两份 README 的前置说明里出现同一串区间
   （文档与清单不许各说各话）。
3. 文档同步：根 `README.md §装` 与 `dsh-plugin/README.md`（npm 包内唯一文档）写清 DSH 0.3.x
   与不匹配时的表现（`incompatible-version`，插件不会被加载）；`AGENTS.md §版本号管理`
   写明 `engines.dsh` 是兼容范围的唯一真源；`CHANGELOG.md` 未发布段与 `PROGRESS.md` 断点跟着改。

## 非目标

- 不写 `peerDependencies` 当第二重判定：`engines.dsh` 存在时 DSH 会忽略 DSH peer 区间，双写
  只会制造两套真源。
- 不改插件运行期的版本探测，也不往 `/api/status` 加版本字段：DSH 在激活前就拦下了，运行期
  再查一次没有信息增量，还会把「装不上」和「装上但没配好」两种问题混在一起。
- 不为 `0.2.x` 做兼容承诺（见方案第 1 条）。
- 不申请版本豁免（version exemption）：那是给已经装在用户机器上的旧插件留的逃生口，
  新写的区间应当自己写对。

## 验收

- [x] `node -e` 解析 `dsh-plugin/package.json`，`engines.dsh === "^0.3.0-rc.1"`。
- [x] `node --test dsh-plugin/tests/contracts.test.mjs` 全绿；删掉 `engines.dsh` 或改成
      `workspace:*` 时会红。
- [x] `engines.dsh` 只出现在 `package.json`、契约测试与文档，`lib/` 不新增第四处版本硬编码。
- [ ] 重启 DSH（或让 profile 重新 apply）后插件仍为 active、侧边栏席位正常；反证：把区间临时
      改成 `^0.4.0` 应被拒并报 `incompatible-version`，验完恢复。
- [x] `bash scripts/gate.sh --quick` 全绿。
- [x] 两份 README、`CHANGELOG.md` 未发布段与 `PROGRESS.md` 断点已同步。

## 契约影响

- [ ] `docs/specs/contracts/01-api.md`（路由）
- [ ] `docs/specs/contracts/02-config.md`（配置键 / 默认值）
- [ ] `docs/specs/contracts/03-state.md`（状态字段）
- [x] 都不涉及：`engines.dsh` 是包清单字段，不进 `/api/*`、`DEFAULTS` 或 `state.json`；
      对账落在 `tests/contracts.test.mjs` 的「包声明」用例里。
