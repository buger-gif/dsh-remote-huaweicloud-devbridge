/**
 * dsh-remote-huaweicloud-devbridge — 宿主半（Node，单进程，零第三方依赖）。
 *
 *  远端浏览器 ──HTTPS──▶ 华为云 DevBridge 中继 ──出站隧道──▶ devbridge host
 *       └─▶ 127.0.0.1:gatePort（本插件的鉴权网关）
 *              └─▶ 127.0.0.1:3080（DSH Web，Host 已被重写为 loopback）
 *
 * 插件本身不监听公网端口；所有对外流量都走 DevBridge 的出站连接。
 * 控制面走 DSH 同源前缀 /plugins/devbridge-remote，另有独立控制页兜底。
 */
import { resolveConfig, stateDir, statePath as stateFilePath } from "./config.js";
import { Optimizer } from "./optimize.js";
import { controlToken } from "./control-token.js";
import { discoverLaunchToken, entryUrlFromEntries, tokenFromUrl } from "./launch-token.js";
import { State } from "./state.js";
import { Log } from "./log.js";
import { Gate } from "./gate.js";
import { TunnelManager } from "./tunnel.js";
import { Control } from "./control.js";
import { renderPage } from "./page.js";

const PREFIX = "/plugins/devbridge-remote";
const API_TOKEN = controlToken();
const LOG = "[devbridge-remote]";
const MAX_BODY = 1 << 20;

export const name = "dsh-remote-huaweicloud-devbridge";

function isLoopback(addr) {
  const s = String(addr || "").replace(/^::ffff:/, "");
  return s === "::1" || s === "127.0.0.1" || s.startsWith("127.");
}

function hostName(hostHeader) {
  const h = String(hostHeader || "").toLowerCase();
  if (h.startsWith("[")) return h.slice(1, h.indexOf("]"));
  return h.split(":")[0];
}

function hostIsLocal(hostHeader) {
  const n = hostName(hostHeader);
  // 只认精确回环名。不能用 /^127\./：那会放行 127.0.0.1.evil.com 这类
  // DNS rebinding 主机名，控制面 token 会连同页面一起暴露给同源脚本。
  return n === "localhost" || n === "::1" || n === "127.0.0.1";
}

