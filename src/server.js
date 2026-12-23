import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { createNotifier } from "./notify.js";
import { createStorage } from "./storage/index.js";
import { fetchDaily } from "./data.js";

// Load .env if there is one. Hosting platforms set real environment variables instead.
try {
  process.loadEnvFile();
} catch {
  /* no .env file */
}

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Configuration error: ${err.message}`);
  process.exit(1);
}

const notifier = createNotifier(config);
const storage = await createStorage(config);
const app = createApp({ config, fetchDaily, notifier, storage });

let addr;
try {
  addr = await app.start();
} catch (err) {
  // Exit non-zero so the host restarts us and shows the failure in its deploy logs.
  console.error(`Could not start: ${err.message}`);
  process.exit(1);
}

const channels = [
  notifier.webPushEnabled && "web push",
  config.ntfy.topic && `ntfy (${config.ntfy.topic})`,
  notifier.aiEnabled && "AI notes",
].filter(Boolean);

console.log(`Signal Watch is running on http://${config.host}:${addr.port}`);
console.log(`Storage: ${storage.kind === "postgres" ? "Postgres" : `files in ${config.dataDir}`}`);
console.log(`Checking every ${config.pollMinutes} min. Active: ${channels.join(", ") || "none"}`);
if (!config.adminToken) {
  console.warn("ADMIN_TOKEN is not set, so the dashboard is only reachable from this machine. Run `npm run setup`.");
}
if (!notifier.webPushEnabled && !config.ntfy.topic) {
  console.warn("No notification channel is configured. Run `npm run setup`, or turn on phone alerts in the dashboard.");
}
if (config.vapid.email.endsWith("@example.com")) {
  console.warn("VAPID_EMAIL is still a placeholder. Some push services reject that, so set your real email.");
}
if (storage.kind === "files" && process.env.NODE_ENV === "production") {
  console.warn("Using file storage in production. Set DATABASE_URL, or data is lost whenever the disk is reset.");
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await app.stop().catch(() => {});
    process.exit(0);
  });
}
