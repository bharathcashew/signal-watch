import test from "node:test";
import assert from "node:assert/strict";
import { applyRules, defaultRules, loadConfig, mergeRules } from "../src/config.js";
import { createApp } from "../src/app.js";
import { evaluate } from "../src/signals.js";
import { openApp, pushKeys, SetupError } from "../src/vercel.js";
import { backends, quiet } from "./helpers.js";

const TOKEN = "t".repeat(24);
const config = loadConfig({ ADMIN_TOKEN: TOKEN, PORT: "0", HOST: "127.0.0.1", WATCHLIST: "TEST", NTFY_TOPIC: "" });
const base = defaultRules(config);
const mkBars = (closes) => closes.map((c, i) => ({ t: Date.UTC(2025, 0, 1) + i * 86400000, o: c, h: c * 1.01, l: c * 0.99, c, v: 1 }));
const down = Array.from({ length: 70 }, (_, i) => 150 - i);
const reversal = [...down, ...Array.from({ length: 20 }, (_, i) => 80 + i * 4)];

test("mergeRules rejects bad values and accepts partial changes", () => {
  for (const bad of [
    { maFast: 20 }, { maFast: 2.5 }, { maFast: "5" }, { maFast: null }, { stochUpper: 10 }, { highLowDays: 5000 },
    { maType: "wma" }, { nope: 1 }, { enabled: { nope: true } }, { enabled: { MA_UP: "yes" } }, { enabled: null }, [], null,
  ]) {
    assert.throws(() => mergeRules(base, bad), Error, JSON.stringify(bad));
  }
  const next = mergeRules(base, { maFast: 5, maSlow: 50, enabled: { MA_UP: false } });
  assert.equal(next.maSlow, 50);
  assert.equal(next.enabled.MA_UP, false);
  assert.equal(next.enabled.MA_DOWN, true);
  assert.equal(base.enabled.MA_UP, true, "the input is not modified");
});

test("changing a rule re-records that signal without alerting, and leaves the others alone", () => {
  const data = { bars: mkBars(reversal.slice(0, 80)), lastBarComplete: true };
  const before = evaluate(data, {}, config).state;
  assert.equal(before.ma, "above");
  // 30 vs 60 days is still falling at this point, so a naive comparison would report a cross down.
  const slower = applyRules(config, mergeRules(base, { maFast: 30, maSlow: 60 }));
  const res = evaluate(data, before, slower);
  assert.equal(res.state.ma, "below");
  assert.deepEqual(res.events, []);
  // The stochastic rules did not change, so a real change there still fires.
  const res2 = evaluate(data, { ...before, stoch: "mid" }, slower);
  assert.deepEqual(res2.events.map((e) => e.id), ["STOCH_OVER"]);
});

for (const backend of backends()) {
  const name = (s) => `[${backend.name}] ${s}`;

  async function boot(storage, prices) {
    const sent = [];
    const notifier = {
      webPushEnabled: false, aiEnabled: false,
      aiNote: async () => null, sendWebPush: async () => [], sendNtfy: async (p, topic) => { sent.push({ ...p, topic }); return sent.fail ?? null; },
    };
    const fetchDaily = async (symbol) => ({ name: symbol, bars: mkBars(prices.TEST), lastBarComplete: true, price: 1 });
    const app = createApp({ config, fetchDaily, notifier, storage, log: quiet });
    const { port } = await app.start({ firstPollDelayMs: 3600 * 1000 });
    const call = (method, path, body, token = TOKEN) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      });
    return { app, call, sent };
  }

  test(name("rules can be edited, are kept after a restart, and can be reset"), async (t) => {
    const prices = { TEST: down };
    const one = await boot(await backend.fresh(), prices);
    assert.equal((await one.call("PUT", "/api/rules", { maFast: 5 }, "x".repeat(24))).status, 401);
    const bad = await one.call("PUT", "/api/rules", { maFast: 90 });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /shorter than the slow average/);
    assert.equal((await one.call("PUT", "/api/rules", { maFast: 5, maSlow: 50 })).status, 200);
    await one.app.pollOnce();
    await one.app.stop();

    const two = await boot(await backend.again(), prices);
    t.after(() => two.app.stop());
    let cfg = await (await two.call("GET", "/api/config")).json();
    assert.equal(cfg.rules.maSlow, 50);
    assert.ok((await (await two.call("GET", "/api/status")).json()).lastPollAt, "last check time is kept");
    cfg = await (await two.call("DELETE", "/api/rules")).json();
    assert.deepEqual(cfg.rules, cfg.defaults);
  });

  test(name("a signal switched off sends nothing, and switching it on does not replay it"), async (t) => {
    const prices = { TEST: down };
    const env = await boot(await backend.fresh(), prices);
    t.after(() => env.app.stop());
    await env.call("POST", "/api/ntfy");
    await env.app.pollOnce();
    await env.call("PUT", "/api/rules", { enabled: { MA_UP: false, STOCH_OVER: false, HIGH_52W: false } });
    prices.TEST = reversal;
    assert.equal((await env.app.pollOnce()).alerts, 0);
    await env.call("PUT", "/api/rules", { enabled: { MA_UP: true, STOCH_OVER: true, HIGH_52W: true } });
    assert.equal((await env.app.pollOnce()).alerts, 0);
    prices.TEST = [...reversal, ...Array.from({ length: 30 }, (_, i) => 160 - i * 5)];
    assert.equal((await env.app.pollOnce()).alerts, 1, "the next real change is still caught");
    assert.equal(env.sent.length, 1);
  });

  test(name("phone alerts can be turned on, tested and turned off in the dashboard"), async (t) => {
    const env = await boot(await backend.fresh(), { TEST: down });
    t.after(() => env.app.stop());
    assert.equal((await env.call("POST", "/api/test-push")).status, 400, "nothing is set up yet");
    assert.equal((await env.call("POST", "/api/ntfy", undefined, "x".repeat(24))).status, 401);
    const { ntfy } = await (await env.call("POST", "/api/ntfy")).json();
    assert.match(ntfy.topic, /^signals-[a-z2-9]{12}$/);
    await env.app.reload();
    assert.equal((await (await env.call("POST", "/api/ntfy")).json()).ntfy.topic, ntfy.topic, "turning it on twice keeps the topic");
    assert.equal((await env.call("POST", "/api/test-push")).status, 200);
    assert.equal(env.sent.at(-1).topic, ntfy.topic);
    env.sent.fail = "ntfy returned HTTP 500";
    const failed = await env.call("POST", "/api/test-push");
    assert.equal(failed.status, 502);
    assert.match((await failed.json()).error, /not sent: ntfy returned HTTP 500/);
    assert.equal((await (await env.call("DELETE", "/api/ntfy")).json()).ntfy.topic, "");
  });

  test(name("generated push keys are created once"), async () => {
    const s = await backend.fresh();
    await s.init();
    const [a, b] = await Promise.all([pushKeys(s), pushKeys(s)]);
    assert.ok(a.publicKey && a.privateKey);
    assert.deepEqual(a, b);
    assert.deepEqual(await pushKeys(s), a);
    await s.close();
  });
}

test("on Vercel the app refuses to run without a password and a database", async () => {
  await assert.rejects(openApp({}), (e) => e instanceof SetupError && /DATABASE_URL and ADMIN_TOKEN/.test(e.message));
  await assert.rejects(openApp({ DATABASE_URL: "postgres://x/y" }), (e) => e instanceof SetupError && /ADMIN_TOKEN/.test(e.message));
});
