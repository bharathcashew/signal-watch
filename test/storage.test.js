import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { LOCK_BUSY } from "../src/storage/index.js";
import { backends, PG_URL, resetDb, quiet } from "./helpers.js";
import { PostgresStorage } from "../src/storage/postgres.js";

for (const backend of backends()) {
  const name = (s) => `[${backend.name}] ${s}`;

  test(name("watchlist: null until saved, order kept, empty is not 'never saved'"), async () => {
    const s = await backend.fresh();
    await s.init();
    assert.equal(await s.loadWatchlist(), null);
    await s.saveWatchlist(["NVDA", "BTC-USD", "AAPL"]);
    assert.deepEqual(await s.loadWatchlist(), ["NVDA", "BTC-USD", "AAPL"]);
    await s.saveWatchlist([]);
    assert.deepEqual(await s.loadWatchlist(), []);
    await s.close();
  });

  test(name("subscriptions: replace, update and remove"), async () => {
    const s = await backend.fresh();
    await s.init();
    const a = { endpoint: "https://push.test/a", keys: { p256dh: "k1", auth: "a1" } };
    const b = { endpoint: "https://push.test/b", keys: { p256dh: "k2", auth: "a2" } };
    await s.saveSubscriptions([a, b]);
    assert.equal((await s.loadSubscriptions()).length, 2);
    await s.saveSubscriptions([{ ...a, keys: { p256dh: "new", auth: "a1" } }]);
    const left = await s.loadSubscriptions();
    assert.equal(left.length, 1);
    assert.equal(left[0].keys.p256dh, "new");
    await s.saveSubscriptions([]);
    assert.deepEqual(await s.loadSubscriptions(), []);
    await s.close();
  });

  test(name("state: symbol data round-trips, cooldowns are numbers, pruning works"), async () => {
    const s = await backend.fresh();
    await s.init();
    const data = {
      name: "NVIDIA Corporation",
      signals: { hi: "high", lo: "none", stoch: "over", ma: null },
      snapshot: { price: 182.51, k: 84.25, fast: 180.1, slow: 171.9, hi52: 190, lo52: 90 },
      error: null,
    };
    await s.saveSymbolState("NVDA", data);
    await s.saveSymbolState("AAPL", { ...data, name: "Apple" });
    await s.setCooldown("NVDA:HIGH_52W", 1_700_000_000_000);
    await s.setCooldown("AAPL:MA_UP", 1_800_000_000_000);

    let state = await s.loadState();
    assert.deepEqual(state.symbols.NVDA, data);
    assert.equal(typeof state.cooldowns["NVDA:HIGH_52W"], "number");
    assert.equal(state.cooldowns["NVDA:HIGH_52W"], 1_700_000_000_000);

    await s.saveSymbolState("NVDA", { ...data, name: "Changed" }); // upsert
    await s.deleteSymbolState("AAPL");
    await s.pruneCooldowns(1_750_000_000_000);
    state = await s.loadState();
    assert.deepEqual(Object.keys(state.symbols), ["NVDA"]);
    assert.equal(state.symbols.NVDA.name, "Changed");
    assert.deepEqual(Object.keys(state.cooldowns), ["AAPL:MA_UP"]);
    await s.close();
  });

  test(name("alerts: newest first, limit respected, same id twice is stored once"), async () => {
    const s = await backend.fresh();
    await s.init();
    for (let i = 0; i < 5; i++) {
      await s.addAlert({
        id: `id-${i}`,
        time: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
        symbol: "NVDA",
        events: [{ id: "MA_UP", label: "x", detail: "y", dir: "up" }],
        price: 100 + i,
      });
    }
    await s.addAlert({ id: "id-4", time: new Date(Date.UTC(2026, 0, 1, 0, 4)).toISOString(), symbol: "NVDA", events: [], price: 1 });
    const all = await s.loadAlerts(100);
    assert.deepEqual(all.map((a) => a.id), ["id-4", "id-3", "id-2", "id-1", "id-0"]);
    assert.equal(all[0].price, 104, "the duplicate must not overwrite the original");
    assert.equal((await s.loadAlerts(2)).length, 2);
    await s.close();
  });

  test(name("data survives a restart"), async () => {
    const first = await backend.fresh();
    await first.init();
    await first.saveWatchlist(["SPY", "QQQ"]);
    await first.saveSubscriptions([{ endpoint: "https://push.test/a", keys: { p256dh: "k", auth: "a" } }]);
    await first.saveSymbolState("SPY", { signals: { ma: "above" } });
    await first.setCooldown("SPY:MA_UP", 123456789);
    await first.addAlert({ id: "1", time: new Date().toISOString(), symbol: "SPY", events: [], price: 1 });
    await first.close();

    const second = await backend.again();
    await second.init();
    assert.deepEqual(await second.loadWatchlist(), ["SPY", "QQQ"]);
    assert.equal((await second.loadSubscriptions()).length, 1);
    const state = await second.loadState();
    assert.equal(state.symbols.SPY.signals.ma, "above");
    assert.equal(state.cooldowns["SPY:MA_UP"], 123456789);
    assert.equal((await second.loadAlerts()).length, 1);
    await second.close();
  });

  test(name("withPollLock runs the function and returns its value"), async () => {
    const s = await backend.fresh();
    await s.init();
    assert.equal(await s.withPollLock(async () => "done"), "done");
    await s.close();
  });
}

