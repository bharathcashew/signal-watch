const app = document.getElementById("app");
let token = safeGet("sw_token");
let config = null;
let status = null;
let swReg = null;
let pushSub = null;
let message = { text: "", error: false };
let timer = null;
let draft = null; // unsaved edits in the signal settings

function safeGet(key) {
  try { return localStorage.getItem(key) || ""; } catch { return ""; }
}
function safeSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private mode */ }
}

// Small DOM helper. Text always goes in as text nodes, never as HTML.
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

const fmt = (x) =>
  x == null || !Number.isFinite(x)
    ? "n/a"
    : x.toLocaleString("en-US", { maximumFractionDigits: Math.abs(x) < 1 ? 6 : 2, minimumFractionDigits: Math.abs(x) < 1 ? 0 : 2 });

function ago(iso) {
  if (!iso) return "never";
  const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method !== "GET") headers["Content-Type"] = "application/json";
  const res = await fetch(path, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  if (res.status === 401) {
    renderLogin(token ? "That password was not accepted." : "");
    throw new Error("unauthorized");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function say(text, error = false) {
  message = { text, error };
  const el = document.getElementById("msg");
  if (el) {
    el.textContent = text;
    el.className = "note" + (error ? " err" : "");
  }
}

// ---- web push ----------------------------------------------------------------

function keyToBytes(base64) {
  const pad = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function initPush() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
  try {
    swReg = await navigator.serviceWorker.register("/sw.js");
    pushSub = await swReg.pushManager.getSubscription();
  } catch (err) {
    console.warn("service worker unavailable", err);
  }
}

async function subscribe() {
  try {
    if (!swReg) throw new Error("This browser can't receive push notifications here.");
    if ((await Notification.requestPermission()) !== "granted") {
      throw new Error("Notifications are blocked. Allow them in your browser's site settings.");
    }
    pushSub = await swReg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyToBytes(config.vapidPublicKey),
    }).catch((err) => {
      if (!/push service/i.test(err.message)) throw err;
      // The browser could not register with its own push service, so nothing reached our server.
      throw new Error(
        "Your browser couldn't reach its push service. In Brave, open brave://settings/privacy, turn on " +
          "\"Use Google services for push messaging\" and restart. In other browsers, pause any VPN or ad blocker, or try Chrome or Safari.",
      );
    });
    await api("/api/subscribe", { method: "POST", body: { subscription: pushSub.toJSON() } });
    say("This browser will now get alerts.");
    await refresh();
  } catch (err) {
    say(err.message, true);
  }
}

async function unsubscribe() {
  try {
    const endpoint = pushSub?.endpoint;
    await pushSub?.unsubscribe();
    pushSub = null;
    if (endpoint) await api("/api/unsubscribe", { method: "POST", body: { endpoint } });
    say("Alerts turned off for this browser.");
    await refresh();
  } catch (err) {
    say(err.message, true);
  }
}

async function testPush() {
  try {
    await api("/api/test-push", { method: "POST" });
    say("Test notification sent.");
  } catch (err) {
    say(err.message, true);
  }
}

async function phoneAlerts(on) {
  try {
    config = await api("/api/ntfy", { method: on ? "POST" : "DELETE" });
    say(on ? "Phone alerts are on. Follow the steps to add this topic to your phone." : "Phone alerts turned off.");
    await refresh();
  } catch (err) {
    say(err.message, true);
  }
}

// ---- actions -----------------------------------------------------------------

async function addSymbol(ev) {
  ev.preventDefault();
  const input = ev.target.elements.symbol;
  const btn = ev.target.querySelector("button");
  const symbol = input.value.trim();
  if (!symbol) return;
  btn.disabled = true;
  say(`Checking ${symbol.toUpperCase()}...`);
  try {
    await api("/api/watchlist", { method: "POST", body: { symbol } });
    say(`${symbol.toUpperCase()} added.`);
    await refresh();
  } catch (err) {
    say(err.message, true);
    btn.disabled = false;
  }
}

async function removeSymbol(symbol) {
  try {
    await api(`/api/watchlist/${encodeURIComponent(symbol)}`, { method: "DELETE" });
    say(`${symbol} removed.`);
    await refresh();
  } catch (err) {
    say(err.message, true);
  }
}

async function checkNow() {
  try {
    say("Checking the watchlist...");
    const r = await api("/api/check-now", { method: "POST" });
    say(r.skipped ? "A check is already running." : `Checked ${r.checked} symbols, ${r.alerts} new alerts${r.errors ? `, ${r.errors} errors` : ""}.`);
    await refresh();
  } catch (err) {
    say(err.message, true);
  }
}

