import { movingAverage, stochastic } from "./indicators.js";

// Signal ids. "dir" is the direction of the price move, used only for colouring.
export const SIGNALS = {
  HIGH_52W: { dir: "up" },
  LOW_52W: { dir: "down" },
  STOCH_OVER: { dir: "up" },
  STOCH_UNDER: { dir: "down" },
  MA_UP: { dir: "up" },
  MA_DOWN: { dir: "down" },
};

export function fmtNum(x) {
  if (x == null || !Number.isFinite(x)) return "n/a";
  const digits = Math.abs(x) < 1 ? 6 : 2;
  return x.toLocaleString("en-US", { minimumFractionDigits: digits === 2 ? 2 : 0, maximumFractionDigits: digits });
}

function minBarsNeeded(cfg) {
  return Math.max(cfg.ma.slow + 2, cfg.stoch.period + cfg.stoch.smooth + cfg.stoch.dSmooth, 30);
}

// "52-week" only when the window really is 252 trading days.
export const rangeName = (days) => (days === 252 ? "52-week" : `${days}-day`);

// Which rules each piece of state was worked out with. When they change, the old
// state is not comparable, so it is re-recorded instead of firing a false alert.
function rulesUsed(cfg) {
  return {
    range: String(cfg.highLowDays),
    stoch: [cfg.stoch.period, cfg.stoch.smooth, cfg.stoch.upper, cfg.stoch.lower, cfg.signalBars].join("/"),
    ma: [cfg.ma.fast, cfg.ma.slow, cfg.ma.type, cfg.signalBars].join("/"),
  };
}

/**
 * Work out the current state of each signal and which ones just changed.
 *
 * A signal fires on a transition, never on a level, so a stock that stays
 * above its 80 stochastic line alerts once, not on every check:
 *
 *   hi     "high" when the latest bar's high is above the prior ${range} high
 *   lo     "low"  when the latest bar's low is below the prior ${range} low
 *   stoch  "over" (%K > upper), "under" (%K < lower) or "mid"
 *   ma     "above" when the fast average is over the slow one, else "below"
 *
 * `prev` is the state from the previous check. A signal with no previous state
 * (first time the symbol is seen) records its state without firing.
 *
 * Signals switched off in `cfg.enabled` still have their state tracked, so
 * switching one back on never replays a change that happened while it was off.
 *
 * @param {{bars: Array<{t:number,o:number,h:number,l:number,c:number}>, lastBarComplete: boolean}} data
 * @param {object} prev  previous state, {} for a new symbol
 * @param {object} cfg   config from loadConfig()
 */
