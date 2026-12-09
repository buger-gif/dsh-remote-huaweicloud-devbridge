import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  Optimizer,
  decide,
  isCompressibleType,
  isHashedAsset,
  preloadTargets,
  cacheKey,
  MAX_BUFFER_BYTES,
} from "../lib/optimize.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dbr-opt-"));
}

const gzip = (buf) => zlib.gzipSync(buf);

test("纯函数：MIME 与哈希资源判定", () => {
  assert.equal(isCompressibleType("text/javascript; charset=utf-8"), true);
  assert.equal(isCompressibleType("application/json"), true);
  assert.equal(isCompressibleType("image/png"), false);
  assert.equal(isHashedAsset("/assets/index-Ciz7DZxv.js"), true);
  assert.equal(isHashedAsset("/assets/vendor-DV2921Zo.css"), true);
  assert.equal(isHashedAsset("/assets/fonts/montserrat-latin-wght-normal-C6Q1A12V.woff2"), true);
  assert.equal(isHashedAsset("/assets/index.js"), false);
  assert.equal(isHashedAsset("/plugins/??a/client.js&rev=df52a12e6021"), false);
});

test("纯函数：decide 只在敢压的时候返回 br", () => {
  const base = {
    method: "GET",
    status: 200,
    requestHeaders: { "accept-encoding": "gzip, deflate, br, zstd" },
    responseHeaders: {
      "content-type": "text/javascript",
      "content-encoding": "gzip",
      "content-length": "4096",
    },
    url: "/assets/app-abcdef1234.js",
  };
  const ok = decide(base);
  assert.equal(ok.mode, "br");
  assert.equal(ok.immutable, true);

  assert.equal(decide({ ...base, requestHeaders: { "accept-encoding": "gzip" } }).mode, "pass");
  assert.equal(decide({ ...base, status: 304 }).mode, "pass");
  assert.equal(decide({ ...base, method: "HEAD" }).mode, "pass");
  const json = decide({ ...base, method: "POST", responseHeaders: { "content-type": "application/json" } });
  assert.equal(json.mode, "br");
  // 动态 JSON 用 q6 快压、不进缓存：q10 在 5 MB 的 session/list 上要 1 s。
  assert.equal(json.quality, 6);
  assert.equal(json.cache, false);
  assert.equal(ok.quality, 10);
  assert.equal(ok.cache, true);
  assert.equal(decide({ ...base, method: "POST" }).mode, "pass");
  assert.equal(decide({ ...base, requestHeaders: { "accept-encoding": "br", range: "bytes=0-9" } }).mode, "pass");
  assert.equal(decide({
    ...base,
    responseHeaders: { ...base.responseHeaders, "cache-control": "no-transform" },
  }).mode, "pass");
  assert.equal(decide({
    ...base,
    responseHeaders: { ...base.responseHeaders, "content-encoding": "br" },
  }).mode, "pass");
  assert.equal(decide({
    ...base,
    responseHeaders: { ...base.responseHeaders, "content-type": "image/png" },
  }).mode, "pass");
  assert.equal(decide({
    ...base,
    responseHeaders: { ...base.responseHeaders, "content-length": String(MAX_BUFFER_BYTES + 1) },
  }).mode, "pass");
  // 304 不压，但仍要带 immutable
  assert.equal(decide({ ...base, status: 304 }).immutable, true);
});

test("纯函数：从首页 HTML 抽出预压目标", () => {
  const html = `<link rel="preload" href="plugins/??a/client.js&rev=x&amp;y=1">
    <script src="./assets/index-Ciz7DZxv.js"></script>
    <link href="https://cdn.example.com/x.js">
    <link href="/favicon.ico">
    <a href="#top"></a>`;
  const got = preloadTargets(html);
  assert.deepEqual(got, ["/plugins/??a/client.js&rev=x&y=1", "/assets/index-Ciz7DZxv.js"]);
});

test("纯函数：缓存键绑定内容与校验头", () => {
  const a = cacheKey("/a.js", { etag: "\"1\"" }, "aaa");
  const b = cacheKey("/a.js", { etag: "\"1\"" }, "aaa");
  const c = cacheKey("/a.js", { etag: "\"1\"" }, "bbb");
  const d = cacheKey("/a.js", { etag: "\"2\"" }, "aaa");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
});

test("Optimizer：gzip 解压后重压成 brotli，二次命中缓存", async () => {
  const dir = tmpDir();
  const opt = new Optimizer({ dir });
  const plain = Buffer.from("console.log('hello 世界');".repeat(5000));
  const wire = gzip(plain);
  const headers = {
    "content-type": "text/javascript",
    "content-encoding": "gzip",
    "content-length": String(wire.length),
    etag: "\"abc\"",
  };
  const first = await opt.encodeBuffered({ url: "/assets/app-abcdef12.js", headers, raw: wire });
  assert.equal(first.hit, false);
  assert.equal(zlib.brotliDecompressSync(first.body).toString(), plain.toString());
  assert.ok(first.body.length < wire.length);

  const files = fs.readdirSync(dir).filter((n) => n.endsWith(".br"));
  assert.equal(files.length, 1);
  assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);

  const second = await opt.encodeBuffered({ url: "/assets/app-abcdef12.js", headers, raw: wire });
  assert.equal(second.hit, true);
  assert.equal(Buffer.compare(first.body, second.body), 0);
  assert.equal(opt.stats.compressions, 1);
});

test("Optimizer：cache:false 时不读写缓存，只压一次", async () => {
  const dir = tmpDir();
  const opt = new Optimizer({ dir });
  const headers = { "content-type": "application/json" };
  const raw = Buffer.from(JSON.stringify({ a: 1, b: "x".repeat(500) }));
  const first = await opt.encodeBuffered({ url: "/api/session/list", headers, raw, quality: 6, cache: false });
  const second = await opt.encodeBuffered({ url: "/api/session/list", headers, raw, quality: 6, cache: false });
  assert.equal(first.hit, false);
  assert.equal(second.hit, false);
  assert.equal(opt.stats.hits, 0);
  assert.equal(opt.stats.compressions, 2);
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith(".br")).length, 0);
});

test("Optimizer：内容变化换键，不会返回旧内容", async () => {
  const dir = tmpDir();
  const opt = new Optimizer({ dir });
  const headers = { "content-type": "text/css", etag: "\"v1\"" };
  const one = await opt.encodeBuffered({ url: "/assets/a-11223344.css", headers, raw: Buffer.from("a{color:red}") });
  const two = await opt.encodeBuffered({ url: "/assets/a-11223344.css", headers, raw: Buffer.from("a{color:blue}") });
  assert.notEqual(one.key, two.key);
  assert.equal(zlib.brotliDecompressSync(two.body).toString(), "a{color:blue}");
});

test("Optimizer：prefetch 只预热可压的资源", async () => {
  const opt = new Optimizer({});
  const plain = Buffer.from("x".repeat(4000));
  let asked = 0;
  const fetcher = async (url) => {
    asked += 1;
    const png = url.endsWith(".png");
    return {
      status: 200,
      headers: {
        "content-type": png ? "image/png" : "text/javascript",
        "content-encoding": "gzip",
        "content-length": "40",
      },
      body: gzip(plain),
    };
  };
  assert.equal(await opt.prefetch("/assets/a-abcdef12.js", fetcher), true);
  assert.equal(asked, 1);
  assert.equal(await opt.prefetch("/assets/a-abcdef12.js", fetcher), true);
  assert.equal(opt.stats.prefetched, 1);
  assert.equal(await opt.prefetch("/assets/pic-abcdef12.png", fetcher), false);
});