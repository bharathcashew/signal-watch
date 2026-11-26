import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/app.js";
import { backends, quiet } from "./helpers.js";

const DAY = 86400000;
const T0 = Date.UTC(2025, 0, 1);
const TOKEN = "t".repeat(24);

const mkBars = (closes) =>
  closes.map((c, i) => ({ t: T0 + i * DAY, o: c, h: c * 1.01, l: c * 0.99, c, v: 1 }));

const down = Array.from({ length: 70 }, (_, i) => 150 - i); // long downtrend
const reversal = [...down, ...Array.from({ length: 20 }, (_, i) => 80 + i * 4)]; // sharp bounce

function fakeNotifier() {
  const sent = [];
  return {
    sent,
    webPushEnabled: true,
    ntfyEnabled: false,
    aiEnabled: false,
    aiNote: async () => null,
    sendWebPush: async (subs, payload) => {
      sent.push({ subs, payload });
      return [];
    },
    sendNtfy: async () => true,
  };
}

// Builds a running app over the given storage. `prices` can be reassigned by the test.
async function boot(storage, prices, { fetchGate } = {}) {
  const config = loadConfig({ ADMIN_TOKEN: TOKEN, PORT: "0", HOST: "127.0.0.1", WATCHLIST: "" });
  const notifier = fakeNotifier();
  const fetchDaily = async (symbol) => {
    if (fetchGate) await fetchGate;
    if (!(symbol in prices)) throw new Error("symbol not found");
    return { name: `${symbol} Inc`, bars: mkBars(prices[symbol]), lastBarComplete: true, price: prices[symbol].at(-1) };
  };
  const app = createApp({ config, fetchDaily, notifier, storage, log: quiet });
  const addr = await app.start({ firstPollDelayMs: 3600 * 1000 });
  const base = `http://127.0.0.1:${addr.port}`;
  const call = (p, { method = "GET", body, auth = true, type = "application/json" } = {}) =>
    fetch(base + p, {
      method,
      headers: { ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}), ...(method !== "GET" ? { "Content-Type": type } : {}) },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  return { app, call, base, notifier };
}

const SUB = { endpoint: "https://push.example.test/abc", keys: { p256dh: "k", auth: "a" } };

for (const backend of backends()) {
  const name = (s) => `[${backend.name}] ${s}`;

  test(name("auth, validation and the full alert path"), async (t) => {
    const prices = { TEST: down };
    const env = await boot(await backend.fresh(), prices);
    t.after(() => env.app.stop());

    // The API needs the token. The page itself does not.
    assert.equal((await env.call("/api/status", { auth: false })).status, 401);
    assert.equal((await env.call("/api/status")).status, 200);
    assert.equal((await fetch(`${env.base}/`)).status, 200);

    // Request hygiene.
    assert.equal((await env.call("/api/watchlist", { method: "POST", body: { symbol: "TEST" }, type: "text/plain" })).status, 415);
    assert.equal((await env.call("/api/watchlist", { method: "POST", body: { symbol: "bad symbol!" } })).status, 400);
    assert.equal((await env.call("/api/watchlist", { method: "POST", body: { symbol: "NOPE" } })).status, 422);

    // Adding a symbol seeds its state without alerting.
    assert.equal((await env.call("/api/watchlist", { method: "POST", body: { symbol: "test" } })).status, 200);
    assert.equal((await env.call("/api/watchlist", { method: "POST", body: { symbol: "TEST" } })).status, 409);

    assert.equal((await env.call("/api/subscribe", { method: "POST", body: { subscription: { endpoint: "http://insecure", keys: {} } } })).status, 400);
    assert.equal((await env.call("/api/subscribe", { method: "POST", body: { subscription: SUB } })).status, 200);

    await env.app.pollOnce();
    assert.equal(env.notifier.sent.length, 0, "no alert before anything changes");

    prices.TEST = reversal;
    const summary = await env.app.pollOnce();
    assert.equal(summary.alerts, 1);
    assert.equal(env.notifier.sent.length, 1);
    assert.match(env.notifier.sent[0].payload.title, /^TEST:/);

    const status = await (await env.call("/api/status")).json();
    assert.equal(status.alerts.length, 1);
    assert.ok(status.alerts[0].events.some((e) => e.id === "MA_UP"));

    await env.app.pollOnce();
    assert.equal(env.notifier.sent.length, 1, "same data again must not alert twice");

    assert.equal((await env.call("/api/watchlist/TEST", { method: "DELETE" })).status, 200);
    assert.equal((await (await env.call("/api/status")).json()).watchlist.length, 0);
  });

  test(name("a redeploy keeps the watchlist, subscribers, alert history and signal state"), async (t) => {
    const prices = { TEST: down };
    const first = await backend.fresh();
    const one = await boot(first, prices);
    await one.call("/api/watchlist", { method: "POST", body: { symbol: "TEST" } });
    await one.call("/api/subscribe", { method: "POST", body: { subscription: SUB } });
    await one.app.pollOnce();
    prices.TEST = reversal;
    await one.app.pollOnce();
    assert.equal(one.notifier.sent.length, 1);
    await one.app.stop(); // the old instance goes away

    // A brand new process over the same storage.
    const two = await boot(await backend.again(), prices);
    t.after(() => two.app.stop());
    const status = await (await two.call("/api/status")).json();
    assert.deepEqual(status.watchlist.map((w) => w.symbol), ["TEST"]);
    assert.equal(status.subscribers, 1);
    assert.equal(status.alerts.length, 1, "alert history survives");
    assert.equal(status.watchlist[0].signals.ma, "above", "signal state survives");

    await two.app.pollOnce();
    assert.equal(two.notifier.sent.length, 0, "the already-alerted cross must not fire again after a restart");

    // And a real change after the restart is still caught.
    prices.TEST = [...reversal, ...Array.from({ length: 30 }, (_, i) => 160 - i * 5)];
    await two.app.pollOnce();
    assert.equal(two.notifier.sent.length, 1);
    assert.ok(two.notifier.sent[0].payload.body.includes("crossed below"));
  });
}

