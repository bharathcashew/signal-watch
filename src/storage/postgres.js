import pg from "pg";
import { LOCK_BUSY } from "./index.js";

const { Pool } = pg;
const KEEP_ALERTS = 500;
const POLL_LOCK_NAME = "signal-watch:poller";
const MIGRATE_LOCK_NAME = "signal-watch:migrate";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Each entry runs once, in order, and is recorded in meta.schema_version.
// To change the schema later, append a new entry. Never edit an old one.
const MIGRATIONS = [
  {
    version: 1,
    sql: `
      create table watchlist (
        symbol    text primary key,
        position  integer not null,
        added_at  timestamptz not null default now()
      );
      create table subscriptions (
        endpoint    text primary key,
        p256dh      text not null,
        auth        text not null,
        created_at  timestamptz not null default now()
      );
      create table symbol_state (
        symbol      text primary key,
        data        jsonb not null,
        updated_at  timestamptz not null default now()
      );
      create table cooldowns (
        key      text primary key,
        sent_at  bigint not null
      );
      create table alerts (
        id          text primary key,
        created_at  timestamptz not null,
        symbol      text not null,
        data        jsonb not null
      );
      create index alerts_created_idx on alerts (created_at desc, id desc);
    `,
  },
];

/**
 * Postgres storage. Works with any provider (Neon, Supabase, Railway, Render,
 * RDS, a container). Tables are created automatically on first start.
 */
export class PostgresStorage {
  kind = "postgres";
  shared = true; // another process may change the data, so re-read before each poll

  constructor({ url, ssl = "", log = console }) {
    this.log = log;
    const options = {
      connectionString: url,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      // Enforced by the client. A server-side statement_timeout is rejected by connection poolers.
      query_timeout: 20000,
    };
    // Only override SSL when asked. Otherwise the connection string decides (sslmode=...).
    if (ssl === "true") options.ssl = true;
    else if (ssl === "no-verify") options.ssl = { rejectUnauthorized: false };
    else if (ssl === "false") options.ssl = false;
    this.pool = new Pool(options);
    // Idle connections can be dropped by the provider. Without this handler that crashes the process.
    this.pool.on("error", (err) => this.log.warn(`[db] idle connection error: ${err.message}`));
  }

  async init() {
    // The database may still be starting when the app boots, so retry for a while.
    const attempts = 6;
    for (let i = 1; ; i++) {
      try {
        await this.pool.query("select 1");
        break;
      } catch (err) {
        if (i === attempts) throw new Error(`could not connect to the database: ${err.message}`);
        this.log.warn(`[db] connection failed (${err.message}), retrying (${i}/${attempts - 1})`);
        await sleep(i * 1500);
      }
    }
    await this.migrate();
  }

  async close() {
    await this.pool.end();
  }

  async ping() {
    await this.pool.query("select 1");
  }

