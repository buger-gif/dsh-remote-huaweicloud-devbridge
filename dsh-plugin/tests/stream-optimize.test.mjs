import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import vm from "node:vm";
import zlib from "node:zlib";
import { Gate, signSession, COOKIE_NAME } from "../lib/gate.js";
import { Optimizer } from "../lib/optimize.js";
import { Log } from "../lib/log.js";
import {
  FOLLOW_LIMITS, PAGE_LIMITS, STREAM_MARKER, shrinkHistoryRequest,
  transformFollowFrame, transformPageBody, injectStreamOptimizer,
} from "../lib/stream-optimize.js";

const silent = new Log({ level: "silent", sink: null });

test("窗口收窄只调小 maxMessages 与 turnWindow，且不修改原对象", () => {
  const original = {
    address: { kind: "session", sessionId: "s1" },
    throughSeq: 42,
    maxMessages: 500,
    turnWindow: { minMessages: 50, minTurns: 2 },
  };
  const snapshot = JSON.stringify(original);
  const next = shrinkHistoryRequest(original, FOLLOW_LIMITS);
  assert.deepEqual(next, {
    address: { kind: "session", sessionId: "s1" },
    throughSeq: 42,
    maxMessages: 5,
    turnWindow: { minMessages: 1, minTurns: 1 },
  });
  assert.equal(JSON.stringify(original), snapshot, "输入不能被修改");
  assert.equal(Object.keys(next).sort().join(","), "address,maxMessages,throughSeq,turnWindow");
  assert.equal(Object.keys(next.turnWindow).sort().join(","), "minMessages,minTurns");

  const alreadySmall = { maxMessages: 5, turnWindow: { minMessages: 1, minTurns: 1 } };
  assert.equal(shrinkHistoryRequest(alreadySmall, FOLLOW_LIMITS), alreadySmall);
  assert.equal(shrinkHistoryRequest({ address: {}, maxMessages: 5 }, PAGE_LIMITS).turnWindow.minMessages, 5);
  assert.equal(shrinkHistoryRequest({ address: {} }, PAGE_LIMITS).maxMessages, 20);
  assert.equal(shrinkHistoryRequest({ address: {}, maxMessages: 500 }, PAGE_LIMITS).maxMessages, 20);
});

test("WebSocket 帧只改 session/follow 的 open，其他帧原样返回", () => {
  const frame = {
    type: "open",
    streamId: "st-1",
    endpoint: "session/follow",
    payload: { args: { request: { address: { kind: "session", sessionId: "s1" }, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 }, assistantStream: true } } },
  };
  const raw = JSON.stringify(frame);
  const out = JSON.parse(transformFollowFrame(raw, FOLLOW_LIMITS));
  assert.equal(out.payload.args.request.maxMessages, 5);
  assert.deepEqual(out.payload.args.request.turnWindow, { minMessages: 1, minTurns: 1 });
  assert.equal(out.payload.args.request.assistantStream, true);
  assert.equal(out.payload.args.request.address.sessionId, "s1");
  assert.equal(frame.payload.args.request.maxMessages, 500, "输入帧不能被修改");

  const other = JSON.stringify({ type: "open", endpoint: "session/list", payload: { args: { request: { maxMessages: 500 } } } });
  assert.equal(transformFollowFrame(other, FOLLOW_LIMITS), other);
  const notOpen = JSON.stringify({ type: "item", endpoint: "session/follow", payload: { args: { request: { maxMessages: 500 } } } });
  assert.equal(transformFollowFrame(notOpen, FOLLOW_LIMITS), notOpen);
  assert.equal(transformFollowFrame("not json", FOLLOW_LIMITS), "not json");
  assert.equal(transformFollowFrame("", FOLLOW_LIMITS), "");
});

test("HTTP session/page 请求体只改窗口，其他 RPC 与方法不动", () => {
  const body = {
    type: "client-request",
    rpcId: "r1",
    method: "session/page",
    payload: { args: { request: { address: { kind: "session", sessionId: "s1" }, beforeSeq: 99, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } } } },
  };
  const raw = JSON.stringify(body);
  const out = JSON.parse(transformPageBody(raw, PAGE_LIMITS));
  assert.equal(out.method, "session/page");
  assert.equal(out.payload.args.request.beforeSeq, 99);
  assert.equal(out.payload.args.request.maxMessages, 20);
  assert.deepEqual(out.payload.args.request.turnWindow, { minMessages: 5, minTurns: 1 });
  assert.equal(body.payload.args.request.maxMessages, 500);

  const otherMethod = JSON.stringify({ ...body, method: "session/list" });
  assert.equal(transformPageBody(otherMethod, PAGE_LIMITS), otherMethod);
  assert.equal(transformPageBody("{bad", PAGE_LIMITS), "{bad");
  assert.equal(transformPageBody(JSON.stringify({ type: "other", method: "session/page", payload: { args: { request: { maxMessages: 500 } } } }), PAGE_LIMITS).includes("500"), true);
});

