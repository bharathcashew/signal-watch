// Runs the same app on Vercel, where there is no long-lived process: api/index.js
// answers the dashboard and api/poll.js is started by the schedule in vercel.json.
import webpush from "web-push";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { createNotifier } from "./notify.js";
import { createStorage } from "./storage/index.js";
import { fetchDaily } from "./data.js";

export class SetupError extends Error {}

let ready = null;

async function setUp(env) {
  let config;
  try {
    config = loadConfig(env);
  } catch (err) {
    throw new SetupError(err.message);
  }
  // The site is on the public internet, so never run without a password or a database.
  const missing = [!config.databaseUrl && "DATABASE_URL", !config.adminToken && "ADMIN_TOKEN"].filter(Boolean);
  if (missing.length) {
    throw new SetupError(`Setup is not finished. Add ${missing.join(" and ")} in the Vercel project, then redeploy.`);
  }
  const storage = await createStorage(config);
  try {
    await storage.init();
    if (!config.vapid.publicKey && !config.vapid.privateKey) {
      Object.assign(config.vapid, await pushKeys(storage));
    }
  } catch (err) {
    await storage.close().catch(() => {});
    throw err;
  }
  return { config, storage, notifier: createNotifier(config) };
}

/** Browser push keys, created once and kept in the database so subscriptions stay valid. */
export async function pushKeys(storage) {
  const saved = await storage.loadValue("vapid");
  if (saved) return saved;
  const keys = webpush.generateVAPIDKeys();
  // Two first requests can race. Only the first write is kept, and both read that one back.
  await storage.saveValueOnce("vapid", keys);
  return storage.loadValue("vapid");
}

/**
 * A fresh app per request, over one shared connection pool. Requests that run at
 * the same time in one instance therefore never share in-memory state.
 */
export async function openApp(env = process.env) {
  ready ??= setUp(env).catch((err) => {
    ready = null; // try again on the next request
    throw err;
  });
  const { config, storage, notifier } = await ready;
  return createApp({ config, storage, notifier, fetchDaily });
}