function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return hostIsLocal(u.host) && u.host.toLowerCase() === String(req.headers.host || "").toLowerCase();
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, status, body, headers = {}) {
  const isHtml = typeof body === "string" && /^\s*<!doctype|^\s*<html/i.test(body);
  const data = isHtml || typeof body === "string" ? body : JSON.stringify(body ?? {});
  res.writeHead(status, {
    "content-type": isHtml ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(data);
}

/** DSH Web 端口可能在启动时自增，优先问 webServer，其次配置/环境变量。 */
function detectWebPort(webCtx, config) {
  const ws = webCtx?.webServer;
  const candidates = [
    ws?.port,
    ws?.options?.port,
    typeof ws?.address === "function" ? ws.address()?.port : undefined,
    ws?.server?.address?.()?.port,
    process.env.DSH_WEB_PORT,
    config.webPort,
    3080,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0 && n <= 65535) return n;
  }
  return 3080;
}

export function apply(ctx, cordisConfig = {}) {
  const config = resolveConfig(cordisConfig || ctx?.config || {});
  const log = new Log({ prefix: LOG, level: config.logLevel });
  const state = new State({ file: stateFilePath(), logger: log });
  state.load();
  const accessToken = config.accessToken || state.ensureToken();

  let gate = null;
  let tunnel = null;
  let control = null;
  let webPort = config.webPort || 3080;
  let started = false;
  let disposed = false;
  let bootCtx = null;
  let launchInfo = { token: "", source: "none" };
  let entryUrl = "";
  const detachEntryListeners = [];

  const getConfig = () => config;
  const getGate = () => gate;
  const getTunnel = () => tunnel;
  // 保存配置后本进程立即回显的键。autoStart 只影响下一次启动，改内存不会启动隧道；
  // 端口 / CLI 路径等改动必须等重启，避免运行中的网关与配置口径不一致。
  const applyLiveConfig = (patch) => {
    const applied = [];
    if (patch.autoStart !== undefined) {
      config.autoStart = patch.autoStart;
      applied.push("autoStart");
    }
    return applied;
  };
  // DSH 的启动令牌存在进程内服务上，服务可能晚于插件加载；每次用前重新发现。
  const refreshLaunch = () => {
    launchInfo = discoverLaunchToken({ ctx, webCtx: bootCtx, webPort, state, entryUrl });
    return launchInfo;
  };

  async function handler(req, res) {
    // 三层校验：回环来源 + 回环 Host + 页面注入的一次性 token。
    // DevBridge 网关已把外部 Host/Origin 重写成 loopback，所以远端访问同样能过。
    if (!isLoopback(req.socket?.remoteAddress)) return send(res, 403, { error: "loopback only" });
    if (!hostIsLocal(req.headers.host) || !originOk(req)) return send(res, 403, { error: "cross-origin denied" });

    const url = new URL(req.url || "/", "http://127.0.0.1");
    let path = url.pathname;
    if (path.startsWith(PREFIX)) path = path.slice(PREFIX.length) || "/";

    // 独立控制页：内联 panel.js，不依赖客户端注入是否成功。
    if ((path === "/" || path === "/panel" || path === "/index.html") && (req.method || "GET").toUpperCase() === "GET") {
      return send(res, 200, renderPage({ api: PREFIX, token: API_TOKEN, version: "0.3.0" }));
    }
    if (!path.startsWith("/api/")) return send(res, 404, { error: "not found", path });
    if ((req.method || "GET").toUpperCase() === "OPTIONS") return send(res, 204, {});
    if (req.headers["x-devbridge-api"] !== API_TOKEN) {
      return send(res, 401, { error: "missing or stale token; refresh the page" });
    }

    let body = {};
    if (["POST", "PUT", "DELETE"].includes((req.method || "GET").toUpperCase())) {
      try {
        const raw = await readBody(req);
        if (raw) body = JSON.parse(raw);
      } catch (e) {
        return send(res, 400, { error: `bad body: ${e.message}` });
      }
    }
    const out = control
      ? await control.handle(path, req.method, url.searchParams, body)
      : { status: 503, body: { error: "plugin not ready" } };
    return send(res, out.status, out.body);
  }

  function boot(webCtx) {
    if (started || disposed) return;
    started = true;
    bootCtx = webCtx;
    webPort = detectWebPort(webCtx, config);
    config.webPort = webPort;

    // DSH 0.3 不再把 launch token 挂到服务上，只在 webserver/entry-url 事件里
    // 交出带 token 的入口 URL。监听器同步执行，等本轮所有监听器跑完再读
    // entries，才能拿到 auth 插件随后 push 的 `dsh web` 项。
    const applyEntryUrl = (url, via = "") => {
      if (!url || entryUrl === url) return;
      entryUrl = url;
      refreshLaunch();
      log.info(`已从 DSH 入口事件捕获启动链接${via ? `（${via}）` : ""}`);
    };
    const captureEntryUrl = (_baseUrl, entries) => {
      if (disposed) return;
      queueMicrotask(() => {
        if (!disposed) applyEntryUrl(entryUrlFromEntries(entries));
      });
    };
    // web-app 只在 loader 稳定后广播一次入口 URL；插件热重载会错过那一次。
    // 这里主动再发一次同一个公开事件，让 auth 插件把带 token 的入口 URL
    // 同步 push 回来——无需重启 DSH 就能拿到新的启动令牌。
    const requestEntryUrl = () => {
      if (entryUrl || disposed) return;
      const server = webCtx.webServer;
      const base = typeof server?.getOrigin === "function" ? server.getOrigin() : "";
      const emit = typeof webCtx.emit === "function"
        ? webCtx.emit.bind(webCtx)
        : typeof ctx.emit === "function" ? ctx.emit.bind(ctx) : null;
      if (!base || !emit) return;
      const entries = [];
      try {
        emit(server, "webserver/entry-url", base, entries);
      } catch (e) {
        log.warn("主动请求 DSH 入口链接失败:", e.message);
        return;
      }
      applyEntryUrl(entryUrlFromEntries(entries), "主动请求");
    };
    for (const target of [webCtx, ctx]) {
      try {
        const off = target.on?.("webserver/entry-url", captureEntryUrl);
        if (typeof off === "function") detachEntryListeners.push(off);
      } catch (e) {
        log.warn("注册 DSH 入口事件失败:", e.message);
      }
    }
    requestEntryUrl();
    // 用插件自己的 effect 排兜底定时器：webCtx 是长生命周期上下文，
    // 挂在那里的 effect 会随热重载次数累积。
    try {
      ctx.effect(() => {
        const timer = setTimeout(requestEntryUrl, 500);
        return () => clearTimeout(timer);
      });
    } catch (e) {
      log.warn("注册 DSH 入口事件兜底失败:", e.message);
    }
    refreshLaunch();

    gate = new Gate({
      config, accessToken, logger: log, webPort,
      launchToken: () => refreshLaunch().token,
      // 隧道下行受中继限制（实测 0.1–2 MB/s 波动），把上游 gzip 重压成 brotli
      // 并缓存，首屏 4.76 MB 可降到约 2.9 MB；缓存目录与 state.json 同级，700/600。
      optimizer: new Optimizer({ dir: `${stateDir()}/cache`, logger: log }),
    });
    tunnel = new TunnelManager({ config, state, logger: log });
    control = new Control({
      getConfig, state, getTunnel, getGate, log,
      getLaunchInfo: () => refreshLaunch(),
      setLaunchUrl: () => refreshLaunch(),
      applyConfig: applyLiveConfig,
      version: "0.3.0",
    });

    // 注册同源 API + 独立控制页。
    try {
      webCtx.on("webserver/index-inject", (table) => {
        table.push({ kind: "global", name: "DEVBRIDGE_REMOTE_API", value: PREFIX });
        table.push({ kind: "global", name: "DEVBRIDGE_REMOTE_TOKEN", value: API_TOKEN });
      });
      webCtx.effect(() => webCtx.webServer.register({ kind: "prefix", path: PREFIX, handler }));
      log.info(`控制面已挂载 ${PREFIX}（独立页可直接访问）`);
    } catch (e) {
      log.error("挂载控制面失败:", e.message);
    }

    // 网关随插件生命周期常驻；隧道按配置或面板手动开启。
    void (async () => {
      try {
        await gate.start();
      } catch (e) {
        log.error(`鉴权网关启动失败（端口 ${config.gatePort}）:`, e.message);
        return;
      }
      if (!config.enabled) {
        log.info("插件在配置中已禁用");
        return;
      }
      if (config.autoStart) {
        setTimeout(() => {
          if (!disposed) void tunnel.start().catch((e) => log.error("自动启动失败:", e.message));
        }, 1500);
      } else {
        log.info(`就绪。打开 ${PREFIX}/ 或侧边栏「华为云远控」点「开启远控」`);
      }
    })();
  }

  try {
    ctx.inject(["webServer"], (webCtx) => boot(webCtx));
  } catch (e) {
    log.warn("webServer 服务不可用（headless profile？），插件保持待命:", e.message);
  }

  try {
    ctx.effect(() => () => {
      disposed = true;
      for (const off of detachEntryListeners.splice(0)) {
        try { off(); } catch { /* noop */ }
      }
      try { tunnel?.dispose(); } catch { /* noop */ }
      void gate?.stop();
      log.info("插件已卸载");
    });
  } catch (e) {
    log.warn("dispose hook 注册失败:", e.message);
  }
}
