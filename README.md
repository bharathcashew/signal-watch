# Signal Watch

![Signal Watch dashboard](docs/dashboard.png)

*Dashboard shown with demo data.*

A small server that watches a list of tickers and sends you a push notification when one of these happens:

| Signal | Fires when |
|---|---|
| 52-week high | The latest bar's high is above the highest high of the previous 252 trading days |
| 52-week low | The latest bar's low is below the lowest low of the previous 252 trading days |
| Stochastic over 80 | Slow stochastic %K (14, 3, 3) moves from 80 or below to above 80 |
| Stochastic under 20 | Slow stochastic %K moves from 20 or above to below 20 |
| MA cross up | The 9-day average moves from below to above the 20-day average |
| MA cross down | The 9-day average moves from above to below the 20-day average |

Stocks, ETFs and crypto all work (use Yahoo-style symbols such as `AAPL`, `SPY`, `BTC-USD`, `ETH-USD`). An optional AI note from Claude is added under each alert. The alerts are descriptive, not trading advice.

## Run it

```bash
npm install
npm run setup     # creates .env with push keys and a dashboard password
npm start         # then open http://localhost:3000
```

1. Open `.env` and set `VAPID_EMAIL` to your real address.
2. Open the dashboard, enter the password printed by `setup`, and click **Turn on alerts in this browser**.
3. Click **Send a test** to confirm a notification arrives.
4. Add or remove tickers in the dashboard.

`npm test` runs the test suite. Set `TEST_DATABASE_URL` to also run the Postgres tests (this wipes that database, so use an empty throwaway one).

## How alerts work

- Each signal is a **state change**, not a level. A stock that sits above 80 on the stochastic alerts once when it crosses, not on every check.
- The first time a symbol is seen, its current state is recorded without alerting. You only hear about changes after that.
- State is saved in the database (or `DATA_DIR` files), so a restart neither repeats old alerts nor misses a change that happened while the server was down.
- If several signals fire for one symbol in the same check, they arrive as one notification.
- `COOLDOWN_HOURS` (default 20) stops the same signal re-alerting for the same symbol. It mostly matters for 52-week highs in a strong trend, which can re-trigger daily.
- Moving-average and stochastic signals use **completed daily bars** by default, so they cannot flip back and forth during the day. 52-week highs and lows use the live bar, because breaking a high intraday is the point. Set `SIGNAL_BARS=live` to include today's bar for everything.
- The server checks every 15 minutes. Because the indicators are daily, checking faster does not change them.

## Changing the signals

Use **Signal settings** in the dashboard to switch each signal on or off and to change its levels, periods, average type and repeat cooldown. Changes are saved in the database and used from the next check. A changed signal records its current state first, so editing a setting never sets off an alert by itself. The values in `.env.example` are the starting defaults, and **Restore defaults** goes back to them.

## Phone alerts

Browser push works on desktop and Android. On iPhone it needs iOS 16.4 or later and the dashboard added to the Home Screen. The easier route on a phone is **ntfy**: click **Turn on phone alerts** in the dashboard, install the free ntfy app, and subscribe to the topic it shows. (You can fix the topic yourself with `NTFY_TOPIC` instead.) Anyone who knows the topic name can read your alerts, so make it hard to guess.

## Hosting on Vercel

`vercel.json` is set up for this and the free Hobby plan is enough. The dashboard runs as a function, and a private function checks the watchlist on a 15-minute [schedule](https://vercel.com/docs/schedules) (on Hobby a run can start up to 15 minutes late).

1. Import the repository in Vercel.
2. In the project's **Storage** tab, connect a Neon Postgres database. That adds `DATABASE_URL`.
3. Under **Settings, Environment Variables**, add `ADMIN_TOKEN`: your dashboard password, 16 characters or more.
4. Redeploy, open the site and sign in. Push keys are created on first use and kept in the database.

`NTFY_TOPIC` and `ANTHROPIC_API_KEY` are optional. `POLL_INTERVAL_MIN` only applies to the long-running server: on Vercel, change the schedule in `vercel.json`.

## Hosting it elsewhere

The app is one Node process plus a Postgres database. Your watchlist, subscribers, alert history and signal state live in Postgres, so redeploys and restarts lose nothing and you do not need a persistent disk.

**1. Create a Postgres database.** Any provider works (Neon, Supabase, Railway, Render, AWS RDS, or your own). Copy its connection string.

**2. Generate your secrets.**

```bash
npm install
npm run keys      # prints ADMIN_TOKEN and VAPID keys without writing a file
```

**3. Set these environment variables on your host.**

| Variable | Value |
|---|---|
| `DATABASE_URL` | the Postgres connection string |
| `ADMIN_TOKEN` | from `npm run keys` (your dashboard password) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | from `npm run keys` |
| `VAPID_EMAIL` | `mailto:` plus your real address |
| `NTFY_TOPIC` | optional, for phone alerts |
| `ANTHROPIC_API_KEY` | optional, for the AI note |
| `NODE_ENV` | `production` |

Tables are created automatically on first start (versioned migrations, safe to run from two instances at once). If the database requires SSL and the default does not connect, set `DATABASE_SSL=true`, or `no-verify` for providers with self-signed certificates.

**4. Deploy.** Either run `npm start` (build command `npm install`) or use the included `Dockerfile`. The host's `PORT` is picked up automatically. Point the health check at `/healthz`, which returns 200 only when the database answers.

**5. Subscribe again.** Browser push subscriptions belong to one web address, so open the hosted site, sign in, and click **Turn on alerts in this browser** even if you used it locally before.

Things to know:

- **Use an always-on plan.** Free tiers that put the app to sleep also stop the polling, so no alerts are sent while it is asleep.
- **Run one instance.** Two instances would both poll. A database lock and write-before-send stop duplicate alerts during the short overlap of a rolling deploy, but a second permanent instance adds nothing.
- **HTTPS is required** for browser push. Every common host provides it.
- **Keep `ADMIN_TOKEN` private.** Without it the server refuses to listen on anything except localhost.
- **Keep the VAPID keys stable.** Changing them invalidates every browser subscription.
- With no `DATABASE_URL` the app falls back to JSON files in `DATA_DIR`. That is fine on your own machine or a VPS, and it logs a warning when `NODE_ENV=production`.

On a small VPS without a database you can also use `pm2 start src/server.js --name signal-watch` with file storage.

## Data source

Prices come from Yahoo Finance's public chart endpoint. It is free but unofficial and can change or rate-limit without notice. All data access sits behind `fetchDaily()` in `src/data.js`, so switching to Polygon, Alpha Vantage or another provider means returning the same `{ bars, lastBarComplete, price, name }` shape from a different function.

## Files

```
src/indicators.js   SMA, EMA, slow stochastic
src/signals.js      state tracking, transitions, cooldown
src/data.js         price feed and parser
src/notify.js       web push, ntfy, AI note
src/app.js          HTTP API, polling loop
src/storage/        Postgres and file storage behind one interface
src/server.js       entry point for a long-running server
src/vercel.js       set-up for Vercel, used by api/index.js and api/poll.js
public/             dashboard and service worker
test/               unit and end-to-end tests
Dockerfile          container image for hosts that use one
```