// ---- rendering ---------------------------------------------------------------

function renderLogin(problem) {
  clearInterval(timer);
  const input = h("input", { type: "password", placeholder: "Dashboard password", autocomplete: "current-password" });
  const form = h(
    "form",
    {
      class: "card login",
      onsubmit: async (ev) => {
        ev.preventDefault();
        token = input.value.trim();
        safeSet("sw_token", token);
        await start();
      },
    },
    h("h1", {}, "Signal Watch"),
    h("p", { class: "muted" }, "Enter your dashboard password (the ADMIN_TOKEN setting)."),
    input,
    h("button", { class: "primary", type: "submit" }, "Open dashboard"),
    problem && h("p", { class: "note err" }, problem),
  );
  app.replaceChildren(form);
  input.focus();
}

const rangeName = () => (config.rules.highLowDays === 252 ? "52-week" : `${config.rules.highLowDays}-day`);

function rangeCell(s) {
  if (!s || s.hi52 == null) return h("span", { class: "muted" }, "n/a");
  const span = s.hi52 - s.lo52;
  const pos = span > 0 ? Math.min(1, Math.max(0, (s.price - s.lo52) / span)) : 0.5;
  const marker = h("i");
  marker.style.left = `${(pos * 100).toFixed(1)}%`;
  const fromHigh = (s.price / s.hi52 - 1) * 100;
  const fromLow = (s.price / s.lo52 - 1) * 100;
  return h(
    "div",
    {},
    h("div", { class: "range", title: `${rangeName()} range ${fmt(s.lo52)} to ${fmt(s.hi52)}` }, marker),
    h("span", { class: "range-label" }, `${fromHigh.toFixed(1)}% from high, +${fromLow.toFixed(1)}% from low`),
  );
}

function stochCell(row, rules) {
  const s = row.snapshot;
  if (!s || s.k == null) return h("span", { class: "muted" }, "n/a");
  const zone = row.signals?.stoch;
  const chip =
    zone === "over"
      ? h("span", { class: "chip warn" }, `Over ${rules.stochUpper}`)
      : zone === "under"
        ? h("span", { class: "chip warn" }, `Under ${rules.stochLower}`)
        : h("span", { class: "chip" }, "Neutral");
  return h("div", { class: "row" }, h("span", { class: "mono" }, s.k.toFixed(1)), chip);
}

function maCell(row, rules) {
  const s = row.snapshot;
  if (!s || s.fast == null || s.slow == null) return h("span", { class: "muted" }, "n/a");
  const gap = (s.fast / s.slow - 1) * 100;
  const up = row.signals?.ma === "above";
  return h(
    "div",
    { class: "row" },
    h("span", { class: `chip ${up ? "up" : "down"}` }, `${rules.maFast} ${up ? "above" : "below"} ${rules.maSlow}`),
    h("span", { class: "muted mono" }, `${gap >= 0 ? "+" : ""}${gap.toFixed(2)}%`),
  );
}

function watchlistCard() {
  const rules = config.rules;
  const rows = status.watchlist.map((row) =>
    h(
      "tr",
      {},
      h("td", { class: "sym" }, h("b", {}, row.symbol), row.name && h("small", {}, row.name)),
      h("td", { class: "mono" }, row.snapshot ? fmt(row.snapshot.price) : "n/a"),
      h("td", {}, rangeCell(row.snapshot)),
      h("td", {}, stochCell(row, rules)),
      h("td", {}, maCell(row, rules)),
      h("td", {}, h("button", { class: "quiet", "aria-label": `Remove ${row.symbol}`, onclick: () => removeSymbol(row.symbol) }, "Remove")),
    ),
  );
  const errors = status.watchlist.filter((r) => r.error);
  const table = status.watchlist.length
    ? h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          {},
          h("thead", {}, h("tr", {}, ["Symbol", "Price", `${rangeName()} range`, "Stochastic %K", "Moving averages", ""].map((t) => h("th", {}, t)))),
          h("tbody", {}, rows),
        ),
      )
    : h("p", { class: "empty" }, "Nothing to watch yet. Add a ticker below.");

  const form = h(
    "form",
    { class: "row add", onsubmit: addSymbol },
    h("input", { name: "symbol", placeholder: "Add a ticker, e.g. NVDA or ETH-USD", maxlength: "15", autocomplete: "off", "aria-label": "Ticker symbol" }),
    h("button", { class: "primary", type: "submit" }, "Add"),
  );
  return h(
    "section",
    { class: "card" },
    h("div", { class: "row spread" }, h("h2", {}, "Watchlist"), h("button", { onclick: checkNow }, "Check now")),
    table,
    errors.map((r) => h("p", { class: "note err" }, `${r.symbol}: ${r.error.message}`)),
    form,
  );
}

