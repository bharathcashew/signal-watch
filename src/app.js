import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { evaluate, filterCooldown } from "./signals.js";
import { LOCK_BUSY } from "./storage/index.js";
import { applyRules, defaultRules, mergeRules, normalizeSymbol, RULE_LIMITS } from "./config.js";
import { buildPayload } from "./notify.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_WATCHLIST = 50;
const MAX_SUBSCRIBERS = 20;
const MAX_BODY_BYTES = 16 * 1024;
const FETCH_GAP_MS = 300;

const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/sw.js": ["sw.js", "text/javascript; charset=utf-8"],
};

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Knowing the topic name is all it takes to read the alerts, so it must be unguessable,
// but it is also typed into a phone: 12 characters with no look-alikes, about 59 bits.
function newTopic() {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  return "signals-" + Array.from({ length: 12 }, () => letters[crypto.randomInt(letters.length)]).join("");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createApp({
  config,
  fetchDaily,
  notifier,
  storage,
  log = console,
  publicDir = path.join(here, "../public"),
  now = () => Date.now(),
}) {
  // In-memory working copy. The storage backend is the source of truth and is
  // written to on every change, so a restart or redeploy loses nothing.
  let watchlist = [];
  let subscriptions = [];
  let state = { symbols: {}, cooldowns: {} };
  let alerts = [];
  const defaults = defaultRules(config);
  let ntfyTopic = config.ntfy.topic; // the NTFY_TOPIC setting wins, otherwise it is created in the dashboard
  let rules = defaults; // edited in the dashboard, saved in storage

  let polling = false;
  let lastPollAt = null;
  let timer = null;
  let server = null;

  async function reload() {
    try {
      rules = mergeRules(defaults, (await storage.loadValue("rules")) ?? {});
    } catch (err) {
      log.warn(`[rules] saved settings are not valid, using the defaults: ${err.message}`);
      rules = defaults;
    }
    lastPollAt = await storage.loadValue("lastPollAt");
    ntfyTopic = config.ntfy.topic || (await storage.loadValue("ntfyTopic")) || "";
    const stored = await storage.loadWatchlist();
    if (stored === null) {
      // First run: the WATCHLIST setting only seeds the list. After that the saved list wins.
      watchlist = config.watchlistSeed.slice();
      await storage.saveWatchlist(watchlist);
    } else {
      watchlist = stored;
    }
    subscriptions = await storage.loadSubscriptions();
    state = await storage.loadState();
    for (const symbol of Object.keys(state.symbols)) {
      if (!watchlist.includes(symbol)) {
        delete state.symbols[symbol];
        await storage.deleteSymbolState(symbol);
      }
    }
    alerts = await storage.loadAlerts(100);
  }

  // ---- checking and alerting ------------------------------------------------

  async function checkSymbol(symbol) {
    const data = await fetchDaily(symbol);
    const prev = state.symbols[symbol]?.signals ?? {};
    const result = evaluate(data, prev, applyRules(config, rules));
    state.symbols[symbol] = {
      name: data.name,
      signals: result.state,
      snapshot: { ...result.snapshot, price: data.price ?? result.snapshot.price },
      checkedAt: new Date(now()).toISOString(),
      error: null,
    };
    return { ...result, name: data.name };
  }

  /** Sends to every channel. Returns the reason if the phone alert failed. */
  async function deliver(alert) {
    const payload = buildPayload(alert);
    if (notifier.webPushEnabled && subscriptions.length) {
      const dead = await notifier.sendWebPush(subscriptions, payload);
      if (dead.length) {
        subscriptions = subscriptions.filter((s) => !dead.includes(s.endpoint));
        await storage.saveSubscriptions(subscriptions);
        log.info(`[push] removed ${dead.length} expired subscription(s)`);
      }
    }
    return ntfyTopic ? notifier.sendNtfy(payload, ntfyTopic) : null;
  }

  async function dispatch(symbol, result) {
    const { fresh, suppressed } = filterCooldown(
      result.events.filter((e) => rules.enabled[e.id]),
      symbol,
      state.cooldowns,
      now(),
      rules.cooldownHours * 3600 * 1000,
    );
    if (suppressed.length) {
      log.info(`[${symbol}] cooldown, not re-sent: ${suppressed.map((e) => e.id).join(", ")}`);
    }
    if (!fresh.length) return null;

    const alert = {
      id: `${now()}-${symbol}`,
      time: new Date(now()).toISOString(),
      symbol,
      name: result.name,
      price: state.symbols[symbol].snapshot.price,
      events: fresh,
      snapshot: state.symbols[symbol].snapshot,
      ai: null,
    };
    alert.ai = await notifier.aiNote(alert);

    // Record everything BEFORE sending, so a crash or a second instance can never send it twice.
    for (const e of fresh) {
      state.cooldowns[`${symbol}:${e.id}`] = now();
      await storage.setCooldown(`${symbol}:${e.id}`, now());
    }
    await storage.saveSymbolState(symbol, state.symbols[symbol]);
    await storage.addAlert(alert);
    alerts = [alert, ...alerts].slice(0, 100);

    log.info(`[${symbol}] ALERT: ${fresh.map((e) => e.label).join(", ")}`);
    await deliver(alert);
    return alert;
  }

  async function runPoll() {
    const summary = { checked: 0, alerts: 0, errors: 0 };
    for (const symbol of watchlist.slice()) {
      if (!watchlist.includes(symbol)) continue; // removed while polling
      try {
        const result = await checkSymbol(symbol);
        summary.checked++;
        if (await dispatch(symbol, result)) summary.alerts++;
      } catch (err) {
        summary.errors++;
        log.warn(`[${symbol}] check failed: ${err.message}`);
        const entry = (state.symbols[symbol] ??= {});
        entry.error = { message: err.message, at: new Date(now()).toISOString() };
      }
      try {
        if (state.symbols[symbol]) await storage.saveSymbolState(symbol, state.symbols[symbol]);
      } catch (err) {
        log.error(`[${symbol}] could not save state: ${err.message}`);
      }
      await sleep(FETCH_GAP_MS);
    }
    // Keep cooldowns for as long as the longest one that can be set.
    const cutoff = now() - RULE_LIMITS.cooldownHours.max * 3600 * 1000;
    for (const [k, t] of Object.entries(state.cooldowns)) if (t < cutoff) delete state.cooldowns[k];
    await storage.pruneCooldowns(cutoff);
    lastPollAt = new Date(now()).toISOString();
    await storage.saveValue("lastPollAt", lastPollAt);
    log.info(`[poll] checked ${summary.checked}, alerts ${summary.alerts}, errors ${summary.errors}`);
    return summary;
  }

  async function pollOnce() {
    if (polling) return { skipped: true };
    polling = true;
    try {
      const out = await storage.withPollLock(async () => {
        // Another instance may have changed things since we last looked.
        if (storage.shared) await reload();
        return runPoll();
      });
      if (out === LOCK_BUSY) {
        log.info("[poll] another instance is polling, skipping this round");
        return { skipped: true, reason: "lock" };
      }
      return out;
    } finally {
      polling = false;
    }
  }

  // ---- http -------------------------------------------------------------------

  function isAuthorized(req) {
    if (!config.adminToken) return true;
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!match) return false;
    const given = Buffer.from(match[1]);
    const wanted = Buffer.from(config.adminToken);
    return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
  }

  function send(res, status, body, headers = {}) {
    const isJson = typeof body !== "string";
    res.writeHead(status, {
      "Content-Type": isJson ? "application/json" : "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      ...headers,
    });
    res.end(isJson ? JSON.stringify(body) : body);
  }

  function readJson(req) {
    const type = req.headers["content-type"] ?? "";
    if (!type.toLowerCase().startsWith("application/json")) {
      return Promise.reject(new HttpError(415, "Content-Type must be application/json"));
    }
    if ("body" in req) {
      // Vercel has already read the request and offers the parsed JSON here.
      try {
        return Promise.resolve(req.body || {});
      } catch {
        return Promise.reject(new HttpError(400, "Invalid JSON"));
      }
    }
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new HttpError(413, "Request body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text ? JSON.parse(text) : {});
        } catch {
          reject(new HttpError(400, "Invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  }

  function statusPayload() {
    return {
      polling,
      lastPollAt,
      pollMinutes: config.pollMinutes,
      subscribers: subscriptions.length,
      channels: {
        webPush: notifier.webPushEnabled,
        ntfy: Boolean(ntfyTopic),
        ai: notifier.aiEnabled,
      },
      watchlist: watchlist.map((symbol) => ({ symbol, ...state.symbols[symbol] })),
      alerts: alerts.slice(0, 50),
    };
  }

  function configPayload() {
    return {
      vapidPublicKey: notifier.webPushEnabled ? config.vapid.publicKey : null,
      ntfy: { topic: ntfyTopic, url: ntfyTopic ? `${config.ntfy.server}/${ntfyTopic}` : null, fixed: Boolean(config.ntfy.topic) },
      rules,
      defaults,
      limits: RULE_LIMITS,
    };
  }

  async function handleApi(req, res, url) {
    if (!isAuthorized(req)) throw new HttpError(401, "Unauthorized");
    const { pathname } = url;
    const method = req.method;

    if (method === "GET" && pathname === "/api/config") return send(res, 200, configPayload());
    if (method === "GET" && pathname === "/api/status") return send(res, 200, statusPayload());

    if (pathname === "/api/ntfy" && (method === "POST" || method === "DELETE")) {
      if (config.ntfy.topic) throw new HttpError(409, "The phone topic is set by NTFY_TOPIC on the server");
      if (method === "DELETE") ntfyTopic = "";
      else if (!ntfyTopic) ntfyTopic = newTopic();
      await storage.saveValue("ntfyTopic", ntfyTopic);
      return send(res, 200, configPayload());
    }

    if (method === "PUT" && pathname === "/api/rules") {
      const body = await readJson(req);
      let next;
      try {
        next = mergeRules(rules, body);
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      await storage.saveValue("rules", next);
      rules = next;
      return send(res, 200, configPayload());
    }

    if (method === "DELETE" && pathname === "/api/rules") {
      await storage.saveValue("rules", {});
      rules = defaults;
      return send(res, 200, configPayload());
    }

    if (method === "POST" && pathname === "/api/watchlist") {
      const body = await readJson(req);
      const symbol = normalizeSymbol(body.symbol);
      if (!symbol) throw new HttpError(400, "That doesn't look like a ticker symbol");
      if (watchlist.includes(symbol)) throw new HttpError(409, `${symbol} is already on the watchlist`);
      if (watchlist.length >= MAX_WATCHLIST) throw new HttpError(400, `Watchlist is limited to ${MAX_WATCHLIST} symbols`);
      try {
        await checkSymbol(symbol); // validates the symbol and records its starting state
      } catch (err) {
        delete state.symbols[symbol];
        throw new HttpError(422, `Couldn't load data for ${symbol}: ${err.message}`);
      }
      watchlist.push(symbol);
      await storage.saveWatchlist(watchlist);
      await storage.saveSymbolState(symbol, state.symbols[symbol]);
      return send(res, 200, { ok: true, symbol });
    }

    if (method === "DELETE" && pathname.startsWith("/api/watchlist/")) {
      const symbol = normalizeSymbol(decodeURIComponent(pathname.slice("/api/watchlist/".length)));
      if (!symbol || !watchlist.includes(symbol)) throw new HttpError(404, "Not on the watchlist");
      watchlist = watchlist.filter((s) => s !== symbol);
      delete state.symbols[symbol];
      await storage.saveWatchlist(watchlist);
      await storage.deleteSymbolState(symbol);
      return send(res, 200, { ok: true });
    }

    if (method === "POST" && pathname === "/api/subscribe") {
      const { subscription: sub } = await readJson(req);
      const valid =
        typeof sub?.endpoint === "string" &&
        sub.endpoint.startsWith("https://") &&
        typeof sub.keys?.p256dh === "string" &&
        typeof sub.keys?.auth === "string";
      if (!valid) throw new HttpError(400, "Invalid push subscription");
      if (!subscriptions.some((s) => s.endpoint === sub.endpoint)) {
        if (subscriptions.length >= MAX_SUBSCRIBERS) throw new HttpError(400, "Subscriber limit reached");
        subscriptions.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
        await storage.saveSubscriptions(subscriptions);
      }
      return send(res, 200, { ok: true, subscribers: subscriptions.length });
    }

    if (method === "POST" && pathname === "/api/unsubscribe") {
      const { endpoint } = await readJson(req);
      subscriptions = subscriptions.filter((s) => s.endpoint !== endpoint);
      await storage.saveSubscriptions(subscriptions);
      return send(res, 200, { ok: true, subscribers: subscriptions.length });
    }

    if (method === "POST" && pathname === "/api/test-push") {
      await readJson(req);
      const canWeb = notifier.webPushEnabled && subscriptions.length > 0;
      if (!canWeb && !ntfyTopic) {
        throw new HttpError(400, "No notification channel is ready. Turn on browser or phone alerts first.");
      }
      const problem = await deliver({
        id: String(now()),
        time: new Date(now()).toISOString(),
        symbol: "TEST",
        price: 0,
        events: [{ id: "TEST", label: "Test notification", detail: "Alerts are working.", dir: "up" }],
        ai: null,
      });
      if (problem) throw new HttpError(502, `The phone alert was not sent: ${problem}`);
      return send(res, 200, { ok: true });
    }

    if (method === "POST" && pathname === "/api/check-now") {
      await readJson(req);
      // Wait for it: a serverless host may freeze the process once the response is sent.
      return send(res, 200, { ok: true, ...(await pollOnce()) });
    }

    throw new HttpError(404, "Not found");
  }

  function serveStatic(res, pathname) {
    const entry = STATIC_FILES[pathname];
    if (!entry) return send(res, 404, "Not found");
    const [file, type] = entry;
    fs.readFile(path.join(publicDir, file), (err, data) => {
      if (err) return send(res, 404, "Not found");
      res.writeHead(200, {
        "Content-Type": type,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": CSP,
        "Cache-Control": file === "sw.js" ? "no-cache" : "no-store",
      });
      res.end(data);
    });
  }

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");

      // For the host's uptime check. Public on purpose and reveals nothing but "up".
      if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
        try {
          await storage.ping();
          return send(res, 200, { ok: true, storage: storage.kind });
        } catch (err) {
          log.error(`[health] storage check failed: ${err.message}`);
          return send(res, 503, { ok: false });
        }
      }

      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
      if (req.method === "GET") return serveStatic(res, url.pathname);
      throw new HttpError(404, "Not found");
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      log.error(`[http] ${err.stack ?? err.message}`);
      return send(res, 500, { error: "Internal error" });
    }
  };

  // ---- lifecycle ----------------------------------------------------------------

  function scheduleNext(delayMs) {
    timer = setTimeout(async () => {
      try {
        await pollOnce();
      } catch (err) {
        log.error(`[poll] ${err.message}`);
      }
      scheduleNext(config.pollMinutes * 60 * 1000);
    }, delayMs);
  }

  async function start({ firstPollDelayMs = 1000 } = {}) {
    await storage.init();
    await reload();
    server = http.createServer(handler);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        scheduleNext(firstPollDelayMs);
        resolve(server.address());
      });
    });
  }

  async function stop() {
    clearTimeout(timer);
    if (server) await new Promise((resolve) => server.close(() => resolve()));
    await storage.close();
  }

  return { start, stop, pollOnce, reload, handler };
}