test("首页注入幂等且没有 head 时不动 HTML", () => {
  const html = "<!doctype html><html><head><title>x</title></head><body>ok</body></html>";
  const out = injectStreamOptimizer(html);
  assert.ok(out.includes(`<head><script id="${STREAM_MARKER}">`));
  assert.equal(injectStreamOptimizer(out), out);
  assert.equal(injectStreamOptimizer("<html><body>no head</body></html>"), "<html><body>no head</body></html>");
  assert.equal(injectStreamOptimizer(""), "");
});

test("注入脚本在浏览器里把 session/follow 的 send 帧夹到 5/1/1", () => {
  const html = injectStreamOptimizer("<head></head>");
  const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(script);
  const sent = [];
  function FakeWS() {}
  FakeWS.prototype.send = function send(data) { sent.push(data); };
  const context = { window: { WebSocket: FakeWS }, JSON, Object, Math, isFinite };
  vm.runInNewContext(script, context);
  assert.equal(FakeWS.prototype.send.__devbridgeStreamWindow, true);
  const frame = {
    type: "open", streamId: "st-1", endpoint: "session/follow",
    payload: { args: { request: { address: { kind: "session", sessionId: "s1" }, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } } } },
  };
  new FakeWS().send(JSON.stringify(frame));
  const rewritten = JSON.parse(sent[0]);
  assert.equal(rewritten.payload.args.request.maxMessages, 5);
  assert.deepEqual(rewritten.payload.args.request.turnWindow, { minMessages: 1, minTurns: 1 });
  const other = JSON.stringify({ type: "open", endpoint: "other", payload: {} });
  new FakeWS().send(other);
  assert.equal(sent[1], other);
});

// ---- 网关集成：首页注入与 session/page 请求体改写 ----

const TOKEN = "StreamWindowTestToken_0123456789";
let upstream; let gate; let base;
let lastPageBody = "";
let lastOtherBody = "";
let htmlHits = 0;

function auth() { return `${COOKIE_NAME}=${signSession(TOKEN, 60 * 60 * 1000)}`; }

function request(path, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

test.before(async () => {
  upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (req.url === "/") {
      htmlHits += 1;
      const wire = zlib.gzipSync("<!doctype html><html><head><title>DSH</title></head><body>app</body></html>");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8", "content-encoding": "gzip",
        "content-length": wire.length, "cache-control": "no-cache",
      });
      return void res.end(wire);
    }
    if (req.url === "/api/session/page") {
      lastPageBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      return void res.end(JSON.stringify({ ok: true }));
    }
    if (req.url === "/api/session/other") {
      lastOtherBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      return void res.end("{}");
    }
    res.writeHead(404).end("nope");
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

test("网关：br 客户端拿到注入脚本并重新 brotli 压缩的首页", async () => {
  const res = await request("/", { headers: { cookie: auth(), "accept-encoding": "gzip, br" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], "br");
  assert.equal(Number(res.headers["content-length"]), res.body.length);
  const html = zlib.brotliDecompressSync(res.body).toString("utf8");
  assert.ok(html.includes(`<script id="${STREAM_MARKER}">`));
  assert.ok(html.includes("<title>DSH</title>"));
  const again = await request("/", { headers: { cookie: auth(), "accept-encoding": "gzip, br" } });
  assert.equal(again.headers["x-devbridge-cache"], "hit");
  assert.equal(htmlHits, 2, "缓存命中仍回源取 gzip，省的是重压 CPU");
});

test("网关：不支持 br 的客户端拿到注入后的明文首页且头一致", async () => {
  const res = await request("/", { headers: { cookie: auth(), "accept-encoding": "gzip" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], undefined);
  assert.equal(Number(res.headers["content-length"]), res.body.length);
  assert.ok(res.body.toString("utf8").includes(`id="${STREAM_MARKER}"`));
});

test("网关：session/page 请求体在转发前被收窄，响应正常透传", async () => {
  const body = JSON.stringify({
    type: "client-request", rpcId: "r1", method: "session/page",
    payload: { args: { request: { address: { kind: "session", sessionId: "s1" }, beforeSeq: 10, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } } } },
  });
  const res = await request("/api/session/page", {
    method: "POST", body,
    headers: { cookie: auth(), "content-type": "application/json", "accept-encoding": "br" },
  });
  assert.equal(res.status, 200);
  const seen = JSON.parse(lastPageBody);
  assert.equal(seen.payload.args.request.maxMessages, 20);
  assert.deepEqual(seen.payload.args.request.turnWindow, { minMessages: 5, minTurns: 1 });
  assert.equal(seen.payload.args.request.beforeSeq, 10);
  assert.equal(seen.payload.args.request.address.sessionId, "s1");
});

test("网关：其他 POST 请求体不被缓冲改写", async () => {
  const body = JSON.stringify({ type: "client-request", rpcId: "r2", method: "session/other", payload: { args: { request: { maxMessages: 500 } } } });
  const res = await request("/api/session/other", {
    method: "POST", body,
    headers: { cookie: auth(), "content-type": "application/json", "accept-encoding": "br" },
  });
  assert.equal(res.status, 200);
  assert.equal(lastOtherBody, body);
});
