/**
 * 隧道传输优化：把上游 DSH 的 gzip 响应重新压成 brotli、给带哈希的静态资源
 * 换长缓存，并把压缩结果缓存到磁盘，避免同一内容反复吃 CPU。
 *
 * 为什么需要：公网入口是 DevBridge 隧道，实测下行 0.1–2 MB/s 波动（受中继限制）；DSH 的
 * `compression` 中间件只发 gzip 且 level=1，同一份首屏 4.76 MB 用 brotli-10
 * 可以再省约 40%。网关在**已鉴权**的代理路径里做这一层，不碰 DSH 原生代码。
 *
 * 边界：
 *   - 只处理 200 响应、GET、无 Range、无 no-transform、体积不超上限的文本资源；
 *   - 客户端没声明 `br` 时完全不介入，原样透传；
 *   - 缓存键包含响应体哈希（内容寻址），内容变了自然换键，不会返回陈旧内容。
 *
 * 只用 Node 内置模块。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { promisify } from "node:util";

const brotliCompress = promisify(zlib.brotliCompress);
const gunzip = promisify(zlib.gunzip);

/** 解掉上游传输压缩，得到原始响应字节；只认 DSH 实际会发的 gzip 与明文。 */
export async function decodeResponseBody(raw, headers) {
  const encoding = String(headers?.["content-encoding"] || "").trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return gunzip(raw);
  return raw;
}

/** 单个响应最多缓冲多少字节再决定压不压；超过就回退流式透传。 */
export const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
/** 内存里最多留多少压缩结果。 */
const MEMORY_BUDGET_BYTES = 96 * 1024 * 1024;
/** 磁盘缓存目录最多占多少，超出按最久未用淘汰。 */
const DISK_BUDGET_BYTES = 512 * 1024 * 1024;
/** 超过这个时间的缓存文件启动时清掉。 */
const DISK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** brotli 质量：q10 在 7 MB 的插件包上约 2.2 s，比 q11 只大 1.7%，值得。 */
const BROTLI_QUALITY = 10;
/** 预热在后台跑，不占首屏时间，用 q11 再抠 1.5%。 */
const PREWARM_QUALITY = 11;
/**
 * JSON 是每次内容都变的动态响应，缓存永远命不中；q10 在 5 MB 的
 * `/api/session/list` 上要 1 s 压缩时间且全部记在首字延迟上（实测 TTFB
 * 870 ms → 1870 ms）。q6 只要 31 ms、体积大 7%，净省约 1 s。
 */
const JSON_QUALITY = 6;

const HASHED_ASSET = /^\/assets\/(?:[^/]+\/)*[^/]+-[A-Za-z0-9_-]{8,}\.(?:js|mjs|css|woff2?|ttf|otf|svg|png|jpe?g|webp|avif|ico)$/;

const COMPRESSIBLE_TYPES = new Set([
  "text/javascript",
  "application/javascript",
  "text/css",
  "application/json",
  "application/manifest+json",
  "text/html",
  "image/svg+xml",
  "text/plain",
]);

/** 该 MIME 是否值得重压。 */
export function isCompressibleType(type) {
  return COMPRESSIBLE_TYPES.has(String(type || "").split(";")[0].trim().toLowerCase());
}

/** 路径是否是带内容哈希的构建产物（可以 immutable 长缓存）。 */
export function isHashedAsset(pathname) {
  return HASHED_ASSET.test(String(pathname || ""));
}

/**
 * 决定一个响应怎么回：`br` 表示缓冲后重压，`pass` 表示原样透传。
 * `immutable` 与压缩无关，304 也要带上。
 */