function notificationsCard() {
  const ch = status.channels;
  const parts = [];
  parts.push(
    h(
      "p",
      { class: "status-line" },
      "Browser alerts: ",
      ch.webPush ? (pushSub ? h("b", { class: "chip up" }, "on for this browser") : h("span", { class: "chip" }, "off for this browser")) : h("span", { class: "chip down" }, "not configured"),
      "  Phone (ntfy): ",
      ch.ntfy ? h("span", { class: "chip up" }, "on") : h("span", { class: "chip" }, "off"),
      "  AI notes: ",
      ch.ai ? h("span", { class: "chip up" }, "on") : h("span", { class: "chip" }, "off"),
    ),
  );
  const buttons = [];
  if (ch.webPush && !pushSub) buttons.push(h("button", { class: "primary", onclick: subscribe }, "Turn on alerts in this browser"));
  if (ch.webPush && pushSub) buttons.push(h("button", { onclick: unsubscribe }, "Turn off for this browser"));
  if (!ch.ntfy) buttons.push(h("button", { onclick: () => phoneAlerts(true) }, "Turn on phone alerts"));
  if (ch.ntfy && !config.ntfy.fixed) buttons.push(h("button", { onclick: () => phoneAlerts(false) }, "Turn off phone alerts"));
  if ((ch.webPush && pushSub) || ch.ntfy) buttons.push(h("button", { onclick: testPush }, "Send a test"));
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Notifications"),
    parts,
    ch.ntfy &&
      h(
        "div",
        { class: "rule phone" },
        h("div", {}, "Phone alerts: install the free ntfy app, tap +, and subscribe to this topic:"),
        h("div", { class: "topic mono" }, config.ntfy.topic),
        h("div", {}, "On a computer, you can also ", h("a", { href: config.ntfy.url, target: "_blank", rel: "noreferrer" }, "open the topic in a browser tab"), "."),
        h("div", {}, "Anyone who knows the topic name can read your alerts, so keep it private."),
      ),
    buttons.length > 0 && h("div", { class: "row", style: "margin-top:12px" }, buttons),
    h("p", { id: "msg", class: "note" + (message.error ? " err" : "") }, message.text),
  );
}

