import test from "node:test";
import assert from "node:assert/strict";
import { sma, ema, stochastic } from "../src/indicators.js";

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} !== ${b}`);

test("sma matches hand calculation", () => {
  assert.deepEqual(sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
});

test("sma returns null while the window contains gaps", () => {
  assert.deepEqual(sma([null, 2, 3, 4], 2), [null, null, 2.5, 3.5]);
});

test("ema seeds with the simple average then smooths", () => {
  // seed = (1+2+3)/3 = 2, k = 0.5, then 4*.5+2*.5 = 3, 5*.5+3*.5 = 4
  assert.deepEqual(ema([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  const out = ema([10, 10, 10, 20], 3);
  close(out[3], 15); // 20*.5 + 10*.5
});

test("stochastic matches hand calculation (period 3, no smoothing)", () => {
  const bars = [
    { h: 10, l: 5, c: 8 },
    { h: 12, l: 6, c: 11 },
    { h: 11, l: 7, c: 9 },
    { h: 13, l: 8, c: 12 },
    { h: 12, l: 9, c: 10 },
  ];
  const { k } = stochastic(bars, 3, 1, 1);
  assert.equal(k[0], null);
  assert.equal(k[1], null);
  close(k[2], (100 * (9 - 5)) / (12 - 5)); // 57.142857
  close(k[3], (100 * (12 - 6)) / (13 - 6)); // 85.714286
  close(k[4], (100 * (10 - 7)) / (13 - 7)); // 50
});

test("stochastic is 100 in a steady rise and 0 in a steady fall", () => {
  const up = Array.from({ length: 40 }, (_, i) => ({ h: 10 + i + 0.5, l: 10 + i - 0.5, c: 10 + i + 0.5 }));
  const down = Array.from({ length: 40 }, (_, i) => ({ h: 100 - i + 0.5, l: 100 - i - 0.5, c: 100 - i - 0.5 }));
  close(stochastic(up).k.at(-1), 100);
  close(stochastic(down).k.at(-1), 0);
});

test("stochastic handles a flat market without dividing by zero", () => {
  const flat = Array.from({ length: 30 }, () => ({ h: 5, l: 5, c: 5 }));
  assert.equal(stochastic(flat).k.at(-1), 50);
});