export function decide({ method, status, requestHeaders, responseHeaders, url }) {
  const pathname = new URL(String(url || "/"), "http://local").pathname;
  const immutable = isHashedAsset(pathname);
  const m = String(method || "GET").toUpperCase();
  const res = responseHeaders || {};
  if (status !== 200 || m === "HEAD") return { mode: "pass", immutable, reason: "status-or-method" };
  const accept = String(requestHeaders?.["accept-encoding"] || "");
  if (!/(?:^|[,\s])br(?:[,\s;]|$)/i.test(accept)) return { mode: "pass", immutable, reason: "client-no-br" };
  const type = String(res["content-type"] || "");
  if (!isCompressibleType(type)) return { mode: "pass", immutable, reason: "type" };
  // 非 GET 只碰 JSON：fetch().json() 本来就要等整个 body，缓冲不增加可感知延迟；
  // text/plain 之类可能有流式接口，不能拦。
  const isJson = /^application\/(?:json|manifest\+json)/.test(String(type).split(";")[0].trim().toLowerCase());
  if (m !== "GET" && !isJson) return { mode: "pass", immutable, reason: "method" };
  // JSON 每次内容几乎都变，按内容寻址缓存只会白写盘；改用低质量快压。
  const fast = isJson;
  const cacheControl = String(res["cache-control"] || "");
  if (/\bno-transform\b/i.test(cacheControl)) return { mode: "pass", immutable, reason: "no-transform" };
  if (requestHeaders?.range) return { mode: "pass", immutable, reason: "range" };
  const encoding = String(res["content-encoding"] || "").trim().toLowerCase();
  if (encoding && encoding !== "gzip" && encoding !== "x-gzip" && encoding !== "identity") {
    return { mode: "pass", immutable, reason: "encoding" };
  }
  const length = Number(res["content-length"] || 0);
  if (Number.isFinite(length) && length > MAX_BUFFER_BYTES) return { mode: "pass", immutable, reason: "too-large" };
  return {
    mode: "br",
    immutable,
    reason: "",
    quality: fast ? JSON_QUALITY : BROTLI_QUALITY,
    cache: !fast,
  };
}

/** 从首页 HTML 里抽出值得预压的本地资源路径（`./assets/…`、`plugins/??…`）。 */
export function preloadTargets(html) {
  const out = new Set();
  const re = /(?:href|src)="([^"]+)"/g;
  for (const m of String(html || "").matchAll(re)) {
    let u = m[1].replace(/&amp;/g, "&");
    if (!u || /^(?:[a-z]+:|\/\/|#|data:)/i.test(u)) continue;
    if (u.startsWith("./")) u = u.slice(1);
    if (!u.startsWith("/")) u = `/${u}`;
    if (!(u.startsWith("/assets/") || u.startsWith("/plugins/??"))) continue;
    out.add(u);
  }
  return [...out];
}

/** 内容寻址的缓存键：URL + 校验头 + 线上字节哈希，内容变了键就变。 */
export function cacheKey(url, headers, wireHash) {
  const h = headers || {};
  const etag = String(h["etag"] || "");
  const modified = String(h["last-modified"] || "");
  return crypto.createHash("sha256")
    .update(`v1\n${url}\n${etag}\n${modified}\n${wireHash}`)
    .digest("hex");
}

function brotliOptions(type, quality = BROTLI_QUALITY) {
  const text = /^(?:text\/|application\/(?:javascript|json|manifest\+json)|image\/svg)/.test(String(type || ""));
  return {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
      [zlib.constants.BROTLI_PARAM_MODE]: text ? zlib.constants.BROTLI_MODE_TEXT : zlib.constants.BROTLI_MODE_GENERIC,
    },
  };
}

/**
 * 压缩器 + 内存/磁盘缓存。`dir` 为空时只做内存缓存（自测方便）。
 */
export class Optimizer {
  constructor({ dir = "", logger = null, memoryBudgetBytes = MEMORY_BUDGET_BYTES, diskBudgetBytes = DISK_BUDGET_BYTES } = {}) {
    this.dir = dir;
    this.log = logger;
    this.memoryBudgetBytes = memoryBudgetBytes;
    this.diskBudgetBytes = diskBudgetBytes;
    this.memory = new Map();
    this.memoryBytes = 0;
    this.inflight = new Map();
    this.stats = { hits: 0, misses: 0, compressions: 0, prefetched: 0, bytesIn: 0, bytesOut: 0, errors: 0 };
    if (this.dir) this.#prune().catch((e) => this.log?.debug?.("缓存清理失败:", e.message));
  }

  plan(req, status, headers, url) {
    return decide({ method: req?.method, status, requestHeaders: req?.headers, responseHeaders: headers, url });
  }

  key(url, headers, raw) {
    const hash = crypto.createHash("sha256").update(raw).digest("hex");
    return cacheKey(url, headers, hash);
  }

