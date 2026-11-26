import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { evaluate, filterCooldown } from "../src/signals.js";
import { sma } from "../src/indicators.js";
import { parseYahoo } from "../src/data.js";

const cfg = loadConfig({});
const DAY = 86400000;
const T0 = Date.UTC(2025, 0, 1);

function bar(i, c, spread = 0.01) {
  return { t: T0 + i * DAY, o: c, h: c * (1 + spread), l: c * (1 - spread), c, v: 1000 };
}
const barsFrom = (closes) => closes.map((c, i) => bar(i, c));
const data = (bars, lastBarComplete = true) => ({ bars, lastBarComplete });

test("MA cross fires exactly where an independent brute-force check says it should", () => {
  // Fall, rise, fall again: two real crossovers.
  const closes = [
    ...Array.from({ length: 50 }, (_, i) => 100 - i * 0.6),
    ...Array.from({ length: 50 }, (_, i) => 70 + i * 0.9),
    ...Array.from({ length: 40 }, (_, i) => 115 - i * 1.1),
  ];

  const fast = sma(closes, cfg.ma.fast);
  const slow = sma(closes, cfg.ma.slow);
  const expected = [];
  let side = null;
  for (let i = 0; i < closes.length; i++) {
    if (fast[i] == null || slow[i] == null) continue;
    const now = fast[i] > slow[i] ? "above" : "below";
    if (side && now !== side) expected.push({ i, id: now === "above" ? "MA_UP" : "MA_DOWN" });
    side = now;
  }
  assert.ok(expected.length >= 2, "test data should contain at least two crossovers");

  const start = 40; // enough history to begin
  let prev = {};
  const got = [];
  for (let n = start; n <= closes.length; n++) {
    const res = evaluate(data(barsFrom(closes.slice(0, n))), prev, cfg);
    for (const e of res.events) if (e.id.startsWith("MA_")) got.push({ i: n - 1, id: e.id });
    prev = res.state;
  }
  assert.deepEqual(got, expected.filter((e) => e.i >= start));
});

test("first sighting records state without firing", () => {
  const closes = Array.from({ length: 80 }, (_, i) => 100 + i);
  const res = evaluate(data(barsFrom(closes)), {}, cfg);
  assert.deepEqual(res.events, []);
  assert.equal(res.state.ma, "above");
});

test("52-week high fires once, then stays quiet while price stays at highs", () => {
  const flat = Array.from({ length: 300 }, () => 100);
  const first = evaluate(data(barsFrom(flat)), {}, cfg);
  assert.equal(first.state.hi, "none");

  const withBreakout = [...flat, 106];
  const second = evaluate(data(barsFrom(withBreakout)), first.state, cfg);
  assert.deepEqual(second.events.map((e) => e.id), ["HIGH_52W"]);

  // Same bars checked again: no repeat.
  const third = evaluate(data(barsFrom(withBreakout)), second.state, cfg);
  assert.deepEqual(third.events, []);
});

test("52-week low fires on a breakdown", () => {
  const flat = Array.from({ length: 300 }, () => 100);
  const first = evaluate(data(barsFrom(flat)), {}, cfg);
  const res = evaluate(data(barsFrom([...flat, 90])), first.state, cfg);
  assert.ok(res.events.some((e) => e.id === "LOW_52W"));
});

test("52-week range only looks back the configured number of days", () => {
  // An old spike more than 252 bars ago must not count as the 52-week high.
  const closes = [200, ...Array.from({ length: 300 }, () => 100)];
  const res = evaluate(data(barsFrom(closes)), {}, cfg);
  assert.ok(res.snapshot.hi52 < 150);
});

test("stochastic crossing 80 fires STOCH_OVER, crossing 20 fires STOCH_UNDER", () => {
  // Oscillating price so %K swings through both zones.
  const closes = Array.from({ length: 160 }, (_, i) => 100 + 12 * Math.sin(i / 4));
  let prev = {};
  const seen = new Set();
  for (let n = 40; n <= closes.length; n++) {
    const res = evaluate(data(barsFrom(closes.slice(0, n))), prev, cfg);
    for (const e of res.events) seen.add(e.id);
    prev = res.state;
  }
  assert.ok(seen.has("STOCH_OVER"));
  assert.ok(seen.has("STOCH_UNDER"));
});

