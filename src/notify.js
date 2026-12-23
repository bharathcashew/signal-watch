import webpush from "web-push";
import { fmtNum } from "./signals.js";

const MAX_PAYLOAD_CHARS = 3000;

/** Build the notification shown on the phone or desktop for one alert. */
export function buildPayload(alert) {
  const { symbol, events } = alert;
  const title =
    events.length === 1 ? `${symbol}: ${events[0].label}` : `${symbol}: ${events.length} signals`;
  const lines = [`Price ${fmtNum(alert.price)}`, ...events.map((e) => `- ${e.detail}`)];
  if (alert.ai) lines.push("", alert.ai);
  const dir = events[0]?.dir === "down" ? "down" : "up";
  return {
    title,
    body: lines.join("\n").slice(0, MAX_PAYLOAD_CHARS),
    tag: `${symbol}-${alert.id}`,
    dir,
    data: { symbol, time: alert.time },
  };
}

export function createNotifier(config, log = console) {
  let webPushEnabled = Boolean(config.vapid.publicKey && config.vapid.privateKey);
  if (webPushEnabled) {
    try {
      webpush.setVapidDetails(config.vapid.email, config.vapid.publicKey, config.vapid.privateKey);
    } catch (err) {
      log.warn(`[notify] web push disabled, VAPID settings are invalid: ${err.message}`);
      webPushEnabled = false;
    }
  }
  const aiEnabled = Boolean(config.anthropic.apiKey);

  return {
    webPushEnabled,
    aiEnabled,

    /** One or two plain sentences describing the alert. Returns null on any failure. */
    async aiNote(alert) {
      if (!aiEnabled) return null;
      const s = alert.snapshot;
      const facts = [
        `Symbol: ${alert.symbol}${alert.name ? ` (${alert.name})` : ""}`,
        `Price: ${fmtNum(s.price)}`,
        `Signals that just fired: ${alert.events.map((e) => e.detail).join("; ")}`,
        `Stochastic %K ${s.k?.toFixed(1)}, %D ${s.d?.toFixed(1)}`,
        `Moving averages: fast ${fmtNum(s.fast)}, slow ${fmtNum(s.slow)}`,
        `High-low range: ${fmtNum(s.lo52)} to ${fmtNum(s.hi52)}`,
      ].join("\n");
      try {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": config.anthropic.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: config.anthropic.model,
            max_tokens: 300,
            system:
              "You write the one-paragraph note that goes under a price alert. Two sentences at most. " +
              "Say what the signals that fired mean in plain terms and name one thing worth checking next. " +
              "Describe, do not advise: no buy or sell recommendations and no price predictions.",
            messages: [{ role: "user", content: facts }],
          }),
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const text = json.content?.find((b) => b.type === "text")?.text?.trim();
        return text || null;
      } catch (err) {
        log.warn(`[notify] AI note skipped: ${err.message}`);
        return null;
      }
    },

    /** Returns the endpoints that are permanently gone so the caller can drop them. */
    async sendWebPush(subscriptions, payload) {
      const dead = [];
      await Promise.all(
        subscriptions.map(async (sub) => {
          try {
            await webpush.sendNotification(sub, JSON.stringify(payload), {
              TTL: 3600,
              urgency: "high",
              timeout: 10000,
            });
          } catch (err) {
            if (err.statusCode === 404 || err.statusCode === 410) dead.push(sub.endpoint);
            else log.warn(`[notify] web push failed: ${err.statusCode ?? ""} ${err.message}`);
          }
        }),
      );
      return dead;
    },

    /** Sends to the ntfy topic. Returns null when it worked, otherwise the reason it did not. */
    async sendNtfy(payload, topic) {
      try {
        const res = await fetch(`${config.ntfy.server}/`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            topic,
            title: payload.title,
            message: payload.body,
            priority: 4,
            tags: [payload.dir === "down" ? "chart_with_downwards_trend" : "chart_with_upwards_trend"],
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (res.status === 429) throw new Error("ntfy is limiting how many messages it accepts right now (HTTP 429)");
        if (!res.ok) throw new Error(`ntfy returned HTTP ${res.status}`);
        return null;
      } catch (err) {
        log.warn(`[notify] ntfy failed: ${err.message}`);
        return err.message;
      }
    },
  };
}
