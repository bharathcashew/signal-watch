// Pure indicator math. Every function returns an array the same length as its
// input, with null where there is not enough data yet.

export function sma(values, n) {
  const out = new Array(values.length).fill(null);
  for (let i = n - 1; i < values.length; i++) {
    let sum = 0;
    let complete = true;
    for (let j = i - n + 1; j <= i; j++) {
      const v = values[j];
      if (v == null) {
        complete = false;
        break;
      }
      sum += v;
    }
    if (complete) out[i] = sum / n;
  }
  return out;
}

// Exponential moving average, seeded with the simple average of the first n values.
export function ema(values, n) {
  const out = new Array(values.length).fill(null);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let prev = values.slice(0, n).reduce((s, v) => s + v, 0) / n;
  out[n - 1] = prev;
  for (let i = n; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function movingAverage(values, n, type = "sma") {
  return type === "ema" ? ema(values, n) : sma(values, n);
}

// Slow stochastic oscillator.
//   raw %K = 100 * (close - lowestLow) / (highestHigh - lowestLow) over `period` bars
//   %K     = `smooth`-bar average of raw %K   (this is the line the alerts watch)
//   %D     = `dSmooth`-bar average of %K
// Defaults of 14/3/3 are the common "slow stochastic" settings.
export function stochastic(bars, period = 14, smooth = 3, dSmooth = 3) {
  const raw = new Array(bars.length).fill(null);
  for (let i = period - 1; i < bars.length; i++) {
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (bars[j].h > hh) hh = bars[j].h;
      if (bars[j].l < ll) ll = bars[j].l;
    }
    raw[i] = hh === ll ? 50 : (100 * (bars[i].c - ll)) / (hh - ll);
  }
  const k = smooth > 1 ? sma(raw, smooth) : raw;
  const d = dSmooth > 1 ? sma(k, dSmooth) : k;
  return { raw, k, d };
}
