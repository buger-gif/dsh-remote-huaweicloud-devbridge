/**
 * 会话列表瘦身：只把侧边栏真正可能展示的最近会话和它们的子代理发给远端。
 *
 * 为什么不在 DSH 宿主里做：`/api/session/list` 没有分页参数，客户端又把响应里
 * 缺失的行当成已删除。网关只能整形响应，且必须保持「保留行原样、顺序不变」。
 * 裁剪是默认行为，`dbr_sessions=all` 的偏好 Cookie 可恢复全量（见 gate.js）。
 *
 * 只用 Node 内置模块或纯 JS；本文件不碰 I/O，便于单测。
 */

/** 默认保留的最近根会话锚点数。 */
export const DEFAULT_RECENT_SESSIONS = 200;
/** 偏好 Cookie 名；值只可能是 `all` 或正整数。 */
export const SESSION_PREF_COOKIE = "dbr_sessions";
/** 查询参数名，出现在网关首页导航上。 */
export const SESSION_PREF_PARAM = "devbridge_sessions";
/** 数字窗口上限，避免 Cookie 里塞一个夸张的值。 */
export const MAX_RECENT_SESSIONS = 10000;
export const SESSION_LIST_PATH = "/api/session/list";

/** 解析偏好值；`all` 或 1..MAX 的正整数，其余返回 null。 */
export function parseSessionWindow(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return null;
  if (text === "all") return { mode: "all" };
  if (!/^\d+$/.test(text)) return null;
  const limit = Number(text);
  if (!Number.isSafeInteger(limit) || limit < 1) return null;
  return { mode: "recent", limit: Math.min(limit, MAX_RECENT_SESSIONS) };
}

/** 从浏览器 Cookie 头里取窗口偏好；没有或非法时用默认最近窗口。 */
export function sessionWindowFromCookie(cookieHeader) {
  let raw = "";
  for (const part of String(cookieHeader || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== SESSION_PREF_COOKIE) continue;
    try { raw = decodeURIComponent(part.slice(i + 1).trim()); } catch { raw = part.slice(i + 1).trim(); }
  }
  if (raw.toLowerCase() === "default") return { mode: "recent", limit: DEFAULT_RECENT_SESSIONS };
  return parseSessionWindow(raw) || { mode: "recent", limit: DEFAULT_RECENT_SESSIONS };
}

/** 导航查询参数转成 Set-Cookie 值；`default` / 非法值表示清除偏好。 */
export function preferenceCookieValue(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "default") return "";
  const parsed = parseSessionWindow(text);
  if (!parsed) return "";
  return parsed.mode === "all" ? "all" : String(parsed.limit);
}

/** 是否是可能被整形的请求（只认 POST /api/session/list，查询串忽略）。 */
export function isSessionListRequest(req) {
  if (String(req?.method || "").toUpperCase() !== "POST") return false;
  try {
    return new URL(String(req?.url || "/"), "http://local").pathname === SESSION_LIST_PATH;
  } catch {
    return false;
  }
}

/**
 * 整形一个已解析的会话列表 RPC 响应。结构不认识时返回 null，让调用方原样透传。
 * 输入对象不会被修改；保留的行引用同一对象（只做 JSON 序列化，不改字段）。
 */
export function shapeSessionList(parsed, limit = DEFAULT_RECENT_SESSIONS) {
  const value = parsed?.result?.value;
  const items = value?.items;
  if (!Array.isArray(items)) return null;
  const max = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_RECENT_SESSIONS;

  const byId = new Map();
  for (const row of items) {
    if (row && typeof row === "object" && typeof row.sessionId === "string") byId.set(row.sessionId, row);
  }
  const children = new Map();
  for (const row of items) {
    if (!row || typeof row !== "object") continue;
    const parent = row.parentSessionId;
    if (typeof parent !== "string" || !parent) continue;
    let list = children.get(parent);
    if (!list) children.set(parent, (list = []));
    list.push(row);
  }

  const selected = new Set();
  const addSubtree = (rootId) => {
    const stack = [rootId];
    while (stack.length) {
      const id = stack.pop();
      if (typeof id !== "string" || selected.has(id) || !byId.has(id)) continue;
      selected.add(id);
      for (const child of children.get(id) || []) stack.push(child.sessionId);
    }
  };
  const live = (row) => row.running === true || row.agentAvailable === true;
  const roots = items.filter((row) => row && typeof row === "object" && row.origin !== "subagent");

  // 1) 最近 N 个值得作为锚点的根会话（纯空白空闲占位不占名额）。
  let anchors = 0;
  for (const row of roots) {
    if (anchors >= max) break;
    if (row.blank === true && !live(row)) continue;
    anchors += 1;
    addSubtree(row.sessionId);
  }
  // 2) 运行中的会话不因窗口被隐藏：保留它、它的后代和祖先链。
  for (const row of items) {
    if (!row || typeof row !== "object" || !live(row)) continue;
    addSubtree(row.sessionId);
    let current = row;
    while (current && typeof current.parentSessionId === "string") {
      const parent = byId.get(current.parentSessionId);
      if (!parent || selected.has(parent.sessionId)) break;
      selected.add(parent.sessionId);
      current = parent;
    }
  }

  const keptItems = items.filter((row) => row && typeof row.sessionId === "string" && selected.has(row.sessionId));
  return {
    parsed: { ...parsed, result: { ...parsed.result, value: { ...value, items: keptItems } } },
    stats: { total: items.length, kept: keptItems.length, omitted: items.length - keptItems.length, limit: max },
  };
}

/**
 * 从原始 JSON 字节整形；解析失败或结构不认识返回 null。
 * `plain` 必须是已经去掉传输压缩的 UTF-8 JSON。
 */
export function shapeSessionListJson(plain, limit = DEFAULT_RECENT_SESSIONS) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(plain) ? plain.toString("utf8") : String(plain));
  } catch {
    return null;
  }
  const shaped = shapeSessionList(parsed, limit);
  if (!shaped) return null;
  return { buffer: Buffer.from(JSON.stringify(shaped.parsed), "utf8"), stats: shaped.stats };
}