test("health check and static file whitelist", async (t) => {
  const env = await boot(await backends()[0].fresh(), {});
  t.after(() => env.app.stop());
  const health = await fetch(`${env.base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, storage: "files" });
  assert.equal((await fetch(`${env.base}/sw.js`)).status, 200);
  assert.equal((await fetch(`${env.base}/../package.json`)).status, 404);
  assert.equal((await fetch(`${env.base}/%2e%2e/package.json`)).status, 404);
  assert.equal((await fetch(`${env.base}/.env`)).status, 404);
});

const postgres = backends().find((b) => b.name === "postgres");
const pgTest = postgres ? test : test.skip;

pgTest("[postgres] health check reports 503 when the database goes away", async () => {
  const storage = await postgres.fresh();
  const env = await boot(storage, {});
  assert.equal((await fetch(`${env.base}/healthz`)).status, 200);
  await storage.pool.end(); // simulate the connection pool dying
  assert.equal((await fetch(`${env.base}/healthz`)).status, 503);
  await env.app.stop().catch(() => {});
});

pgTest("[postgres] two overlapping instances send an alert exactly once", async (t) => {
  const prices = { TEST: down };
  const b = await boot(await postgres.fresh(), prices);

  // This instance's data fetch is held open, so once it starts polling it sits inside the poll, holding the lock.
  let release;
  const gate = new Promise((r) => (release = r));
  const slow = await boot(await postgres.again(), prices, { fetchGate: gate });
  let slowPoll = null;
  t.after(async () => {
    release(); // never leave a poll hanging, even when an assertion above failed
    if (slowPoll) await slowPoll.catch(() => {});
    await slow.app.stop();
    await b.app.stop();
  });

  // Set up through B. It records the starting state without alerting.
  assert.equal((await b.call("/api/watchlist", { method: "POST", body: { symbol: "TEST" } })).status, 200);
  assert.equal((await b.call("/api/subscribe", { method: "POST", body: { subscription: SUB } })).status, 200);
  await b.app.pollOnce();

  prices.TEST = reversal; // the market moves
  slowPoll = slow.app.pollOnce(); // re-reads the shared data, takes the lock, then waits on the gate
  await new Promise((r) => setTimeout(r, 600));

  assert.deepEqual(await b.app.pollOnce(), { skipped: true, reason: "lock" });
  assert.equal(b.notifier.sent.length, 0);

  release();
  const result = await slowPoll;
  assert.equal(result.alerts, 1);
  assert.equal(slow.notifier.sent.length, 1);

  // Now B gets its turn. It re-reads the shared state, sees the alert already went out, and stays quiet.
  const later = await b.app.pollOnce();
  assert.equal(later.alerts, 0);
  assert.equal(b.notifier.sent.length, 0);
});
