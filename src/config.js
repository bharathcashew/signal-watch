// Central configuration. Everything is read from environment variables so the
// same code runs locally (.env) and on a host (platform env vars).

export const SYMBOL_RE = /^[A-Z0-9][A-Z0-9.\-=^]{0,14}$/;

export function normalizeSymbol(input) {
  const s = String(input ?? "").trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

function readNumber(env, name, def, { min = -Infinity, max = Infinity, int = false } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  const v = Number(raw);
  const bad = !Number.isFinite(v) || v < min || v > max || (int && !Number.isInteger(v));
  if (bad) {
    const kind = int ? "an integer" : "a number";
    throw new Error(`${name} must be ${kind} between ${min} and ${max} (got "${raw}")`);
  }
  return v;
}

function readChoice(env, name, def, choices) {
  const raw = (env[name] ?? "").trim().toLowerCase();
  if (!raw) return def;
  if (!choices.includes(raw)) throw new Error(`${name} must be one of: ${choices.join(", ")} (got "${raw}")`);
  return raw;
}

export function loadConfig(env = process.env) {
  const adminToken = (env.ADMIN_TOKEN ?? "").trim();
  if (adminToken && adminToken.length < 16) {
    throw new Error("ADMIN_TOKEN must be at least 16 characters. Run `npm run setup` to generate one.");
  }

  const watchlistSeed = (env.WATCHLIST ?? "BTC-USD,SPY,QQQ")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  for (const s of watchlistSeed) {
    if (!SYMBOL_RE.test(s)) throw new Error(`WATCHLIST contains an invalid symbol: "${s}"`);
  }

  const ntfyTopic = (env.NTFY_TOPIC ?? "").trim();
  if (ntfyTopic && !/^[A-Za-z0-9_-]{1,64}$/.test(ntfyTopic)) {
    throw new Error("NTFY_TOPIC may only contain letters, numbers, - and _ (max 64 chars)");
  }

  const databaseUrl = (env.DATABASE_URL ?? "").trim();
  if (databaseUrl && !/^postgres(ql)?:\/\//i.test(databaseUrl)) {
    throw new Error("DATABASE_URL must be a Postgres connection string starting with postgres:// or postgresql://");
  }

  const cfg = {
    port: readNumber(env, "PORT", 3000, { min: 0, max: 65535, int: true }),
    // Postgres connection string. When unset, data is kept in files under DATA_DIR (local use).
    databaseUrl,
    // Leave empty to follow the connection string. "true", "false", or "no-verify" override it.
    databaseSsl: readChoice(env, "DATABASE_SSL", "", ["true", "false", "no-verify"]),
    // Without a token the dashboard has no protection, so only listen locally.
    host: (env.HOST ?? "").trim() || (adminToken ? "0.0.0.0" : "127.0.0.1"),
    dataDir: (env.DATA_DIR ?? "").trim() || "./data",
    adminToken,

    pollMinutes: readNumber(env, "POLL_INTERVAL_MIN", 15, { min: 1, max: 1440 }),
    cooldownHours: readNumber(env, "COOLDOWN_HOURS", 20, { min: 0, max: 720 }),
    // "closed": moving-average and stochastic signals use completed daily bars only.
    // "live": they also use today's in-progress bar (faster, but can flip back and forth).
    signalBars: readChoice(env, "SIGNAL_BARS", "closed", ["closed", "live"]),

    ma: {
      fast: readNumber(env, "MA_FAST", 9, { min: 2, max: 200, int: true }),
      slow: readNumber(env, "MA_SLOW", 20, { min: 3, max: 400, int: true }),
      type: readChoice(env, "MA_TYPE", "sma", ["sma", "ema"]),
    },
    stoch: {
      period: readNumber(env, "STOCH_PERIOD", 14, { min: 2, max: 100, int: true }),
      smooth: readNumber(env, "STOCH_SMOOTH", 3, { min: 1, max: 20, int: true }),
      dSmooth: readNumber(env, "STOCH_D_SMOOTH", 3, { min: 1, max: 20, int: true }),
      upper: readNumber(env, "STOCH_UPPER", 80, { min: 1, max: 99 }),
      lower: readNumber(env, "STOCH_LOWER", 20, { min: 1, max: 99 }),
    },
    highLowDays: readNumber(env, "HIGH_LOW_DAYS", 252, { min: 20, max: 500, int: true }),

    watchlistSeed,

    vapid: {
      publicKey: (env.VAPID_PUBLIC_KEY ?? "").trim(),
      privateKey: (env.VAPID_PRIVATE_KEY ?? "").trim(),
      email: (env.VAPID_EMAIL ?? "").trim() || "mailto:admin@example.com",
    },
    ntfy: {
      topic: ntfyTopic,
      server: (env.NTFY_SERVER ?? "").trim().replace(/\/+$/, "") || "https://ntfy.sh",
    },
    anthropic: {
      apiKey: (env.ANTHROPIC_API_KEY ?? "").trim(),
      model: (env.ANTHROPIC_MODEL ?? "").trim() || "claude-sonnet-5-5",
    },
  };

  if (cfg.ma.fast >= cfg.ma.slow) throw new Error("MA_FAST must be smaller than MA_SLOW");
  if (cfg.stoch.lower >= cfg.stoch.upper) throw new Error("STOCH_LOWER must be smaller than STOCH_UPPER");
  return cfg;
}