  async tx(fn) {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async migrate() {
    await this.tx(async (c) => {
      // Two instances starting together must not run the same migration twice.
      await c.query("select pg_advisory_xact_lock(hashtext($1))", [MIGRATE_LOCK_NAME]);
      await c.query("create table if not exists meta (key text primary key, value text not null)");
      const row = await c.query("select value from meta where key = 'schema_version'");
      const current = row.rowCount ? Number(row.rows[0].value) : 0;
      for (const m of MIGRATIONS.filter((m) => m.version > current)) {
        await c.query(m.sql);
        await c.query(
          "insert into meta (key, value) values ('schema_version', $1) on conflict (key) do update set value = excluded.value",
          [String(m.version)],
        );
        this.log.info(`[db] applied migration ${m.version}`);
      }
    });
  }

  /**
   * Run `fn` only if no other instance is polling. During a rolling deploy the
   * old and new instance briefly overlap, and this stops both from alerting.
   * The lock belongs to an open transaction, so it is released automatically if
   * the connection (or the instance) dies, and it also works through a
   * transaction-mode pooler such as Neon's, where session locks do not.
   */
  async withPollLock(fn) {
    const client = await this.pool.connect();
    let broken = false;
    const onError = () => (broken = true); // the connection dropped while we were polling
    client.on("error", onError);
    try {
      await client.query("begin");
      const { rows } = await client.query("select pg_try_advisory_xact_lock(hashtext($1)) as ok", [POLL_LOCK_NAME]);
      return rows[0].ok ? await fn() : LOCK_BUSY;
    } finally {
      await client.query("rollback").catch(() => (broken = true)); // nothing to save, this only frees the lock
      client.off("error", onError);
      client.release(broken);
    }
  }

  async loadWatchlist() {
    const seeded = await this.pool.query("select 1 from meta where key = 'watchlist_seeded'");
    if (!seeded.rowCount) return null;
    const { rows } = await this.pool.query("select symbol from watchlist order by position");
    return rows.map((r) => r.symbol);
  }

  async saveWatchlist(list) {
    await this.tx(async (c) => {
      await c.query("delete from watchlist");
      if (list.length) {
        await c.query(
          "insert into watchlist (symbol, position) select s, i::int from unnest($1::text[]) with ordinality as t(s, i)",
          [list],
        );
      }
      await c.query("insert into meta (key, value) values ('watchlist_seeded', '1') on conflict (key) do nothing");
    });
  }

  async loadSubscriptions() {
    const { rows } = await this.pool.query("select endpoint, p256dh, auth from subscriptions order by created_at, endpoint");
    return rows.map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
  }

  async saveSubscriptions(list) {
    await this.tx(async (c) => {
      await c.query("delete from subscriptions where endpoint <> all($1::text[])", [list.map((s) => s.endpoint)]);
      for (const s of list) {
        await c.query(
          `insert into subscriptions (endpoint, p256dh, auth) values ($1, $2, $3)
           on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth`,
          [s.endpoint, s.keys.p256dh, s.keys.auth],
        );
      }
    });
  }

  async loadState() {
    const [symbols, cooldowns] = await Promise.all([
      this.pool.query("select symbol, data from symbol_state"),
      this.pool.query("select key, sent_at from cooldowns"),
    ]);
    return {
      symbols: Object.fromEntries(symbols.rows.map((r) => [r.symbol, r.data])),
      cooldowns: Object.fromEntries(cooldowns.rows.map((r) => [r.key, Number(r.sent_at)])), // bigint arrives as a string
    };
  }

  async saveSymbolState(symbol, data) {
    await this.pool.query(
      `insert into symbol_state (symbol, data) values ($1, $2::jsonb)
       on conflict (symbol) do update set data = excluded.data, updated_at = now()`,
      [symbol, JSON.stringify(data)],
    );
  }

  async deleteSymbolState(symbol) {
    await this.pool.query("delete from symbol_state where symbol = $1", [symbol]);
  }

  async setCooldown(key, ms) {
    await this.pool.query(
      `insert into cooldowns (key, sent_at) values ($1, $2)
       on conflict (key) do update set sent_at = excluded.sent_at`,
      [key, Math.round(ms)],
    );
  }

  async pruneCooldowns(cutoffMs) {
    await this.pool.query("delete from cooldowns where sent_at < $1", [Math.round(cutoffMs)]);
  }

  async loadValue(key) {
    const { rows } = await this.pool.query("select value from meta where key = $1", [`app:${key}`]);
    return rows.length ? JSON.parse(rows[0].value) : null;
  }

  async saveValue(key, value) {
    await this.pool.query(
      "insert into meta (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value",
      [`app:${key}`, JSON.stringify(value)],
    );
  }

  async saveValueOnce(key, value) {
    await this.pool.query("insert into meta (key, value) values ($1, $2) on conflict (key) do nothing", [
      `app:${key}`,
      JSON.stringify(value),
    ]);
  }

  async addAlert(alert) {
    await this.tx(async (c) => {
      await c.query(
        "insert into alerts (id, created_at, symbol, data) values ($1, $2, $3, $4::jsonb) on conflict (id) do nothing",
        [alert.id, alert.time, alert.symbol, JSON.stringify(alert)],
      );
      await c.query(
        "delete from alerts where id in (select id from alerts order by created_at desc, id desc offset $1)",
        [KEEP_ALERTS],
      );
    });
  }

  async loadAlerts(limit = 100) {
    const { rows } = await this.pool.query("select data from alerts order by created_at desc, id desc limit $1", [limit]);
    return rows.map((r) => r.data);
  }
}
