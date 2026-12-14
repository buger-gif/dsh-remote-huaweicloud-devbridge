import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 用 mock Cordis ctx 直接跑宿主插件，验证真实装配路径（无需启动 DSH 进程）。
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dbr-integration-"));
process.env.DSH_HOME = tmpHome;
const { apply, name } = await import("../lib/index.js");

const PREFIX = "/plugins/devbridge-remote";

function requestWithHost(url, headers = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method: "GET",
      headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("宿主装配：注册同源路由、注入客户端变量、独立控制页与 API 均可用", async () => {
  assert.equal(name, "dsh-remote-huaweicloud-devbridge");

  // 模拟 DSH Web 上游
  const upstream = http.createServer((req, res) => {
    if (req.url.startsWith("/?token=")) {
      res.setHeader("set-cookie", ["dsh_session=ok; Path=/"]);
      res.writeHead(302, { location: "/" });
      return void res.end();
    }
    res.end("DSH-OK");
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const routes = [];
  const globals = [];
  const effects = [];
  const gatePort = 39000 + Math.floor(Math.random() * 2000);

  const webServer = {
    port: upPort,
    register(route) { routes.push(route); return () => {}; },
  };
  const webCtx = {
    webServer,
    on(event, cb) {
      if (event === "webserver/index-inject") {
        const table = [];
        cb(table);
        globals.push(...table);
      }
    },
    effect(fn) { const d = fn(); effects.push(d); return d; },
  };
  const ctx = {
    config: {},
    inject(deps, cb) { assert.deepEqual(deps, ["webServer"]); cb(webCtx); },
    effect(fn) { const d = fn(); effects.push(d); return d; },
  };

  apply(ctx, { enabled: true, autoStart: false, gatePort, logLevel: "silent", reconnect: false });

  assert.equal(routes.length, 1, "应注册一条前缀路由");
  assert.equal(routes[0].kind, "prefix");
  assert.equal(routes[0].path, PREFIX);
  const apiVar = globals.find((g) => g.name === "DEVBRIDGE_REMOTE_API");
  const tokenVar = globals.find((g) => g.name === "DEVBRIDGE_REMOTE_TOKEN");
  assert.equal(apiVar?.value, PREFIX);
  assert.ok(tokenVar?.value, "应注入同源 API token");

  // 把宿主 handler 挂到真实 HTTP server 上，按浏览器方式访问
  const front = http.createServer((req, res) => routes[0].handler(req, res));
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${front.address().port}`;

  // 等 boot 里的异步 gate.start() 落地，避免测试结束时留下监听句柄。
  const net = await import("node:net");
  for (let i = 0; i < 100; i += 1) {
    const open = await new Promise((resolve) => {
      const s = net.connect(gatePort, "127.0.0.1");
      s.setTimeout(200);
      s.on("connect", () => { s.destroy(); resolve(true); });
      s.on("error", () => resolve(false));
      s.on("timeout", () => { s.destroy(); resolve(false); });
    });
    if (open) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  try {
    const page = await fetch(`${base}${PREFIX}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /DevBridge/);
    assert.match(html, /DevBridgePanel\.mount/);
    assert.match(html, /DEVBRIDGE_REMOTE_API/);

    for (const host of ["127.0.0.1.evil.com", "127.0.0.1.nip.io", "localhost.evil.com"]) {
      const rebound = await requestWithHost(`${base}${PREFIX}/`, { host: `${host}:${front.address().port}` });
      assert.equal(rebound.status, 403, `${host} 必须被 Host 校验拒绝`);
    }
    const reboundApi = await requestWithHost(`${base}${PREFIX}/api/status`, {
      host: `127.0.0.1.evil.com:${front.address().port}`,
      origin: `http://127.0.0.1.evil.com:${front.address().port}`,
      "x-devbridge-api": tokenVar.value,
    });
    assert.equal(reboundApi.status, 403, "正确 API token 也不能绕过 DNS rebinding Host 校验");

    const denied = await fetch(`${base}${PREFIX}/api/status`);
    assert.equal(denied.status, 401, "缺 token 的控制面请求必须拒绝");

    const ok = await fetch(`${base}${PREFIX}/api/status`, {
      headers: { "x-devbridge-api": tokenVar.value },
    });
    assert.equal(ok.status, 200);
    const status = await ok.json();
    assert.equal(status.ok, true);
    assert.ok(status.accessToken, "应生成访问令牌");
    assert.equal(status.gate.port, gatePort);
    assert.equal(status.tunnel.phase, "idle", "默认不自动联网");
    assert.deepEqual(status.gate.fails, { count: 0, limit: 100 }, "状态应带出失败计数与阈值");

    // 只读接口：绝不在这里调 /api/start —— 那会真的去华为云创建隧道。
    // 隧道启动链由 tunnel.test.mjs 用注入的 CLI mock 覆盖。
    const conf = await fetch(`${base}${PREFIX}/api/config`, {
      headers: { "x-devbridge-api": tokenVar.value },
    });
    assert.equal(conf.status, 200);
    const confBody = await conf.json();
    assert.equal(confBody.ok, true);
    assert.ok(confBody.editable.includes("autoStart"));
    assert.equal(confBody.config.autoStart, false, "状态回显应带 autoStart，默认 false");

    // 保存自启动：既要落盘，也要在本进程立即回显，面板才不会每 5 秒被旧值刷回去。
    const saveConf = await fetch(`${base}${PREFIX}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-devbridge-api": tokenVar.value },
      body: JSON.stringify({ autoStart: true }),
    });
    assert.equal(saveConf.status, 200);
    const saved = await saveConf.json();
    assert.equal(saved.ok, true);
    assert.equal(saved.patch.autoStart, true);
    assert.deepEqual(saved.applied, ["autoStart"]);

    const statusAfterSave = await fetch(`${base}${PREFIX}/api/status`, {
      headers: { "x-devbridge-api": tokenVar.value },
    });
    const after = await statusAfterSave.json();
    assert.equal(after.autoStart, true, "保存后进程内 autoStart 应立即回显");
    assert.equal(after.config.autoStart, true, "config 视图也应带新的 autoStart");
    assert.equal(after.tunnel.phase, "idle", "保存自启动不应在本次进程里直接开隧道");

    const confFile = path.join(tmpHome, "devbridge-remote", "config.json");
    assert.equal(fs.existsSync(confFile), true, "面板保存应写入 config.json");
    assert.equal(JSON.parse(fs.readFileSync(confFile, "utf8")).autoStart, true);
    assert.equal(fs.statSync(confFile).mode & 0o777, 0o600);

    const logs = await fetch(`${base}${PREFIX}/api/logs`, {
      headers: { "x-devbridge-api": tokenVar.value },
    });
    assert.equal(logs.status, 200);
    assert.equal((await logs.json()).ok, true);

    const reset = await fetch(`${base}${PREFIX}/api/gate/fails/reset`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-devbridge-api": tokenVar.value },
      body: "{}",
    });
    assert.equal(reset.status, 200);
    const resetBody = await reset.json();
    assert.equal(resetBody.ok, true);
    assert.equal(resetBody.cleared, 0);
    assert.deepEqual(resetBody.fails, { count: 0, limit: 100 });

    const resetDenied = await fetch(`${base}${PREFIX}/api/gate/fails/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(resetDenied.status, 401, "缺控制面 token 不能重置计数");

    // 状态文件权限
    const stateFile = path.join(tmpHome, "devbridge-remote", "state.json");
    assert.equal(fs.existsSync(stateFile), true);
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  } finally {
    for (const d of effects) if (typeof d === "function") { try { await d(); } catch { /* noop */ } }
    await new Promise((r) => front.close(r));
    upstream.closeAllConnections?.();
    await new Promise((r) => upstream.close(r));
  }
});

test("宿主装配：热重载后主动向 webserver/entry-url 要 launch token", async () => {
  const routes = [];
  const globals = [];
  const effects = [];
  const listeners = [];
  const emitted = [];
  const gatePort = 41000 + Math.floor(Math.random() * 2000);
  const token = "t".repeat(32);

  const webServer = {
    port: 1,
    getOrigin: () => "http://127.0.0.1:59219",
    register(route) { routes.push(route); return () => {}; },
  };
  const webCtx = {
    webServer,
    on(event, cb) {
      if (event === "webserver/index-inject") {
        const table = [];
        cb(table);
        globals.push(...table);
        return;
      }
      if (event === "webserver/entry-url") {
        listeners.push(cb);
        return () => {
          const i = listeners.indexOf(cb);
          if (i >= 0) listeners.splice(i, 1);
        };
      }
      return undefined;
    },
    emit(target, event, base, entries) {
      emitted.push({ target, event, base });
      if (event !== "webserver/entry-url") return;
      entries.push({ label: "dsh web", url: `${base}/?token=${token}`, open: true });
      for (const cb of listeners) cb(base, entries);
    },
    effect(fn) { const d = fn(); effects.push(d); return d; },
  };
  const ctx = {
    config: {},
    inject(deps, cb) { assert.deepEqual(deps, ["webServer"]); cb(webCtx); },
    effect(fn) { const d = fn(); effects.push(d); return d; },
  };

  apply(ctx, { enabled: true, autoStart: false, gatePort, logLevel: "silent", reconnect: false });
  assert.equal(routes.length, 1);

  const front = http.createServer((req, res) => routes[0].handler(req, res));
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${front.address().port}`;

  try {
    const apiToken = globals.find((g) => g.name === "DEVBRIDGE_REMOTE_TOKEN")?.value;
    assert.ok(apiToken, "应能取到控制面 token");

    const res = await fetch(`${base}${PREFIX}/api/status`, {
      headers: { "x-devbridge-api": apiToken },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.hasLaunchToken, true, "主动请求入口事件后应拿到 launch token");
    assert.equal(body.launchTokenSource, "event:webserver/entry-url");
    assert.ok(emitted.some((e) => e.event === "webserver/entry-url"), "应主动 emit 入口事件");

    // 插件卸载（profile 热重载）后不得继续占用长生命周期上下文的监听器与定时器。
    for (const d of effects.splice(0)) if (typeof d === "function") await d();
    assert.equal(listeners.length, 0, "卸载后应移除 webserver/entry-url 监听器");
  } finally {
    for (const d of effects) if (typeof d === "function") { try { await d(); } catch { /* noop */ } }
    await new Promise((r) => front.close(r));
  }
});
