// Daily price data from Yahoo Finance's public chart endpoint.
// This is an unofficial endpoint with no SLA. Everything the rest of the app
// needs is behind fetchDaily(), so swapping in Polygon, Alpha Vantage, etc. only
// means returning the same shape from another function.

const UA = "Mozilla/5.0 (compatible; signal-watch/2.0)";

/**
 * Turn a Yahoo chart response into { bars, lastBarComplete, price, name, currency }.
 * Exported separately so it can be tested without network access.
 */
export function parseYahoo(json, nowMs = Date.now()) {
  const err = json?.chart?.error;
  if (err) throw new Error(err.description || err.code || "data provider error");
  const result = json?.chart?.result?.[0];
  if (!result?.timestamp?.length) throw new Error("no price data returned");

  const q = result.indicators?.quote?.[0] ?? {};
  const bars = [];
  result.timestamp.forEach((ts, i) => {
    const h = q.high?.[i];
    const l = q.low?.[i];
    const c = q.close?.[i];
    if ([h, l, c].some((v) => v == null || !Number.isFinite(v))) return; // holidays, gaps
    bars.push({ t: ts * 1000, o: q.open?.[i] ?? c, h, l, c, v: q.volume?.[i] ?? 0 });
  });
  if (!bars.length) throw new Error("no usable price bars");

  const meta = result.meta ?? {};
  const offsetMs = (meta.gmtoffset ?? 0) * 1000;
  const day = (ms) => new Date(ms + offsetMs).toISOString().slice(0, 10);
  const last = bars[bars.length - 1];

  // The newest bar is "complete" once its trading day is over in the exchange's timezone.
  let lastBarComplete;
  if (day(last.t) < day(nowMs)) {
    lastBarComplete = true;
  } else {
    const end = meta.currentTradingPeriod?.regular?.end;
    lastBarComplete = Boolean(end) && day(end * 1000) === day(last.t) && nowMs >= end * 1000;
  }

  return {
    symbol: meta.symbol,
    name: meta.longName || meta.shortName || meta.symbol,
    currency: meta.currency,
    bars,
    lastBarComplete,
    price: Number.isFinite(meta.regularMarketPrice) ? meta.regularMarketPrice : last.c,
  };
}

export async function fetchDaily(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?range=2y&interval=1d&includePrePost=false`;
  let res;
  try {
    res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    const why = err.name === "TimeoutError" ? "timed out" : (err.cause?.code ?? err.message);
    throw new Error(`could not reach the data provider (${why})`);
  }
  if (res.status === 404) throw new Error("symbol not found");
  if (res.status === 429) throw new Error("rate limited by the data provider, will retry next cycle");
  if (!res.ok) throw new Error(`data provider returned HTTP ${res.status}`);
  return parseYahoo(await res.json());
}
