import { fetchDaily } from "../src/data.js";
export default async function handler(req, res) {
  const out = { url: req.url };
  for (const s of ["SPY", "QQQ", "BTC-USD", "NVDA"]) {
    try { const d = await fetchDaily(s); out[s] = { bars: d.bars.length, price: d.price, last: d.bars.at(-1).t, done: d.lastBarComplete }; }
    catch (e) { out[s] = e.message; }
  }
  res.end(JSON.stringify(out));
}
