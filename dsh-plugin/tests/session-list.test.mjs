import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { once } from "node:events";
import { Gate, signSession, COOKIE_NAME, stripGateCookie, sessionPreferenceCookie } from "../lib/gate.js";
import { Optimizer } from "../lib/optimize.js";
import { Log } from "../lib/log.js";
import {
  DEFAULT_RECENT_SESSIONS, SESSION_PREF_COOKIE, parseSessionWindow, sessionWindowFromCookie,
  preferenceCookieValue, shapeSessionList, shapeSessionListJson, isSessionListRequest,
} from "../lib/session-list.js";

const silent = new Log({ level: "silent", sink: null });

function row(sessionId, extra = {}) {
  return {
    sessionId, updatedAt: 1000, agentAvailable: false, formatStatus: "current", running: false,
    blank: false, origin: "main", cwd: "/work", projections: { values: { title: sessionId } }, ...extra,
  };
}
function sample() {
  return [
    row("recent-1", { updatedAt: 900 }),
    row("sub-recent", { updatedAt: 899, origin: "subagent", parentSessionId: "recent-1" }),
    row("blank-idle", { updatedAt: 898, blank: true, origin: "main" }),
    row("old-1", { updatedAt: 100 }),
    row("sub-old", { updatedAt: 99, origin: "subagent", parentSessionId: "old-1" }),
    row("live-blank", { updatedAt: 10, blank: true, running: true }),
    row("live-child", { updatedAt: 11, origin: "subagent", running: true, parentSessionId: "live-blank" }),
    row("recent-2", { updatedAt: 800 }),
  ];
}

test("窗口保留最近锚点、运行中会话及后代，省略旧根与空闲空白", () => {
  const items = sample();
  const snapshot = JSON.stringify(items);
  const parsed = { type: "server-response", rpcId: "r1", result: { ok: true, value: { items } } };
  const shaped = shapeSessionList(parsed, 2);
  const ids = shaped.parsed.result.value.items.map((x) => x.sessionId);
  assert.deepEqual(ids, ["recent-1", "sub-recent", "old-1", "sub-old", "live-blank", "live-child"]);
  assert.equal(shaped.stats.total, 8);
  assert.equal(shaped.stats.kept, 6);
  assert.equal(shaped.stats.omitted, 2);
  assert.equal(shaped.stats.limit, 2);
  assert.equal(JSON.stringify(items), snapshot, "输入不能被修改");
  assert.equal(shaped.parsed.result.value.items[0], items[0], "保留行原样返回");
  assert.equal(shaped.parsed.rpcId, "r1");
});

test("子代理锚点不算根锚点；超过窗口的旧运行中根仍保留", () => {
  const items = [
    row("a"), row("b"), row("c"),
    row("live-old", { updatedAt: 1, running: true }),
    row("live-old-sub", { updatedAt: 2, origin: "subagent", parentSessionId: "live-old" }),
    row("orphan-sub", { origin: "subagent", parentSessionId: "missing", running: true }),
  ];
  const out = shapeSessionList({ result: { ok: true, value: { items } } }, 1);
  assert.deepEqual(out.parsed.result.value.items.map((x) => x.sessionId), ["a", "live-old", "live-old-sub", "orphan-sub"]);
});

test("运行中子代理保留祖先链", () => {
  const items = [
    row("new", { updatedAt: 9 }),
    row("old-parent", { updatedAt: 1 }),
    row("old-sub", { updatedAt: 2, origin: "subagent", parentSessionId: "old-parent" }),
    row("old-sub-sub", { updatedAt: 3, origin: "subagent", parentSessionId: "old-sub", agentAvailable: true }),
  ];
  const out = shapeSessionList({ result: { ok: true, value: { items } } }, 1);
  assert.deepEqual(out.parsed.result.value.items.map((x) => x.sessionId), ["new", "old-parent", "old-sub", "old-sub-sub"]);
});

test("畸形响应返回 null，不抛异常", () => {
  for (const bad of [null, {}, { result: {} }, { result: { value: { items: "x" } } }]) {
    assert.equal(shapeSessionList(bad, 5), null);
  }
  assert.equal(shapeSessionListJson(Buffer.from("not json"), 5), null);
  assert.equal(shapeSessionListJson(Buffer.from(JSON.stringify({ result: { ok: false, error: { message: "x" } } })), 5), null);
  assert.match(shapeSessionListJson(Buffer.from(JSON.stringify({ result: { value: { items: sample() } } })), 1).buffer.toString(), /"sessionId":"recent-1"/);
  assert.equal(DEFAULT_RECENT_SESSIONS, 200);
});

test("窗口偏好解析、Cookie 与去除逻辑", () => {
  assert.deepEqual(parseSessionWindow("all"), { mode: "all" });
  assert.deepEqual(parseSessionWindow("300"), { mode: "recent", limit: 300 });
  assert.deepEqual(parseSessionWindow("999999"), { mode: "recent", limit: 10000 });
  assert.equal(parseSessionWindow("0"), null);
  assert.equal(parseSessionWindow("abc"), null);
  assert.equal(preferenceCookieValue("all"), "all");
  assert.equal(preferenceCookieValue("50"), "50");
  assert.equal(preferenceCookieValue("default"), "");
  assert.equal(preferenceCookieValue("0"), "");
  assert.deepEqual(sessionWindowFromCookie("a=1; dbr_sessions=all"), { mode: "all" });
  assert.deepEqual(sessionWindowFromCookie("dbr_sessions=42"), { mode: "recent", limit: 42 });
  assert.deepEqual(sessionWindowFromCookie(""), { mode: "recent", limit: 200 });
  assert.deepEqual(sessionWindowFromCookie("dbr_sessions=junk"), { mode: "recent", limit: 200 });
  assert.match(sessionPreferenceCookie("all"), /dbr_sessions=all; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Lax/);
  assert.match(sessionPreferenceCookie("default"), /dbr_sessions=; Path=\/; Max-Age=0/);
  assert.equal(stripGateCookie("dbr_session=x; dbr_sessions=all; other=1"), "other=1");
  assert.equal(isSessionListRequest({ method: "POST", url: "/api/session/list?x=1" }), true);
  assert.equal(isSessionListRequest({ method: "GET", url: "/api/session/list" }), false);
  assert.equal(isSessionListRequest({ method: "POST", url: "/api/session/other" }), false);
});

