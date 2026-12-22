import { FileStorage } from "./file.js";

// Returned by withPollLock() when another instance is already polling.
export const LOCK_BUSY = Symbol("lock-busy");

/*
 * Storage interface (every method is async). Both backends implement all of it,
 * and test/storage.test.js runs the same checks against each one.
 *
 *   kind, shared                       "files" | "postgres", and whether other processes can change the data
 *   init(), close(), ping()
 *   withPollLock(fn)                   runs fn, or returns LOCK_BUSY if another instance is polling
 *   loadWatchlist() / saveWatchlist(list)          null from load means "never saved"
 *   loadSubscriptions() / saveSubscriptions(list)
 *   loadState()                        { symbols: {SYM: state}, cooldowns: {key: ms} }
 *   saveSymbolState(sym, data) / deleteSymbolState(sym)
 *   setCooldown(key, ms) / pruneCooldowns(cutoffMs)
 *   loadValue(key) / saveValue(key, value)         small JSON values (rules, last check, push keys), null when unset
 *   saveValueOnce(key, value)          same, but keeps an existing value
 *   addAlert(alert) / loadAlerts(limit)            newest first
 */

export async function createStorage(config, log = console) {
  if (config.databaseUrl) {
    const { PostgresStorage } = await import("./postgres.js");
    return new PostgresStorage({ url: config.databaseUrl, ssl: config.databaseSsl, log });
  }
  return new FileStorage(config.dataDir);
}
