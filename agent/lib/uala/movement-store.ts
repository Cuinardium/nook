import type { DatabaseSync } from "node:sqlite";
import { openNookDb, withTransaction } from "../db.ts";

/** Poller bookkeeping for Ualá movements, stored in nook.db. */

export type UalaSyncState = {
  principalId: string;
  source: string;
  initializedAt: string;
  lastPolledAt: string;
  lastError: string | null;
};

let db: DatabaseSync | undefined;

function openDb(): DatabaseSync {
  if (db) {
    return db;
  }
  const opened = openNookDb();
  opened.exec(`
    CREATE TABLE IF NOT EXISTS uala_seen_transactions (
      principal_id    TEXT NOT NULL,
      source          TEXT NOT NULL,
      transaction_key TEXT NOT NULL,
      first_seen_at   TEXT NOT NULL,
      notified_at     TEXT,
      PRIMARY KEY (principal_id, source, transaction_key)
    );
    CREATE TABLE IF NOT EXISTS uala_sync_state (
      principal_id    TEXT NOT NULL,
      source          TEXT NOT NULL,
      initialized_at  TEXT NOT NULL,
      last_polled_at  TEXT NOT NULL,
      last_error      TEXT,
      PRIMARY KEY (principal_id, source)
    );
  `);
  db = opened;
  return opened;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function getSyncState(
  principalId: string,
  source: string,
): UalaSyncState | null {
  const row = openDb()
    .prepare(
      `SELECT * FROM uala_sync_state
       WHERE principal_id = ? AND source = ?`,
    )
    .get(principalId, source);
  if (!row) {
    return null;
  }
  const record = row as Record<string, unknown>;
  return {
    principalId: String(record.principal_id),
    source: String(record.source),
    initializedAt: String(record.initialized_at),
    lastPolledAt: String(record.last_polled_at),
    lastError:
      typeof record.last_error === "string" ? record.last_error : null,
  };
}

export function listSyncStates(principalId: string): UalaSyncState[] {
  return openDb()
    .prepare(
      `SELECT * FROM uala_sync_state
       WHERE principal_id = ? ORDER BY source`,
    )
    .all(principalId)
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        principalId: String(record.principal_id),
        source: String(record.source),
        initializedAt: String(record.initialized_at),
        lastPolledAt: String(record.last_polled_at),
        lastError:
          typeof record.last_error === "string" ? record.last_error : null,
      };
    });
}

export function setSyncPolled(
  principalId: string,
  source: string,
  error: string | null,
): void {
  openDb()
    .prepare(
      `UPDATE uala_sync_state
       SET last_polled_at = ?, last_error = ?
       WHERE principal_id = ? AND source = ?`,
    )
    .run(nowIso(), error, principalId, source);
}

/**
 * First poll of a source: records the current keys as the baseline and creates
 * the sync state, without notifying the user about historical transactions.
 */
export function initializeSource(
  principalId: string,
  source: string,
  keys: readonly string[],
): void {
  const now = nowIso();
  withTransaction(openDb(), (database) => {
    const insertSeen = database.prepare(
      `INSERT OR IGNORE INTO uala_seen_transactions
         (principal_id, source, transaction_key, first_seen_at, notified_at)
       VALUES (?, ?, ?, ?, NULL)`,
    );
    for (const key of keys) {
      insertSeen.run(principalId, source, key, now);
    }
    database
      .prepare(
        `INSERT INTO uala_sync_state
           (principal_id, source, initialized_at, last_polled_at, last_error)
         VALUES (?, ?, ?, ?, NULL)`,
      )
      .run(principalId, source, now, now);
  });
}

export function getSeenKeys(
  principalId: string,
  source: string,
): Set<string> {
  const rows = openDb()
    .prepare(
      `SELECT transaction_key FROM uala_seen_transactions
       WHERE principal_id = ? AND source = ?`,
    )
    .all(principalId, source);
  return new Set(
    rows.map((row) =>
      String((row as Record<string, unknown>).transaction_key),
    ),
  );
}

export function recordSeenKeys(
  principalId: string,
  source: string,
  keys: readonly string[],
): void {
  if (keys.length === 0) {
    return;
  }
  const now = nowIso();
  withTransaction(openDb(), (database) => {
    const insert = database.prepare(
      `INSERT OR IGNORE INTO uala_seen_transactions
         (principal_id, source, transaction_key, first_seen_at, notified_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const key of keys) {
      insert.run(principalId, source, key, now, now);
    }
  });
}

/** Drops every movement and sync row of a user (baja). */
export function deleteMovementData(principalId: string): void {
  withTransaction(openDb(), (database) => {
    for (const table of ["uala_seen_transactions", "uala_sync_state"]) {
      database
        .prepare(`DELETE FROM ${table} WHERE principal_id = ?`)
        .run(principalId);
    }
  });
}