  /**
   * 把一个已缓冲的响应压成 brotli；命中缓存直接返回。
   * 键按**解码后**的内容算：上游 gzip 是流式压出来的，同样的内容每次的
   * 线上字节可能不同，按线上字节做键会让缓存永远命不中。
   */
  async encodeBuffered({ url, headers, raw, quality = BROTLI_QUALITY, cache = true }) {
    const plain = await decodeResponseBody(raw, headers);
    const key = this.key(url, headers, plain);
    const cached = cache ? this.#memoryGet(key) || await this.#diskGet(key) : null;
    if (cached) {
      this.stats.hits += 1;
      return { body: cached, hit: true, key };
    }
    const shared = cache ? this.inflight.get(key) : null;
    if (shared) return { body: await shared, hit: true, key };
    const job = (async () => {
      const body = await brotliCompress(plain, brotliOptions(headers?.["content-type"], quality));
      this.stats.compressions += 1;
      this.stats.bytesIn += plain.length;
      this.stats.bytesOut += body.length;
      if (cache) {
        this.#memorySet(key, body);
        if (this.dir) await this.#diskSet(key, body);
      }
      return body;
    })();
    if (cache) this.inflight.set(key, job);
    try {
      const body = await job;
      this.stats.misses += 1;
      return { body, hit: false, key };
    } finally {
      if (cache) this.inflight.delete(key);
    }
  }

  /** 预热：取一次并压进缓存，失败静默。 */
  async prefetch(url, fetcher) {
    try {
      const got = await fetcher(url);
      if (!got || got.status !== 200) return false;
      const decision = decide({
        method: "GET", status: got.status, url,
        requestHeaders: { "accept-encoding": "br" },
        responseHeaders: got.headers,
      });
      if (decision.mode !== "br") return false;
      const out = await this.encodeBuffered({ url, headers: got.headers, raw: got.body, quality: PREWARM_QUALITY });
      if (!out.hit) this.stats.prefetched += 1;
      return true;
    } catch (e) {
      this.stats.errors += 1;
      this.log?.debug?.("预热失败:", e.message);
      return false;
    }
  }

  #memoryGet(key) {
    const hit = this.memory.get(key);
    if (!hit) return null;
    this.memory.delete(key);
    this.memory.set(key, hit);
    return hit;
  }

  #memorySet(key, body) {
    const prev = this.memory.get(key);
    if (prev) this.memoryBytes -= prev.length;
    this.memory.set(key, body);
    this.memoryBytes += body.length;
    while (this.memoryBytes > this.memoryBudgetBytes) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      const buf = this.memory.get(oldest);
      this.memory.delete(oldest);
      this.memoryBytes -= buf?.length || 0;
    }
  }

  #file(key) {
    return path.join(this.dir, `${key}.br`);
  }

  async #diskGet(key) {
    if (!this.dir) return null;
    try {
      const buf = await fs.promises.readFile(this.#file(key));
      const now = new Date();
      await fs.promises.utimes(this.#file(key), now, now).catch(() => {});
      this.#memorySet(key, buf);
      return buf;
    } catch {
      return null;
    }
  }

  async #diskSet(key, body) {
    try {
      await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.#file(key)}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, body, { mode: 0o600 });
      await fs.promises.rename(tmp, this.#file(key));
    } catch (e) {
      this.stats.errors += 1;
      this.log?.debug?.("缓存写入失败:", e.message);
    }
  }

  /** 启动时清掉过期文件，并在超预算时按 mtime 由旧到新淘汰。 */
  async #prune() {
    if (!this.dir) return;
    let names;
    try {
      names = await fs.promises.readdir(this.dir);
    } catch {
      return;
    }
    const now = Date.now();
    const rows = [];
    for (const name of names) {
      if (!name.endsWith(".br")) continue;
      const file = path.join(this.dir, name);
      try {
        const st = await fs.promises.stat(file);
        if (now - st.mtimeMs > DISK_MAX_AGE_MS) {
          await fs.promises.unlink(file).catch(() => {});
          continue;
        }
        rows.push({ file, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* 忽略单个坏文件 */ }
    }
    let total = rows.reduce((n, r) => n + r.size, 0);
    if (total <= this.diskBudgetBytes) return;
    rows.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const row of rows) {
      if (total <= this.diskBudgetBytes) break;
      await fs.promises.unlink(row.file).catch(() => {});
      total -= row.size;
    }
  }
}