function alertsCard() {
  const items = status.alerts.map((a) =>
    h(
      "div",
      { class: "alert" },
      h("div", { class: "alert-head" }, h("span", {}, h("b", {}, a.symbol), " ", h("span", { class: "mono muted" }, fmt(a.price))), h("span", { class: "when" }, ago(a.time))),
      h("div", { class: "chips" }, a.events.map((e) => h("span", { class: `chip ${e.dir === "down" ? "down" : "up"}` }, e.label))),
      h("ul", {}, a.events.map((e) => h("li", {}, e.detail))),
      a.ai && h("p", { class: "ai" }, a.ai),
    ),
  );
  return h("section", { class: "card" }, h("h2", {}, "Recent alerts"), items.length ? items : h("p", { class: "empty" }, "No alerts yet. They show up here when a signal changes."));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function edit(change) {
  draft ??= structuredClone(config.rules);
  change(draft);
  updateSaveBar();
}

function updateSaveBar() {
  const dirty = draft !== null && !same(draft, config.rules);
  document.getElementById("save-rules").disabled = !dirty;
  document.getElementById("discard-rules").hidden = !dirty;
}

function ruleNote(text, error = false) {
  const el = document.getElementById("rules-msg");
  el.textContent = text;
  el.className = "note" + (error ? " err" : "");
}

async function sendRules(method, body) {
  const save = document.getElementById("save-rules");
  save.disabled = true;
  try {
    config = await api("/api/rules", { method, body });
    draft = null;
    render();
    ruleNote("Saved. Checking the watchlist with the new settings...");
  } catch (err) {
    if (err.message === "unauthorized") return;
    ruleNote(err.message, true);
    updateSaveBar();
    return;
  }
  try {
    await api("/api/check-now", { method: "POST" });
    await refresh();
    ruleNote("Saved and in use.");
  } catch (err) {
    if (err.message !== "unauthorized") ruleNote(`Saved, but the check failed: ${err.message}`, true);
  }
}

function saveRules(ev) {
  ev.preventDefault();
  if (draft) sendRules("PUT", draft);
}

function settingsCard() {
  const r = draft ?? config.rules;

  const toggle = (id, label) =>
    h(
      "label",
      { class: "switch" },
      h("input", { type: "checkbox", checked: r.enabled[id], onchange: (ev) => edit((d) => (d.enabled[id] = ev.target.checked)) }),
      label,
    );
  const number = (key, label) => {
    const { min, max, int } = config.limits[key];
    return h(
      "label",
      { class: "field" },
      label,
      h("input", {
        type: "number", min, max, step: int ? 1 : "any", required: true, value: r[key] ?? "",
        oninput: (ev) => edit((d) => (d[key] = ev.target.value === "" ? null : Number(ev.target.value))),
      }),
    );
  };
  const choice = (key, label, options) =>
    h(
      "label",
      { class: "field" },
      label,
      h(
        "select",
        { onchange: (ev) => edit((d) => (d[key] = ev.target.value)) },
        options.map(([value, text]) => h("option", { value, selected: r[key] === value }, text)),
      ),
    );
  const group = (title, ...body) => h("fieldset", { class: "rule" }, h("legend", {}, title), body);

  const dirty = draft !== null && !same(draft, config.rules);
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Signal settings"),
    h(
      "form",
      { onsubmit: saveRules },
      h(
        "div",
        { class: "rules" },
        group(
          "New high or low",
          toggle("HIGH_52W", "Alert on a new high"),
          toggle("LOW_52W", "Alert on a new low"),
          number("highLowDays", "Trading days to look back"),
          h("p", { class: "note" }, "252 is a 52-week high or low for stocks."),
        ),
        group(
          "Stochastic %K",
          toggle("STOCH_OVER", "Alert when it crosses above"),
          number("stochUpper", "Upper level"),
          toggle("STOCH_UNDER", "Alert when it crosses below"),
          number("stochLower", "Lower level"),
          number("stochPeriod", "Period (days)"),
          number("stochSmooth", "Smoothing (days)"),
        ),
        group(
          "Moving average cross",
          toggle("MA_UP", "Alert on a cross up"),
          toggle("MA_DOWN", "Alert on a cross down"),
          number("maFast", "Fast average (days)"),
          number("maSlow", "Slow average (days)"),
          choice("maType", "Type", [["sma", "Simple (SMA)"], ["ema", "Exponential (EMA)"]]),
        ),
        group(
          "Timing",
          choice("signalBars", "Stochastic and averages use", [["closed", "Completed days only"], ["live", "Today's price too"]]),
          number("cooldownHours", "Hours before repeating the same alert"),
        ),
      ),
      h(
        "div",
        { class: "row", style: "margin-top:14px" },
        h("button", { id: "save-rules", class: "primary", type: "submit", disabled: !dirty }, "Save settings"),
        h("button", { id: "discard-rules", type: "button", hidden: !dirty, onclick: () => { draft = null; render(); } }, "Discard changes"),
        !same(config.rules, config.defaults) && h("button", { type: "button", onclick: () => sendRules("DELETE") }, "Restore defaults"),
      ),
      h("p", { id: "rules-msg", class: "note", role: "status" }),
    ),
    h("p", { class: "note" }, "Changing a setting never sets off an alert by itself. You hear about the next change after it."),
  );
}

function render() {
  app.replaceChildren(
    h(
      "header",
      {},
      h("div", {}, h("h1", {}, "Signal Watch"), h("div", { class: "sub" }, "Alerts when your watchlist hits a signal")),
      h("div", { class: "live" }, h("span", { class: `dot ${status.lastPollAt ? "on" : ""}` }), `Last check ${ago(status.lastPollAt)}, every ${status.pollMinutes} min`),
    ),
    notificationsCard(),
    watchlistCard(),
    settingsCard(),
    alertsCard(),
    h("footer", {}, "Signals are descriptive alerts, not trading advice."),
  );
}

async function refresh() {
  try {
    [config, status] = await Promise.all([api("/api/config"), api("/api/status")]);
    render();
  } catch (err) {
    if (err.message !== "unauthorized") {
      app.replaceChildren(h("div", { class: "card" }, h("p", { class: "note err" }, `Can't reach the server: ${err.message}`)));
    }
  }
}

async function start() {
  clearInterval(timer);
  config = null;
  await refresh(); // draw the dashboard first, push setup must never block it
  initPush().then(() => {
    if (status) render();
  });
  timer = setInterval(() => {
    // Redrawing would interrupt typing, so wait for the next round.
    if (!document.activeElement?.matches("input, select")) refresh();
  }, 60000);
}

start();