// ---- 网关集成：真实缓冲、解压、协商与 Cookie 隔离 ----

const TOKEN = "SessionListTestToken_0123456789";
let upstream; let gate; let base; let lastCookie = ""; let lastBody = "";
const wireRows = sample();
const wireDoc = { type: "server-response", rpcId: "rpc-1", result: { ok: true, value: { items: wireRows } } };

function auth() { return `${COOKIE_NAME}=${signSession(TOKEN, 60 * 60 * 1000)}`; }

function request(path, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test.before(async () => {
  upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    lastBody = Buffer.concat(chunks).toString("utf8");
    lastCookie = String(req.headers.cookie || "");
    if (req.url === "/api/session/list") {
      const wire = zlib.gzipSync(JSON.stringify(wireDoc));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-encoding": "gzip", "content-length": wire.length });
      return void res.end(wire);
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html>ok</html>");
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  gate = new Gate({
    config: { webHost: "127.0.0.1", gateHost: "127.0.0.1", gatePort: 0, failWindowMs: 60000, maxFails: 10, sessionTtlMinutes: 60 },
    accessToken: TOKEN, logger: silent, webPort: upstream.address().port, launchToken: () => "",
    optimizer: new Optimizer({ dir: "" }),
  });
  base = `http://127.0.0.1:${(await gate.start()).port}`;
});

test.after(async () => {
  await gate?.stop();
  await new Promise((r) => upstream?.close(r));
});

test("网关：br 客户端拿到裁剪后的 brotli JSON，上游仍被要求生成全量", async () => {
  const res = await request("/api/session/list", {
    method: "POST", body: "{}",
    headers: { "content-type": "application/json", "accept-encoding": "gzip, br", cookie: `${auth()}; dbr_sessions=2; other=1` },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], "br");
  assert.equal(res.headers["x-devbridge-sessions"], "6/8");
  assert.match(res.headers.vary, /Cookie/i);
  assert.match(res.headers.vary, /accept-encoding/i);
  const doc = JSON.parse(zlib.brotliDecompressSync(res.body).toString("utf8"));
  assert.deepEqual(doc.result.value.items.map((x) => x.sessionId), ["recent-1", "sub-recent", "old-1", "sub-old", "live-blank", "live-child"]);
  assert.equal(lastBody, "{}");
  assert.ok(!lastCookie.includes("dbr_sessions="), "偏好 Cookie 不能转发给 DSH");
  assert.ok(lastCookie.includes("other=1"));
});

test("网关：不支持 br 的客户端也拿到裁剪后的明文 JSON", async () => {
  const res = await request("/api/session/list", {
    method: "POST", body: "{}",
    headers: { "content-type": "application/json", cookie: `${auth()}; dbr_sessions=1` },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], undefined);
  assert.equal(res.headers["x-devbridge-sessions"], "4/8");
  const doc = JSON.parse(res.body.toString("utf8"));
  assert.deepEqual(doc.result.value.items.map((x) => x.sessionId), ["recent-1", "sub-recent", "live-blank", "live-child"]);
});

test("网关：偏好 all 返回全量且默认窗口生效", async () => {
  const all = await request("/api/session/list", {
    method: "POST", body: "{}",
    headers: { "content-type": "application/json", "accept-encoding": "br", cookie: `${auth()}; dbr_sessions=all` },
  });
  assert.equal(all.headers["x-devbridge-sessions"], undefined);
  const allDoc = JSON.parse(zlib.brotliDecompressSync(all.body).toString("utf8"));
  assert.equal(allDoc.result.value.items.length, 8);
  const def = await request("/api/session/list", {
    method: "POST", body: "{}",
    headers: { "content-type": "application/json", "accept-encoding": "br", cookie: auth() },
  });
  assert.equal(def.headers["x-devbridge-sessions"], "7/8");
});

test("网关：首页查询参数写偏好 Cookie；带 t 的入口同时签发会话与偏好", async () => {
  const res = await request("/?devbridge_sessions=all", { headers: { cookie: auth() } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, "/");
  const cookies = res.headers["set-cookie"] || [];
  assert.ok(cookies.some((c) => c.startsWith("dbr_sessions=all;") && /HttpOnly/.test(c) && /SameSite=Lax/.test(c)));
  const tokenEntry = await request(`/?t=${TOKEN}&devbridge_sessions=50`);
  assert.equal(tokenEntry.status, 302);
  assert.equal(tokenEntry.headers.location, "/");
  const tc = tokenEntry.headers["set-cookie"] || [];
  assert.ok(tc.some((c) => c.startsWith("dbr_session=")));
  assert.ok(tc.some((c) => c.startsWith("dbr_sessions=50;")));
  const denied = await request("/?devbridge_sessions=all");
  assert.equal(denied.status, 401);
});
