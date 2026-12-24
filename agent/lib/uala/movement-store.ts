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
  /** First failed poll since the last good one. */
  failingSince: string | null;
};

/** Failed turns after which a movement is no longer sent. */
export const MAX_FAILURES = 5;
const FIRST_RETRY_MS = 30 * 60 * 1000;

/**
 * 30 min, 2 h, 8 h, 32 h: rides out an outage of the model of over a day, and
 * a batch that always breaks its turn costs only a handful of them.
 */
function retryDelayMs(failures: number): number {
  return FIRST_RETRY_MS * 4 ** (failures - 1);
}

let db: DatabaseSync | undefined;

function tableExists(database: DatabaseSync, name: string): boolean {
  return (
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

/** Adds a column that databases created by an earlier version lack. */
function addColumn(
  database: DatabaseSync,
  table: string,
  name: string,
  type: string,
): void {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((column) => column.name === name)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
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
    CREATE TABLE IF NOT EXISTS uala_failed_deliveries (
      principal_id TEXT NOT NULL,
      delivery_id  TEXT NOT NULL,
      PRIMARY KEY (principal_id, delivery_id)
    );
  `);
  addColumn(database, "uala_sync_state", "history_floor", "INTEGER");
  addColumn(database, "uala_sync_state", "failing_since", "TEXT");
  addColumn(database, "uala_sync_state", "failure_notified_at", "TEXT");
  addColumn(database, "uala_movements", "delivery_id", "TEXT");
  addColumn(
    database,
    "uala_movements",
    "failures",
    "INTEGER NOT NULL DEFAULT 0",
  );
  addColumn(database, "uala_movements", "retry_at", "TEXT");
  addColumn(database, "uala_movements", "give_up_notified_at", "TEXT");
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
    failingSince:
      typeof row.failing_since === "string" ? row.failing_since : null,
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
  error: string,
): void {
  const now = nowIso();
  openDb()
    .prepare(
      `UPDATE uala_sync_state
       SET last_polled_at = ?, last_error = ?,
           failing_since = COALESCE(failing_since, ?)
       WHERE principal_id = ? AND source = ?`,
    )
    .run(now, error, now, principalId, source);
}

/** Sources failing since before `before` (ISO time) that nobody was told of. */
export function listFailingSources(
  principalId: string,
  before: string,
): UalaSource[] {
  return openDb()
    .prepare(
      `SELECT source FROM uala_sync_state
       WHERE principal_id = ? AND failing_since < ?
         AND failure_notified_at IS NULL
       ORDER BY source`,
    )
    .all(principalId, before)
    .map((row) => row.source as UalaSource);
}

/** Silences the sources until their next good poll. */
export function markFailureNotified(
  principalId: string,
  sources: readonly UalaSource[],
): void {
  const update = openDb().prepare(
    `UPDATE uala_sync_state SET failure_notified_at = ?
     WHERE principal_id = ? AND source = ? AND failing_since IS NOT NULL`,
  );
  for (const source of sources) {
    update.run(nowIso(), principalId, source);
  }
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
           failing_since = NULL,
           failure_notified_at = NULL,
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
    failures: Number(row.failures),
    retryAt: typeof row.retry_at === "string" ? row.retry_at : null,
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
 * Movements to send now, oldest first: the ones never sent and, given a
 * `currentSessionId`, the sent ones that session does not hold. Those lost
 * their uncommitted entries with an older session, or their turn failed. Null
 * means that no session is alive; without the option nothing is sent twice.
 */
export function listDeliverable(
  principalId: string,
  options: { limit: number; currentSessionId?: string | null; now?: Date },
): StoredMovement[] {
  const { limit, currentSessionId, now = new Date() } = options;
  const nowText = now.toISOString();
  return listUnsettled(principalId)
    .filter(
      ({ status, sessionId, failures, retryAt }) =>
        status === "detected" ||
        (currentSessionId !== undefined &&
          (sessionId === null || sessionId !== currentSessionId) &&
          failures < MAX_FAILURES &&
          (retryAt === null || retryAt <= nowText)),
    )
    .slice(0, Math.max(limit, 0));
}

/** Call once eve accepted the message. Settled movements stay settled. */
export function markSent(
  principalId: string,
  movements: readonly Pick<UalaMovement, "ualaId">[],
  sessionId: string,
  deliveryId: string | null = null,
): void {
  const now = nowIso();
  withTransaction(openDb(), (database) => {
    const update = database.prepare(
      `UPDATE uala_movements
       SET status = 'sent', sent_at = ?, session_id = ?, delivery_id = ?,
           retry_at = NULL, attempts = attempts + 1
       WHERE principal_id = ? AND uala_id = ?
         AND status IN ('detected', 'sent')`,
    );
    for (const { ualaId } of movements) {
      update.run(now, sessionId, deliveryId, principalId, ualaId);
    }
  });
}

/**
 * Notes deliveries whose turn failed. Kept apart from the movements because a
 * turn can fail before `markSent` has stored the delivery it consumed.
 */
export function recordFailedDeliveries(
  principalId: string,
  deliveryIds: readonly string[],
): void {
  const insert = openDb().prepare(
    `INSERT INTO uala_failed_deliveries (principal_id, delivery_id)
     VALUES (?, ?) ON CONFLICT DO NOTHING`,
  );
  for (const deliveryId of deliveryIds) {
    insert.run(principalId, deliveryId);
  }
}

/** The session died before finishing the turn of its latest delivery. */
export function failLastDelivery(principalId: string, sessionId: string): void {
  const row = openDb()
    .prepare(
      `SELECT delivery_id FROM uala_movements
       WHERE principal_id = ? AND session_id = ? AND status = 'sent'
         AND delivery_id IS NOT NULL
       ORDER BY sent_at DESC LIMIT 1`,
    )
    .get(principalId, sessionId);
  if (row) {
    recordFailedDeliveries(principalId, [String(row.delivery_id)]);
  }
}

/** Schedules the retry of the movements in failed deliveries. */
export function applyFailedDeliveries(principalId: string, now: Date): void {
  withTransaction(openDb(), (database) => {
    const failed = database
      .prepare(
        `SELECT m.uala_id, m.failures
         FROM uala_movements m JOIN uala_failed_deliveries f
           ON f.principal_id = m.principal_id AND f.delivery_id = m.delivery_id
         WHERE m.principal_id = ? AND m.status = 'sent'`,
      )
      .all(principalId);
    const update = database.prepare(
      `UPDATE uala_movements
       SET session_id = NULL, delivery_id = NULL, failures = ?, retry_at = ?
       WHERE principal_id = ? AND uala_id = ?`,
    );
    for (const row of failed) {
      const failures = Number(row.failures) + 1;
      const retryAt = new Date(now.getTime() + retryDelayMs(failures));
      update.run(
        failures,
        retryAt.toISOString(),
        principalId,
        String(row.uala_id),
      );
    }
    database
      .prepare("DELETE FROM uala_failed_deliveries WHERE principal_id = ?")
      .run(principalId);
  });
}

/** Movements that ran out of attempts and nobody was told of. */
export function listGivenUp(principalId: string): StoredMovement[] {
  const unnotified = new Set(
    openDb()
      .prepare(
        `SELECT uala_id FROM uala_movements
         WHERE principal_id = ? AND failures >= ?
           AND give_up_notified_at IS NULL`,
      )
      .all(principalId, MAX_FAILURES)
      .map((row) => String(row.uala_id)),
  );
  return listUnsettled(principalId).filter(({ ualaId }) =>
    unnotified.has(ualaId),
  );
}

export function markGiveUpNotified(
  principalId: string,
  movements: readonly Pick<UalaMovement, "ualaId">[],
): void {
  const update = openDb().prepare(
    `UPDATE uala_movements SET give_up_notified_at = ?
     WHERE principal_id = ? AND uala_id = ?`,
  );
  for (const { ualaId } of movements) {
    update.run(nowIso(), principalId, ualaId);
  }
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
      "uala_failed_deliveries",
      "uala_seen_transactions",
      // Session state (session-state.ts) names the user too.
      "nook_sessions",
    ]) {
      if (tableExists(database, table)) {
        database
          .prepare(`DELETE FROM ${table} WHERE principal_id = ?`)
          .run(principalId);
      }
    }
  });
}
