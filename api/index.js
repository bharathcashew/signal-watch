import { openApp, SetupError } from "../src/vercel.js";

// Every /api/* request and /healthz (see the rewrites in vercel.json).
export default async function handler(req, res) {
  let app;
  try {
    app = await openApp();
    if (req.url.startsWith("/api/")) await app.reload();
  } catch (err) {
    console.error(`[setup] ${err.message}`);
    res.writeHead(503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: err instanceof SetupError ? err.message : "The database is not reachable" }));
    return;
  }
  await app.handler(req, res);
}