// ---- Postgres only ----------------------------------------------------------

const pgTest = PG_URL ? test : test.skip;

pgTest("[postgres] the poll lock keeps a second instance out, then frees up", async () => {
  await resetDb();
  const a = new PostgresStorage({ url: PG_URL, log: quiet });
  const b = new PostgresStorage({ url: PG_URL, log: quiet });
  await a.init();
  await b.init();
  const result = await a.withPollLock(async () => {
    assert.equal(await b.withPollLock(async () => "should not run"), LOCK_BUSY);
    return "a-ran";
  });
  assert.equal(result, "a-ran");
  assert.equal(await b.withPollLock(async () => "b-ran"), "b-ran", "lock must be released afterwards");
  await a.close();
  await b.close();
});

pgTest("[postgres] the lock is released even if the polling function throws", async () => {
  await resetDb();
  const a = new PostgresStorage({ url: PG_URL, log: quiet });
  await a.init();
  await assert.rejects(a.withPollLock(async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await a.withPollLock(async () => "ok"), "ok");
  await a.close();
});

pgTest("[postgres] migrations are idempotent, even when two instances start at once", async () => {
  await resetDb();
  const a = new PostgresStorage({ url: PG_URL, log: quiet });
  const b = new PostgresStorage({ url: PG_URL, log: quiet });
  await Promise.all([a.init(), b.init()]);
  await a.init(); // and again
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  const version = await client.query("select value from meta where key = 'schema_version'");
  const tables = await client.query("select table_name from information_schema.tables where table_schema = 'public' order by 1");
  await client.end();
  assert.equal(version.rows[0].value, "1");
  assert.deepEqual(tables.rows.map((r) => r.table_name), ["alerts", "cooldowns", "meta", "subscriptions", "symbol_state", "watchlist"]);
  await a.close();
  await b.close();
});

pgTest("[postgres] only the newest 500 alerts are kept", async () => {
  await resetDb();
  const s = new PostgresStorage({ url: PG_URL, log: quiet });
  await s.init();
  for (let i = 0; i < 505; i++) {
    await s.addAlert({ id: `a-${String(i).padStart(4, "0")}`, time: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(), symbol: "X", events: [], price: i });
  }
  const all = await s.loadAlerts(1000);
  assert.equal(all.length, 500);
  assert.equal(all[0].id, "a-0504");
  assert.equal(all.at(-1).id, "a-0005");
  await s.close();
});

pgTest("[postgres] an unreachable database fails with a clear message", async () => {
  const s = new PostgresStorage({ url: "postgresql://postgres@127.0.0.1:1/nope", log: quiet });
  s.pool.options.connectionTimeoutMillis = 300;
  // Shorten the retry wait so the test is quick.
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(ms, 5), ...args);
  try {
    await assert.rejects(s.init(), /could not connect to the database/);
  } finally {
    global.setTimeout = realSetTimeout;
    await s.close().catch(() => {});
  }
});
