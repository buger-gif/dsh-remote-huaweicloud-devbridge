import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { once } from "node:events";
import { Gate, signSession, COOKIE_NAME } from "../lib/gate.js";
import { Optimizer } from "../lib/optimize.js";
import { Log } from "../lib/log.js";

const TOKEN = "CompressionTestToken_0123456789";
const silent = new Log({ level: "silent", sink: null });
const PLAIN = Buffer.from(`(() => { const s = "首屏测试"; console.log(s.repeat(400)); })();\n`);

let upstream;
let gate;
let base;
let hits = 0;

test.before(async () => {
  upstream = http.createServer((req, res) => {
    if (req.url === "/assets/app-abcdef12.js") {
      hits += 1;
      const wire = zlib.gzipSync(PLAIN);
      res.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
        "content-encoding": "gzip",
        "content-length": wire.length,
        etag: "\"v1\"",
        "cache-control": "no-cache",
      });
      return void res.end(wire);
    }
    if (req.url.startsWith("/?token=")) {
      res.setHeader("set-cookie", ["dsh_auth_unit=fresh; Path=/; HttpOnly"]);
      res.writeHead(302, { location: "/" });
      return void res.end();
    }
    if (req.url === "/") {
      const body = zlib.gzipSync('<script src="./assets/app-abcdef12.js"></script>');
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-encoding": "gzip",
        "content-length": body.length,
      });
      return void res.end(body);
    }
    if (req.url === "/pic.png") {
      res.writeHead(200, { "content-type": "image/png" });
      return void res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    }
    res.writeHead(404).end("nope");
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbr-gate-opt-"));
  gate = new Gate({
    config: {
      webHost: "127.0.0.1", gateHost: "127.0.0.1", gatePort: 0,
      failWindowMs: 60000, maxFails: 10, sessionTtlMinutes: 60,
    },
    accessToken: TOKEN,
    logger: silent,
    webPort: upPort,
    launchToken: () => "",
    optimizer: new Optimizer({ dir }),
  });
  base = `http://127.0.0.1:${(await gate.start()).port}`;
});

test.after(async () => {
  await gate?.stop();
  await new Promise((r) => upstream?.close(r));
});

function cookie() {
  return `${COOKIE_NAME}=${signSession(TOKEN, 60 * 60 * 1000)}`;
}

/** 用原始 http 客户端取响应：fetch 会自动解压，测不到线上字节。 */
function rawGet(pathname, headers = {}, origin = base) {
  return new Promise((resolve) => {
    const req = http.get(`${origin}${pathname}`, { headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0) }));
  });
}

test("能压的 JS 走 brotli，且带哈希资源被标成 immutable", async () => {
  const res = await rawGet("/assets/app-abcdef12.js", { cookie: cookie(), "accept-encoding": "gzip, deflate, br" });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], "br");
  assert.match(res.headers["cache-control"] || "", /immutable/);
  assert.equal(res.headers["x-devbridge-cache"], "miss");
  assert.equal(Number(res.headers["content-length"]), res.body.length);
  assert.equal(zlib.brotliDecompressSync(res.body).toString(), PLAIN.toString());
  assert.equal(hits, 1);
});

test("同一内容第二次请求命中压缩缓存，不再重复压", async () => {
  const res = await rawGet("/assets/app-abcdef12.js", { cookie: cookie(), "accept-encoding": "br" });
  assert.equal(res.headers["x-devbridge-cache"], "hit");
  assert.equal(zlib.brotliDecompressSync(res.body).toString(), PLAIN.toString());
  // 内容寻址要在拿回上游字节后才能算键，所以会回源一次；省下的是 brotli CPU。
  assert.equal(hits, 2);
  assert.equal(gate.status().optimizer.compressions, 1);
});

test("不支持 br 的客户端拿到原样响应", async () => {
  const res = await rawGet("/assets/app-abcdef12.js", { cookie: cookie(), "accept-encoding": "gzip" });
  assert.equal(res.headers["content-encoding"], "gzip");
  assert.equal(res.headers["x-devbridge-cache"], undefined);
  assert.equal(zlib.gunzipSync(res.body).toString(), PLAIN.toString());
  assert.equal(hits, 3);
});

test("未鉴权请求仍然先被挡在登录页", async () => {
  const res = await rawGet("/assets/app-abcdef12.js", { "accept-encoding": "br" });
  assert.equal(res.status, 401);
  assert.equal(hits, 3);
});

test("非可压类型（PNG）不介入", async () => {
  const res = await rawGet("/pic.png", { cookie: cookie(), "accept-encoding": "br" });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], undefined);
  assert.equal(res.body.length, 4);
});
test("启动预热会把首屏资源先压进缓存", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbr-prewarm-"));
  const prewarm = new Gate({
    config: {
      webHost: "127.0.0.1", gateHost: "127.0.0.1", gatePort: 0,
      failWindowMs: 60000, maxFails: 10, sessionTtlMinutes: 60,
    },
    accessToken: TOKEN,
    logger: silent,
    webPort: upstream.address().port,
    launchToken: () => "LaunchTokenForUnitTest",
    optimizer: new Optimizer({ dir }),
  });
  try {
    const { port } = await prewarm.start();
    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && fs.readdirSync(dir).filter((n) => n.endsWith(".br")).length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const res = await rawGet("/assets/app-abcdef12.js", { cookie: cookie(), "accept-encoding": "br" }, origin);
    assert.equal(res.headers["content-encoding"], "br");
    assert.equal(res.headers["x-devbridge-cache"], "hit");
    assert.equal(prewarm.status().optimizer.prefetched, 1);
  } finally {
    await prewarm.stop();
  }
});

test("HTML 导航先回 103 Early Hints，带上预热到的首屏资源", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dbr-hints-"));
  const hints = new Gate({
    config: {
      webHost: "127.0.0.1", gateHost: "127.0.0.1", gatePort: 0,
      failWindowMs: 60000, maxFails: 10, sessionTtlMinutes: 60,
    },
    accessToken: TOKEN,
    logger: silent,
    webPort: upstream.address().port,
    launchToken: () => "LaunchTokenForUnitTest",
    optimizer: new Optimizer({ dir }),
  });
  try {
    // 103 默认关闭（DevBridge 中继会吞掉 1xx 后的最终响应体），测试里显式打开。
    process.env.DSH_DEVBRIDGE_EARLY_HINTS = "1";
    const { port } = await hints.start();
    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && hints.hintLinks.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(hints.hintLinks.length > 0, "预热后应有首屏链接");
    const info = await new Promise((resolve, reject) => {
      const req = http.get(`${origin}/`, { headers: { accept: "text/html", cookie: cookie() } }, (res) => res.resume());
      req.on("information", (i) => { req.destroy(); resolve(i); });
      req.on("error", (e) => { if (e.code !== "ECONNRESET") reject(e); });
      setTimeout(() => reject(new Error("没收到 103")), 3000).unref();
    });
    assert.equal(info.statusCode, 103);
    assert.match(info.headers.link || "", /app-abcdef12\.js>; rel=preload; as=script/);
  } finally {
    delete process.env.DSH_DEVBRIDGE_EARLY_HINTS;
    await hints.stop();
  }
});
