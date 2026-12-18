/**
 * 长会话历史窗口收窄：把 DSH 客户端的 `session/follow` 与 `session/page`
 * 请求夹到更小的消息窗口，避免一次把整段工具调用历史（动辄 1–3 MB JSON、
 * 上千条事件）经隧道塞给远端浏览器。
 *
 * 边界：
 *   - 只改请求里的 `maxMessages` / `turnWindow`，不增删字段，不改鉴权与地址；
 *   - 不修改调用方传入的对象；不认识的帧/请求体原样返回；
 *   - HTTP `session/page` 由网关在转发前改写；`session/follow` 走 WebSocket，
 *     由注入首页的内联脚本在浏览器端改写首帧，网关不解析 WS 帧。
 *
 * 只用 Node 标准库与浏览器原生能力。
 */

/** 首屏跟随：最多 5 条消息 / 1 个回合。重会话实测仍可能带出整轮工具事件，
 * 但相比 20 条已把快照从约 357 KB 降到约 170 KB；更早历史按页按需加载。 */
export const FOLLOW_LIMITS = Object.freeze({
  maxMessages: 5,
  turnWindow: Object.freeze({ minMessages: 1, minTurns: 1 }),
});

/** 用户点「加载更早」时每页最多 20 条消息 / 1 个回合，避免一次拉回整段历史。 */
export const PAGE_LIMITS = Object.freeze({
  maxMessages: 20,
  turnWindow: Object.freeze({ minMessages: 5, minTurns: 1 }),
});

/** 注入脚本的 DOM id，用于幂等检查与测试。 */
export const STREAM_MARKER = "devbridge-stream-window";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const positiveInt = (v) => Number.isSafeInteger(v) && v > 0;

/**
 * 收窄一条 `session/follow` 或 `session/page` 请求的窗口参数。
 * 只会把窗口调小；调用方本来就要求更小窗口时保留原值。
 * @param {object} request
 * @param {{maxMessages:number,turnWindow:{minMessages:number,minTurns:number}}} limits
 * @returns {object}
 */
export function shrinkHistoryRequest(request, limits = FOLLOW_LIMITS) {
  if (!isObject(request)) return request;
  const cap = positiveInt(limits?.maxMessages) ? limits.maxMessages : FOLLOW_LIMITS.maxMessages;
  const capMin = positiveInt(limits?.turnWindow?.minMessages)
    ? limits.turnWindow.minMessages : FOLLOW_LIMITS.turnWindow.minMessages;
  const capTurns = positiveInt(limits?.turnWindow?.minTurns)
    ? limits.turnWindow.minTurns : FOLLOW_LIMITS.turnWindow.minTurns;
  const maxMessages = positiveInt(request.maxMessages)
    ? Math.min(request.maxMessages, cap) : cap;
  const existing = isObject(request.turnWindow) ? request.turnWindow : {};
  const minMessages = Math.max(1, Math.min(
    positiveInt(existing.minMessages) ? existing.minMessages : capMin,
    capMin,
    maxMessages,
  ));
  const minTurns = Math.max(1, Math.min(
    positiveInt(existing.minTurns) ? existing.minTurns : capTurns,
    capTurns,
  ));
  if (request.maxMessages === maxMessages
    && existing.minMessages === minMessages
    && existing.minTurns === minTurns) {
    return request;
  }
  return {
    ...request,
    maxMessages,
    turnWindow: { ...existing, minMessages, minTurns },
  };
}

/**
 * 改写 WebSocket 文本帧：只认 `open` + `session/follow`。
 * @param {string} data
 * @returns {string}
 */
export function transformFollowFrame(data, limits = FOLLOW_LIMITS) {
  if (typeof data !== "string" || !data.includes('"session/follow"')) return data;
  try {
    const frame = JSON.parse(data);
    if (!isObject(frame) || frame.type !== "open" || frame.endpoint !== "session/follow") return data;
    const args = frame.payload?.args;
    if (!isObject(args) || !isObject(args.request)) return data;
    const next = shrinkHistoryRequest(args.request, limits);
    if (next === args.request) return data;
    return JSON.stringify({ ...frame, payload: { ...frame.payload, args: { ...args, request: next } } });
  } catch {
    return data;
  }
}

/**
 * 改写 HTTP RPC 请求体：只认 `client-request` + `session/page`。
 * @param {string} body
 * @returns {string}
 */
export function transformPageBody(body, limits = PAGE_LIMITS) {
  if (typeof body !== "string" || !body.includes('"session/page"')) return body;
  try {
    const frame = JSON.parse(body);
    if (!isObject(frame) || frame.type !== "client-request" || frame.method !== "session/page") return body;
    const args = frame.payload?.args;
    if (!isObject(args) || !isObject(args.request)) return body;
    const next = shrinkHistoryRequest(args.request, limits);
    if (next === args.request) return body;
    return JSON.stringify({ ...frame, payload: { ...frame.payload, args: { ...args, request: next } } });
  } catch {
    return body;
  }
}

function inlineScript(limits) {
  const follow = JSON.stringify({
    maxMessages: limits.maxMessages,
    turnWindow: { minMessages: limits.turnWindow.minMessages, minTurns: limits.turnWindow.minTurns },
  });
  return `<script id="${STREAM_MARKER}">(()=>{try{var L=${follow},P=window.WebSocket&&window.WebSocket.prototype;if(!P||P.send.__devbridgeStreamWindow)return;var O=P.send;function pos(n){return typeof n==="number"&&isFinite(n)&&n>0&&Math.floor(n)===n}function shrink(r){var m=pos(r.maxMessages)?Math.min(r.maxMessages,L.maxMessages):L.maxMessages,tw=r.turnWindow&&typeof r.turnWindow==="object"?r.turnWindow:{},a=Math.min(pos(tw.minMessages)?tw.minMessages:L.turnWindow.minMessages,L.turnWindow.minMessages,m),b=Math.min(pos(tw.minTurns)?tw.minTurns:L.turnWindow.minTurns,L.turnWindow.minTurns);if(r.maxMessages===m&&tw.minMessages===a&&tw.minTurns===b)return r;var o={},k;for(k in r)if(Object.prototype.hasOwnProperty.call(r,k))o[k]=r[k];o.maxMessages=m;var w={};for(k in tw)if(Object.prototype.hasOwnProperty.call(tw,k))w[k]=tw[k];w.minMessages=a;w.minTurns=b;o.turnWindow=w;return o}function send(data){try{if(typeof data==="string"&&data.indexOf('"session/follow"')>=0){var f=JSON.parse(data);if(f&&f.type==="open"&&f.endpoint==="session/follow"&&f.payload&&f.payload.args&&f.payload.args.request&&typeof f.payload.args.request==="object"){var n=shrink(f.payload.args.request);if(n!==f.payload.args.request){f.payload.args.request=n;data=JSON.stringify(f)}}}}catch(e){}return O.call(this,data)}send.__devbridgeStreamWindow=true;P.send=send}catch(e){}})();</script>`;
}

/**
 * 在首页 `<head>` 后注入内联脚本（幂等）。没有 `<head>` 时不注入，避免破坏文档模式。
 * @param {string} html
 * @returns {string}
 */
export function injectStreamOptimizer(html, limits = FOLLOW_LIMITS) {
  if (typeof html !== "string") return html;
  if (html.includes(`id="${STREAM_MARKER}"`)) return html;
  const head = /<head\b[^>]*>/i.exec(html);
  if (!head) return html;
  const at = head.index + head[0].length;
  return html.slice(0, at) + inlineScript(limits) + html.slice(at);
}
