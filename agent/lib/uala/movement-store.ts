import type { DatabaseSync } from "node:sqlite";
import { openNookDb, withTransaction } from "../db.ts";
import type {
  MovementStatus,
  StoredMovement,
  UalaMovement,
  UalaSource,
} from "./contracts.ts";
import { compareByDate } from "./movement-schema.ts";

/**
 * Outbox of Ualá movements, stored in nook.db. A movement stays here until its
 * uala-id reaches the ledger remote or the user dismisses it, so neither a
 * failed turn nor a wiped sandbox loses it.
 */

export type UalaSyncState = {
  principalId: string;
  source: string;
  initializedAt: string;
  lastPolledAt: string;
  lastError: string | null;
  /**
   * Movements dated before this (ms) precede the connection and are never
   * delivered. Null for sources initialized before this was tracked.
   */
  historyFloor: number | null;
};

let db: DatabaseSync | undefined;

function tableExists(database: DatabaseSync, name: string): boolean {
  return (
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

/**
 * `baseline` is internal to this table: history that is known but never
 * delivered. It has no payload, and no uala_id when it was imported.
 */
function migrate(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS uala_movements (
      principal_id TEXT NOT NULL,
      source       TEXT NOT NULL,
      key          TEXT NOT NULL,
      uala_id      TEXT,
      status       TEXT NOT NULL CHECK (status IN
                     ('baseline', 'detected', 'sent', 'recorded', 'discarded')),
      payload      TEXT,
      detected_at  TEXT NOT NULL,
      sent_at      TEXT,
      session_id   TEXT,
      attempts     INTEGER NOT NULL DEFAULT 0,
      settled_at   TEXT,
      PRIMARY KEY (principal_id, source, key),
      UNIQUE (principal_id, uala_id)
    );
    CREATE TABLE IF NOT EXISTS uala_sync_state (
      principal_id    TEXT NOT NULL,
      source          TEXT NOT NULL,
      initialized_at  TEXT NOT NULL,
      last_polled_at  TEXT NOT NULL,
      last_error      TEXT,
      history_floor   INTEGER,
      PRIMARY KEY (principal_id, source)
    );
  `);
  const columns = database.prepare("PRAGMA table_info(uala_sync_state)").all();
  if (!columns.some((column) => column.name === "history_floor")) {
    database.exec(
      "ALTER TABLE uala_sync_state ADD COLUMN history_floor INTEGER",
    );
  }
  // The old table is kept so a rollback does not announce the whole history
  // again. Importing on every start is harmless, and picks up what an older
  // version saw in the meantime.
  if (tableExists(database, "uala_seen_transactions")) {
    database.exec(`
      INSERT INTO uala_movements
        (principal_id, source, key, status, detected_at, settled_at)
      SELECT principal_id, source, transaction_key, 'baseline',
             first_seen_at, COALESCE(notified_at, first_seen_at)
      FROM uala_seen_transactions
      WHERE true
      ON CONFLICT (principal_id, source, key) DO NOTHING
    `);
  }
}

function openDb(): DatabaseSync {
  if (!db) {
    const opened = openNookDb();
    withTransaction(opened, migrate);
    db = opened;
  }
  return db;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toSyncState(row: Record<string, unknown>): UalaSyncState {
  return {
    principalId: String(row.principal_id),
    source: String(row.source),
    initializedAt: String(row.initialized_at),
    lastPolledAt: String(row.last_polled_at),
    lastError: typeof row.last_error === "string" ? row.last_error : null,
    historyFloor:
      typeof row.history_floor === "number" ? row.history_floor : null,
  };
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
  return row ? toSyncState(row) : null;
}

export function listSyncStates(principalId: string): UalaSyncState[] {
  return openDb()
    .prepare(
      `SELECT * FROM uala_sync_state
       WHERE principal_id = ? ORDER BY source`,
    )
    .all(principalId)
    .map(toSyncState);
}

/** Notes a failed poll. Does nothing on a source without a baseline. */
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

/** Every key ever stored for a source, whatever its status. */
export function getKnownKeys(
  principalId: string,
  source: UalaSource,
): Set<string> {
  return new Set(
    openDb()
      .prepare(
        "SELECT key FROM uala_movements WHERE principal_id = ? AND source = ?",
      )
      .all(principalId, source)
      .map((row) => String(row.key)),
  );
}

function toPayload(movement: UalaMovement): string {
  const { date, amount, currency, direction, state, type, title, detail } =
    movement;
  return JSON.stringify({
    date,
    amount,
    currency,
    direction,
    state,
    type,
    title,
    detail,
  });
}

/**
 * Stores a valid poll atomically and returns the movements that were new. The
 * first poll of a source is its baseline: everything is stored as history and
 * nothing is returned. `history` holds movements known to be old, stored so
 * that they are never delivered. Pass `movements` oldest first.
 */
export function recordPoll<T extends UalaMovement>(
  principalId: string,
  source: UalaSource,
  movements: readonly T[],
  options: {
    history?: readonly UalaMovement[];
    /** Omit to keep the stored one. */
    historyFloor?: number | null;
    /** Problem of an otherwise valid poll, for `lastError`. */
    warning?: string | null;
  } = {},
): T[] {
  const now = nowIso();
  return withTransaction(openDb(), (database) => {
    const initialized =
      database
        .prepare(
          "SELECT 1 FROM uala_sync_state WHERE principal_id = ? AND source = ?",
        )
        .get(principalId, source) !== undefined;
    const insert = database.prepare(
      `INSERT INTO uala_movements
         (principal_id, source, key, uala_id, status, payload, detected_at,
          settled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (principal_id, source, key) DO NOTHING`,
    );
    const insertHistory = (movement: UalaMovement): void => {
      const { key, ualaId } = movement;
      insert.run(principalId, source, key, ualaId, "baseline", null, now, now);
    };
    options.history?.forEach(insertHistory);
    let detected: T[] = [];
    if (initialized) {
      detected = movements.filter((movement) => {
        const { key, ualaId } = movement;
        const payload = toPayload(movement);
        return (
          insert.run(
            principalId,
            source,
            key,
            ualaId,
            "detected",
            payload,
            now,
            null,
          ).changes === 1
        );
      });
    } else {
      movements.forEach(insertHistory);
    }
    database
      .prepare(
        `INSERT INTO uala_sync_state
           (principal_id, source, initialized_at, last_polled_at, last_error,
            history_floor)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (principal_id, source) DO UPDATE SET
           last_polled_at = excluded.last_polled_at,
           last_error = excluded.last_error,
           history_floor = COALESCE(excluded.history_floor, history_floor)`,
      )
      .run(
        principalId,
        source,
        now,
        now,
        options.warning ?? null,
        options.historyFloor ?? null,
      );
    return detected;
  });
}

function toStoredMovement(row: Record<string, unknown>): StoredMovement {
  return {
    ...(JSON.parse(String(row.payload)) as Omit<
      UalaMovement,
      "source" | "key" | "ualaId"
    >),
    source: row.source as UalaSource,
    key: String(row.key),
    ualaId: String(row.uala_id),
    status: row.status as MovementStatus,
    detectedAt: String(row.detected_at),
    sentAt: typeof row.sent_at === "string" ? row.sent_at : null,
    sessionId: typeof row.session_id === "string" ? row.session_id : null,
    attempts: Number(row.attempts),
  };
}

/** Movements not yet on the ledger remote nor dismissed, oldest first. */
export function listUnsettled(principalId: string): StoredMovement[] {
  return openDb()
    .prepare(
      `SELECT * FROM uala_movements
       WHERE principal_id = ? AND status IN ('detected', 'sent')
       ORDER BY detected_at, rowid`,
    )
    .all(principalId)
    .map(toStoredMovement)
    .sort(compareByDate);
}

/**
 * Movements to send now, oldest first: the detected ones, plus those sent to a
 * session other than `currentSessionId` or before `resendBefore` (ISO time).
 * With neither option, nothing is sent twice.
 */
export function listDeliverable(
  principalId: string,
  options: { limit: number; resendBefore?: string; currentSessionId?: string },
): StoredMovement[] {
  const { limit, resendBefore, currentSessionId } = options;
  return listUnsettled(principalId)
    .filter(
      ({ status, sessionId, sentAt }) =>
        status === "detected" ||
        (currentSessionId !== undefined && sessionId !== currentSessionId) ||
        (resendBefore !== undefined &&
          sentAt !== null &&
          sentAt < resendBefore),
    )
    .slice(0, Math.max(limit, 0));
}

/** Call once eve accepted the message. Settled movements stay settled. */
export function markSent(
  principalId: string,
  movements: readonly Pick<UalaMovement, "ualaId">[],
  sessionId: string,
): void {
  const now = nowIso();
  withTransaction(openDb(), (database) => {
    const update = database.prepare(
      `UPDATE uala_movements
       SET status = 'sent', sent_at = ?, session_id = ?, attempts = attempts + 1
       WHERE principal_id = ? AND uala_id = ?
         AND status IN ('detected', 'sent')`,
    );
    for (const { ualaId } of movements) {
      update.run(now, sessionId, principalId, ualaId);
    }
  });
}

function settle(
  principalId: string,
  ualaIds: Iterable<string>,
  status: "recorded" | "discarded",
): string[] {
  const now = nowIso();
  return withTransaction(openDb(), (database) => {
    const update = database.prepare(
      `UPDATE uala_movements SET status = ?, settled_at = ?
       WHERE principal_id = ? AND uala_id = ?
         AND status IN ('detected', 'sent')`,
    );
    return [...ualaIds].filter(
      (ualaId) => update.run(status, now, principalId, ualaId).changes === 1,
    );
  });
}

/**
 * The movements' uala-ids are on the ledger remote. Unknown and already
 * settled ids are ignored; returns the ones that changed.
 */
export function markRecorded(
  principalId: string,
  ualaIds: Iterable<string>,
): string[] {
  return settle(principalId, ualaIds, "recorded");
}

/** The user dismissed the movements. Returns the ids that changed. */
export function markDiscarded(
  principalId: string,
  ualaIds: Iterable<string>,
): string[] {
  return settle(principalId, ualaIds, "discarded");
}

/**
 * Drops the bank data of movements settled before `before` (ISO time), of all
 * users. Keys stay, as they are what prevents a second delivery. Returns how
 * many rows were trimmed.
 */
export function pruneSettled(before: string): number {
  const { changes } = openDb()
    .prepare(
      `UPDATE uala_movements SET payload = NULL
       WHERE status IN ('recorded', 'discarded')
         AND settled_at < ? AND payload IS NOT NULL`,
    )
    .run(before);
  return Number(changes);
}

/** Drops every movement and sync row of a user (baja). */
export function deleteMovementData(principalId: string): void {
  withTransaction(openDb(), (database) => {
    for (const table of [
      "uala_movements",
      "uala_sync_state",
      "uala_seen_transactions",
    ]) {
      if (tableExists(database, table)) {
        database
          .prepare(`DELETE FROM ${table} WHERE principal_id = ?`)
          .run(principalId);
      }
    }
  });
}