test("closed-bar mode ignores an in-progress bar, live mode uses it", () => {
  const uptrend = Array.from({ length: 60 }, (_, i) => 100 + i);
  const crash = [...uptrend, 1]; // today's partial bar collapses
  const closedCfg = loadConfig({ SIGNAL_BARS: "closed" });
  const liveCfg = loadConfig({ SIGNAL_BARS: "live" });

  const closedRes = evaluate(data(barsFrom(crash), false), { ma: "above" }, closedCfg);
  assert.equal(closedRes.state.ma, "above");
  assert.deepEqual(closedRes.events.filter((e) => e.id.startsWith("MA_")), []);

  const liveRes = evaluate(data(barsFrom(crash), false), { ma: "above" }, liveCfg);
  assert.equal(liveRes.state.ma, "below");
  assert.ok(liveRes.events.some((e) => e.id === "MA_DOWN"));
});

test("too little history is reported, not guessed at", () => {
  assert.throws(() => evaluate(data(barsFrom([1, 2, 3])), {}, cfg), /not enough price history/);
});

test("cooldown suppresses repeats of the same signal only", () => {
  const events = [{ id: "MA_UP" }, { id: "HIGH_52W" }];
  const lastSent = { "AAPL:MA_UP": 1000 };
  const hour = 3600 * 1000;
  const within = filterCooldown(events, "AAPL", lastSent, 1000 + 5 * hour, 20 * hour);
  assert.deepEqual(within.fresh.map((e) => e.id), ["HIGH_52W"]);
  assert.deepEqual(within.suppressed.map((e) => e.id), ["MA_UP"]);
  const after = filterCooldown(events, "AAPL", lastSent, 1000 + 21 * hour, 20 * hour);
  assert.equal(after.fresh.length, 2);
  const other = filterCooldown(events, "MSFT", lastSent, 1000 + 5 * hour, 20 * hour);
  assert.equal(other.fresh.length, 2);
});

test("config rejects nonsense", () => {
  assert.throws(() => loadConfig({ MA_FAST: "30", MA_SLOW: "20" }), /MA_FAST must be smaller/);
  assert.throws(() => loadConfig({ STOCH_LOWER: "90" }), /STOCH_LOWER/);
  assert.throws(() => loadConfig({ WATCHLIST: "AAPL,bad symbol!" }), /invalid symbol/);
  assert.throws(() => loadConfig({ ADMIN_TOKEN: "short" }), /at least 16/);
  assert.equal(loadConfig({}).host, "127.0.0.1");
  assert.equal(loadConfig({ ADMIN_TOKEN: "x".repeat(20) }).host, "0.0.0.0");
});

// ---- data parsing -------------------------------------------------------------

function yahoo({ timestamps, closes, gmtoffset = -18000, end }) {
  return {
    chart: {
      result: [
        {
          meta: {
            symbol: "TEST",
            longName: "Test Co",
            currency: "USD",
            gmtoffset,
            regularMarketPrice: closes.filter((c) => c != null).at(-1),
            currentTradingPeriod: { regular: { end } },
          },
          timestamp: timestamps,
          indicators: { quote: [{ open: closes, high: closes.map((c) => c && c + 1), low: closes.map((c) => c && c - 1), close: closes, volume: closes.map(() => 1) }] },
        },
      ],
      error: null,
    },
  };
}

test("parseYahoo drops null bars and marks a finished past day as complete", () => {
  const ts = [1735740000, 1735826400, 1735912800]; // three consecutive days
  const parsed = parseYahoo(yahoo({ timestamps: ts, closes: [10, null, 12], end: ts[2] + 23400 }), (ts[2] + 3 * 86400) * 1000);
  assert.equal(parsed.bars.length, 2);
  assert.equal(parsed.lastBarComplete, true);
  assert.equal(parsed.name, "Test Co");
});

test("parseYahoo marks today's bar as in progress until the session ends", () => {
  const ts = [1735740000, 1735826400];
  const end = ts[1] + 23400;
  const during = parseYahoo(yahoo({ timestamps: ts, closes: [10, 11], end }), (ts[1] + 3600) * 1000);
  assert.equal(during.lastBarComplete, false);
  const after = parseYahoo(yahoo({ timestamps: ts, closes: [10, 11], end }), (end + 60) * 1000);
  assert.equal(after.lastBarComplete, true);
});

test("parseYahoo surfaces provider errors", () => {
  assert.throws(() => parseYahoo({ chart: { result: null, error: { description: "No data found" } } }), /No data found/);
});
