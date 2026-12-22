// Central configuration. Everything is read from environment variables so the
// same code runs locally (.env) and on a host (platform env vars).

export const SYMBOL_RE = /^[A-Z0-9][A-Z0-9.\-=^]{0,14}$/;

export function normalizeSymbol(input) {
  const s = String(input ?? "").trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

// Allowed ranges for the signal rules, shared by the env settings and the dashboard form.
export const RULE_LIMITS = {
  highLowDays: { min: 20, max: 500, int: true },
  stochPeriod: { min: 2, max: 100, int: true },
  stochSmooth: { min: 1, max: 20, int: true },
  stochUpper: { min: 1, max: 99 },
  stochLower: { min: 1, max: 99 },
  maFast: { min: 2, max: 200, int: true },
  maSlow: { min: 3, max: 400, int: true },
  cooldownHours: { min: 0, max: 720 },
};
const RULE_CHOICES = { maType: ["sma", "ema"], signalBars: ["closed", "live"] };
const RULE_LABELS = {
  highLowDays: "High/low window",
  stochPeriod: "Stochastic period",
  stochSmooth: "Stochastic smoothing",
  stochUpper: "Stochastic upper level",
  stochLower: "Stochastic lower level",
  maFast: "Fast average",
  maSlow: "Slow average",
  cooldownHours: "Repeat cooldown",
  maType: "Average type",
  signalBars: "Bars used",
};
export const SIGNAL_IDS = ["HIGH_52W", "LOW_52W", "STOCH_OVER", "STOCH_UNDER", "MA_UP", "MA_DOWN"];

/** The editable rules as one flat object, starting from the environment settings. */
export function defaultRules(config) {
  return {
    highLowDays: config.highLowDays,
    stochPeriod: config.stoch.period,
    stochSmooth: config.stoch.smooth,
    stochUpper: config.stoch.upper,
    stochLower: config.stoch.lower,
    maFast: config.ma.fast,
    maSlow: config.ma.slow,
    maType: config.ma.type,
    signalBars: config.signalBars,
    cooldownHours: config.cooldownHours,
    enabled: Object.fromEntries(SIGNAL_IDS.map((id) => [id, true])),
  };
}

/** Merge `input` over `base` and check it. Throws an Error with a message fit for the dashboard. */
export function mergeRules(base, input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Settings must be an object");
  const out = { ...base, enabled: { ...base.enabled } };
  for (const [key, value] of Object.entries(input)) {
    if (key === "enabled") {
      if (value === null || typeof value !== "object") throw new Error("Signal switches must be an object");
      for (const [id, on] of Object.entries(value)) {
        if (!SIGNAL_IDS.includes(id)) throw new Error(`Unknown signal: ${id}`);
        if (typeof on !== "boolean") throw new Error(`${id} must be on or off`);
        out.enabled[id] = on;
      }
    } else if (Object.hasOwn(RULE_LIMITS, key)) {
      const { min, max, int } = RULE_LIMITS[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (int && !Number.isInteger(value))) {
        throw new Error(`${RULE_LABELS[key]} must be ${int ? "a whole number" : "a number"} from ${min} to ${max}`);
      }
      out[key] = value;
    } else if (Object.hasOwn(RULE_CHOICES, key)) {
      if (!RULE_CHOICES[key].includes(value)) throw new Error(`${RULE_LABELS[key]} must be one of: ${RULE_CHOICES[key].join(", ")}`);
      out[key] = value;
    } else {
      throw new Error(`Unknown setting: ${key}`);
    }
  }
  if (out.maFast >= out.maSlow) throw new Error("The fast average must be shorter than the slow average");
  if (out.stochLower >= out.stochUpper) throw new Error("The stochastic lower level must be below the upper level");
  return out;
}

/** The config that evaluate() should use for a set of rules. */
export function applyRules(config, rules) {
  return {
    ...config,
    highLowDays: rules.highLowDays,
    signalBars: rules.signalBars,
    cooldownHours: rules.cooldownHours,
    ma: { fast: rules.maFast, slow: rules.maSlow, type: rules.maType },
    stoch: { ...config.stoch, period: rules.stochPeriod, smooth: rules.stochSmooth, upper: rules.stochUpper, lower: rules.stochLower },
    enabled: rules.enabled,
  };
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

  // Some providers (Supabase on Vercel, for one) name it POSTGRES_URL.
  const databaseUrl = (env.DATABASE_URL || env.POSTGRES_URL || "").trim();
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
    cooldownHours: readNumber(env, "COOLDOWN_HOURS", 20, RULE_LIMITS.cooldownHours),
    // "closed": moving-average and stochastic signals use completed daily bars only.
    // "live": they also use today's in-progress bar (faster, but can flip back and forth).
    signalBars: readChoice(env, "SIGNAL_BARS", "closed", ["closed", "live"]),

    ma: {
      fast: readNumber(env, "MA_FAST", 9, RULE_LIMITS.maFast),
      slow: readNumber(env, "MA_SLOW", 20, RULE_LIMITS.maSlow),
      type: readChoice(env, "MA_TYPE", "sma", ["sma", "ema"]),
    },
    stoch: {
      period: readNumber(env, "STOCH_PERIOD", 14, RULE_LIMITS.stochPeriod),
      smooth: readNumber(env, "STOCH_SMOOTH", 3, RULE_LIMITS.stochSmooth),
      dSmooth: readNumber(env, "STOCH_D_SMOOTH", 3, { min: 1, max: 20, int: true }),
      upper: readNumber(env, "STOCH_UPPER", 80, RULE_LIMITS.stochUpper),
      lower: readNumber(env, "STOCH_LOWER", 20, RULE_LIMITS.stochLower),
    },
    highLowDays: readNumber(env, "HIGH_LOW_DAYS", 252, RULE_LIMITS.highLowDays),

    watchlistSeed,

    vapid: {
      publicKey: (env.VAPID_PUBLIC_KEY ?? "").trim(),
      privateKey: (env.VAPID_PRIVATE_KEY ?? "").trim(),
      email: (env.VAPID_EMAIL ?? "").trim() ||
        // Push services accept the site's own address as the contact.
        (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : "mailto:admin@example.com"),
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
