import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const DB_PATH = process.env.NOOK_DB_PATH ?? "./nook.db";

let db: DatabaseSync | undefined;

/**
 * The one nook.db handle of this process. The file holds forge tokens and
 * bank connections, so it is restricted to its owner on open. Each store
 * creates its own tables on top of this handle.
 */
export function openNookDb(): DatabaseSync {
  if (db) {
    return db;
  }
  const opened = new DatabaseSync(DB_PATH);
  opened.exec("PRAGMA busy_timeout = 5000");
  if (DB_PATH !== ":memory:") {
    chmodSync(DB_PATH, 0o600);
  }
  db = opened;
  return opened;
}

/** Runs a synchronous unit of work atomically. Do not nest. */
export function withTransaction<T>(
  database: DatabaseSync,
  fn: (database: DatabaseSync) => T,
): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const value = fn(database);
    database.exec("COMMIT");
    return value;
  } catch (err) {
    database.exec("ROLLBACK");
    throw err;
  }
}
