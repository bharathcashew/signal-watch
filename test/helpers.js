import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { FileStorage } from "../src/storage/file.js";
import { PostgresStorage } from "../src/storage/postgres.js";

export const quiet = { info() {}, warn() {}, error() {} };

// Set TEST_DATABASE_URL to a throwaway Postgres database to include the Postgres tests.
// Example: TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/signalwatch_test npm test
// WARNING: the public schema of that database is wiped before each test.
export const PG_URL = process.env.TEST_DATABASE_URL || "";

export async function resetDb() {
  const client = new pg.Client({ connectionString: PG_URL });
  await client.connect();
  await client.query("drop schema public cascade; create schema public;");
  await client.end();
}

/**
 * Backends to run each storage-dependent test against. `fresh()` gives a new
 * empty store; `again()` opens a second store over the same data (a "restart").
 */
export function backends() {
  const list = [
    {
      name: "files",
      async fresh() {
        this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-test-"));
        return this.again();
      },
      async again() {
        return new FileStorage(this.dir);
      },
    },
  ];
  if (PG_URL) {
    list.push({
      name: "postgres",
      async fresh() {
        await resetDb();
        return this.again();
      },
      async again() {
        return new PostgresStorage({ url: PG_URL, log: quiet });
      },
    });
  } else {
    console.log("# Postgres tests skipped: set TEST_DATABASE_URL to run them");
  }
  return list;
}
