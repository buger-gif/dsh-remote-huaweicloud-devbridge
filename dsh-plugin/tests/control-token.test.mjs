import test from "node:test";
import assert from "node:assert/strict";

const KEY = Symbol.for("dsh-remote-huaweicloud-devbridge.controlToken");
const load = (tag) => import(new URL(`../lib/control-token.js?${tag}`, import.meta.url).href);

test("控制面令牌在同一进程内跨模块实例稳定", async () => {
  delete globalThis[KEY];
  const [first, second] = await Promise.all([load("instance-a"), load("instance-b")]);
  const token = first.controlToken();
  assert.match(token, /^[0-9a-f]{48}$/);
  assert.equal(second.controlToken(), token, "重新求值模块不得换 token");
  assert.equal(globalThis[KEY], token);
  assert.equal(first.controlToken(), token, "重复调用不得换 token");
  delete globalThis[KEY];
});

test("进程里已有的合法令牌直接复用，坏值会被替换", async () => {
  const mod = await load("seeded");
  const seeded = "f".repeat(48);
  globalThis[KEY] = seeded;
  assert.equal(mod.controlToken(), seeded);

  globalThis[KEY] = "too-short";
  const fresh = mod.controlToken();
  assert.match(fresh, /^[0-9a-f]{48}$/);
  assert.notEqual(fresh, "too-short");
  assert.equal(globalThis[KEY], fresh);
  delete globalThis[KEY];
});