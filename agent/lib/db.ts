import { chmodSync, closeSync, openSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { log } from "./log.ts";

const DB_PATH = process.env.NOOK_DB_PATH ?? "./nook.db";

let db: DatabaseSync | undefined;

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Creates the file as 0600 before SQLite sees it: SQLite would create it with
 * the umask default, world readable until a later chmod. An existing file is
 * never opened here, because closing any descriptor of a database drops the
 * locks this process holds on it.
 */
function createPrivate(path: string): void {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (err) {
    if (errorCode(err) !== "EEXIST") {
      throw err;
    }
  }
}

/**
 * Drops group and other access. A mounted volume can hold files of another
 * uid, which we cannot chmod: that is worth a warning, not an outage.
 */
function restrictToOwner(path: string): void {
  try {
    if ((statSync(path).mode & 0o077) !== 0) {
      chmodSync(path, 0o600);
    }
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return;
    }
    log.warn({
      event: "db.chmod_failed",
      path,
      msg: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The one nook.db handle of this process. The file holds forge tokens and
 * bank connections, so it is restricted to its owner before opening. Each
 * store creates its own tables on top of this handle.
 */
export function openNookDb(): DatabaseSync {
  if (db) {
    return db;
  }
  if (DB_PATH !== ":memory:") {
    createPrivate(DB_PATH);
    // SQLite gives new journal files the mode of the database, so only the
    // ones left behind by an earlier run need fixing.
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      restrictToOwner(`${DB_PATH}${suffix}`);
    }
  }
  const opened = new DatabaseSync(DB_PATH);
  opened.exec("PRAGMA busy_timeout = 5000");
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
