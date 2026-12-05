/**
 * 控制面 API token 的生命周期：同一 DSH 进程内稳定，跨插件重载复用。
 *
 * 背景：DSH 桌面壳只在 Host 启动时取一次 index 注入并缓存到进程结束；
 * 若插件在 profile 热更新时被重新求值就换新 token，已打开的页面会一直 401，
 * 侧边栏只能显示「未就绪」。token 仍只存在进程内存，不落盘、不进日志；
 * DSH 重启后换新值。
 */
import crypto from "node:crypto";

const KEY = Symbol.for("dsh-remote-huaweicloud-devbridge.controlToken");

export function controlToken() {
  const existing = globalThis[KEY];
  if (typeof existing === "string" && /^[0-9a-f]{48}$/.test(existing)) return existing;
  const token = crypto.randomBytes(24).toString("hex");
  globalThis[KEY] = token;
  return token;
}