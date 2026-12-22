import fs from "node:fs";
import path from "node:path";

const MAX_ALERTS = 100;

// JSON file with atomic writes (temp file, then rename). A corrupt file is
// moved aside instead of crashing the server.
class JsonFile {
  constructor(dir, name, fallback) {
    this.file = path.join(dir, name);
    this.fallback = fallback;
  }
  exists() {
    return fs.existsSync(this.file);
  }
  load() {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") {
        try {
          fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
          console.warn(`[storage] ${path.basename(this.file)} was unreadable and has been moved aside`);
        } catch {
          /* ignore */
        }
      }
      return structuredClone(this.fallback);
    }
  }
  save(value) {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

/**
 * Local-development storage. Needs a persistent disk, so on most hosts use
 * PostgresStorage instead. Same interface, see storage/index.js.
 */
export class FileStorage {
  kind = "files";
  shared = false; // one process owns these files, so there is nothing to re-read

  constructor(dir) {
    this.dir = dir;
  }

  async init() {
    fs.mkdirSync(this.dir, { recursive: true });
    this.files = {
      watchlist: new JsonFile(this.dir, "watchlist.json", []),
      subs: new JsonFile(this.dir, "subscriptions.json", []),
      state: new JsonFile(this.dir, "state.json", { symbols: {}, cooldowns: {} }),
      alerts: new JsonFile(this.dir, "alerts.json", []),
      values: new JsonFile(this.dir, "values.json", {}),
    };
    this.watchlist = this.files.watchlist.exists() ? this.files.watchlist.load() : null;
    this.subs = this.files.subs.load();
    this.state = this.files.state.load();
    this.state.symbols ??= {};
    this.state.cooldowns ??= {};
    this.alerts = this.files.alerts.load();
    this.values = this.files.values.load();
  }

  async close() {}

  async ping() {
    fs.accessSync(this.dir, fs.constants.W_OK);
  }

  async withPollLock(fn) {
    return fn();
  }

  // null means "never saved", so the caller can seed it from the WATCHLIST setting.
  async loadWatchlist() {
    return this.watchlist ? [...this.watchlist] : null;
  }
  async saveWatchlist(list) {
    this.watchlist = [...list];
    this.files.watchlist.save(this.watchlist);
  }

  async loadSubscriptions() {
    return structuredClone(this.subs);
  }
  async saveSubscriptions(list) {
    this.subs = structuredClone(list);
    this.files.subs.save(this.subs);
  }

  async loadState() {
    return structuredClone(this.state);
  }
  async saveSymbolState(symbol, data) {
    this.state.symbols[symbol] = structuredClone(data);
    this.files.state.save(this.state);
  }
  async deleteSymbolState(symbol) {
    delete this.state.symbols[symbol];
    this.files.state.save(this.state);
  }
  async setCooldown(key, ms) {
    this.state.cooldowns[key] = ms;
    this.files.state.save(this.state);
  }
  async pruneCooldowns(cutoffMs) {
    for (const [k, t] of Object.entries(this.state.cooldowns)) if (t < cutoffMs) delete this.state.cooldowns[k];
    this.files.state.save(this.state);
  }

  async loadValue(key) {
    return structuredClone(this.values[key] ?? null);
  }
  async saveValue(key, value) {
    this.values[key] = structuredClone(value);
    this.files.values.save(this.values);
  }
  async saveValueOnce(key, value) {
    if (this.values[key] === undefined) await this.saveValue(key, value);
  }

  async addAlert(alert) {
    if (this.alerts.some((a) => a.id === alert.id)) return; // same id twice is a no-op, like the database
    this.alerts = [structuredClone(alert), ...this.alerts].slice(0, MAX_ALERTS);
    this.files.alerts.save(this.alerts);
  }
  async loadAlerts(limit = MAX_ALERTS) {
    return structuredClone(this.alerts.slice(0, limit));
  }
}