export function evaluate(data, prev, cfg) {
  const rules = rulesUsed(cfg);
  prev = { ...prev };
  if (prev.rules) {
    if (prev.rules.range !== rules.range) prev.hi = prev.lo = null;
    if (prev.rules.stoch !== rules.stoch) prev.stoch = null;
    if (prev.rules.ma !== rules.ma) prev.ma = null;
  }
  const range = rangeName(cfg.highLowDays);
  const { bars, lastBarComplete } = data;
  const need = minBarsNeeded(cfg);
  if (!Array.isArray(bars) || bars.length < need) {
    throw new Error(`not enough price history (${bars?.length ?? 0} daily bars, need ${need})`);
  }

  // Crossovers and the stochastic use completed bars unless told otherwise.
  const useLive = cfg.signalBars === "live" || lastBarComplete;
  const sb = useLive ? bars : bars.slice(0, -1);
  if (sb.length < need) throw new Error(`not enough completed bars (${sb.length}, need ${need})`);
  const i = sb.length - 1;

  const closes = sb.map((b) => b.c);
  const fast = movingAverage(closes, cfg.ma.fast, cfg.ma.type)[i];
  const slow = movingAverage(closes, cfg.ma.slow, cfg.ma.type)[i];
  const { k: kSeries, d: dSeries } = stochastic(sb, cfg.stoch.period, cfg.stoch.smooth, cfg.stoch.dSmooth);
  const k = kSeries[i];
  const d = dSeries[i];

  // 52-week range: the bars before the latest one, so the latest bar can break it.
  const n = bars.length;
  const last = bars[n - 1];
  const window = bars.slice(Math.max(0, n - 1 - cfg.highLowDays), n - 1);
  const prevHigh = Math.max(...window.map((b) => b.h));
  const prevLow = Math.min(...window.map((b) => b.l));

  const state = {
    hi: last.h > prevHigh ? "high" : "none",
    lo: last.l < prevLow ? "low" : "none",
    stoch: k == null ? null : k > cfg.stoch.upper ? "over" : k < cfg.stoch.lower ? "under" : "mid",
    ma: fast == null || slow == null ? null : fast > slow ? "above" : fast < slow ? "below" : (prev.ma ?? null),
    rules,
  };

  const events = [];
  const changed = (key) => prev[key] != null && state[key] != null && prev[key] !== state[key];
  const maName = cfg.ma.type.toUpperCase();

  if (changed("hi") && state.hi === "high") {
    events.push({
      id: "HIGH_52W",
      label: `New ${range} high`,
      detail: `High of ${fmtNum(last.h)} is above the prior ${range} high of ${fmtNum(prevHigh)}`,
    });
  }
  if (changed("lo") && state.lo === "low") {
    events.push({
      id: "LOW_52W",
      label: `New ${range} low`,
      detail: `Low of ${fmtNum(last.l)} is below the prior ${range} low of ${fmtNum(prevLow)}`,
    });
  }
  if (changed("stoch") && state.stoch === "over") {
    events.push({
      id: "STOCH_OVER",
      label: `Stochastic above ${cfg.stoch.upper}`,
      detail: `Stochastic %K crossed above ${cfg.stoch.upper} and is now ${k.toFixed(1)}`,
    });
  }
  if (changed("stoch") && state.stoch === "under") {
    events.push({
      id: "STOCH_UNDER",
      label: `Stochastic below ${cfg.stoch.lower}`,
      detail: `Stochastic %K crossed below ${cfg.stoch.lower} and is now ${k.toFixed(1)}`,
    });
  }
  if (changed("ma") && state.ma === "above") {
    events.push({
      id: "MA_UP",
      label: `${cfg.ma.fast}/${cfg.ma.slow} cross up`,
      detail: `${cfg.ma.fast}-day ${maName} crossed above the ${cfg.ma.slow}-day (${fmtNum(fast)} vs ${fmtNum(slow)})`,
    });
  }
  if (changed("ma") && state.ma === "below") {
    events.push({
      id: "MA_DOWN",
      label: `${cfg.ma.fast}/${cfg.ma.slow} cross down`,
      detail: `${cfg.ma.fast}-day ${maName} crossed below the ${cfg.ma.slow}-day (${fmtNum(fast)} vs ${fmtNum(slow)})`,
    });
  }
  for (const e of events) e.dir = SIGNALS[e.id].dir;

  const snapshot = {
    price: last.c,
    asOf: new Date(last.t).toISOString(),
    signalAsOf: new Date(sb[i].t).toISOString(),
    k,
    d,
    fast,
    slow,
    hi52: Math.max(prevHigh, last.h),
    lo52: Math.min(prevLow, last.l),
    historyDays: window.length + 1,
  };

  return { state, events, snapshot };
}

/**
 * Drop events that already alerted for this symbol within the cooldown window.
 * `lastSent` maps "SYMBOL:EVENT_ID" to a millisecond timestamp.
 */
export function filterCooldown(events, symbol, lastSent, nowMs, cooldownMs) {
  const fresh = [];
  const suppressed = [];
  for (const e of events) {
    const sent = lastSent[`${symbol}:${e.id}`];
    if (sent != null && nowMs - sent < cooldownMs) suppressed.push(e);
    else fresh.push(e);
  }
  return { fresh, suppressed };
}
