import { DatabaseSync } from "node:sqlite";
import { decryptToken, encryptToken } from "./uala-crypto.ts";

/**
 * Durable storage for Ualá OAuth clients, per-user connections, and the
 * poller's seen-transaction bookkeeping. Lives in the same SQLite file as the
 * user registry (NOOK_DB_PATH) so it survives session wipes and deploys.
 */

export type UalaOAuthClientRecord = {
  clientId: string;
  redirectUri: string;
  clientSecret: string | null;
  registration: Record<string, unknown>;
  createdAt: string;
};

export type UalaConnectionRecord = {
  principalId: string;
  clientId: string;
  redirectUri: string;
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  scope: string;
  expiresAt: number;
  connectedAt: string;
  updatedAt: string;
  reauthRequiredAt: string | null;
  lastError: string | null;
};

export type UalaSyncState = {
  principalId: string;
  source: string;
  initializedAt: string;
  lastPolledAt: string;
  lastError: string | null;
};

const DB_PATH = process.env.NOOK_DB_PATH ?? "./nook.db";

let db: DatabaseSync | undefined;

function openDb(): DatabaseSync {
  if (db) {
    return db;
  }
  const opened = new DatabaseSync(DB_PATH);
  opened.exec("PRAGMA busy_timeout = 5000");
  opened.exec(`
    CREATE TABLE IF NOT EXISTS uala_oauth_clients (
      client_id         TEXT PRIMARY KEY,
      redirect_uri      TEXT NOT NULL,
      client_secret     TEXT,
      registration_json TEXT NOT NULL,
      created_at        TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_uala_clients_redirect
      ON uala_oauth_clients (redirect_uri);
    CREATE TABLE IF NOT EXISTS uala_connections (
      principal_id       TEXT PRIMARY KEY,
      client_id          TEXT NOT NULL,
      redirect_uri       TEXT NOT NULL,
      access_token       TEXT NOT NULL,
      refresh_token      TEXT NOT NULL,
      token_type         TEXT NOT NULL,
      scope              TEXT NOT NULL,
      expires_at         INTEGER NOT NULL,
      connected_at       TEXT NOT NULL,
      updated_at         TEXT NOT NULL,
      reauth_required_at TEXT,
      last_error         TEXT
    );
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
    CREATE TABLE IF NOT EXISTS uala_refresh_locks (
      principal_id TEXT PRIMARY KEY,
      lock_token   TEXT NOT NULL,
      expires_at   INTEGER NOT NULL
    );
  `);
  db = opened;
  return opened;
}

function nowIso(): string {
  return new Date().toISOString();
}

function withTransaction<T>(fn: (database: DatabaseSync) => T): T {
  const database = openDb();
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

export function saveOAuthClient(input: {
  clientId: string;
  redirectUri: string;
  clientSecret?: string | null;
  registration: Record<string, unknown>;
}): void {
  const registration = { ...input.registration };
  delete registration.client_secret;
  const secret = input.clientSecret
    ? encryptToken(input.clientSecret)
    : null;
  openDb()
    .prepare(
      `INSERT INTO uala_oauth_clients
         (client_id, redirect_uri, client_secret, registration_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      input.clientId,
      input.redirectUri,
      secret,
      JSON.stringify(registration),
      nowIso(),
    );
}

function rowToClient(row: Record<string, unknown>): UalaOAuthClientRecord {
  const storedSecret =
    typeof row.client_secret === "string" && row.client_secret.length > 0
      ? row.client_secret
      : null;
  return {
    clientId: String(row.client_id),
    redirectUri: String(row.redirect_uri),
    clientSecret: storedSecret ? decryptToken(storedSecret) : null,
    registration: JSON.parse(String(row.registration_json)) as Record<
      string,
      unknown
    >,
    createdAt: String(row.created_at),
  };
}

export function getOAuthClientByRedirectUri(
  redirectUri: string,
): UalaOAuthClientRecord | null {
  const row = openDb()
    .prepare(
      `SELECT * FROM uala_oauth_clients
       WHERE redirect_uri = ?
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .get(redirectUri);
  return row ? rowToClient(row as Record<string, unknown>) : null;
}

export function getOAuthClientById(
  clientId: string,
): UalaOAuthClientRecord | null {
  const row = openDb()
    .prepare("SELECT * FROM uala_oauth_clients WHERE client_id = ?")
    .get(clientId);
  return row ? rowToClient(row as Record<string, unknown>) : null;
}

export function saveConnection(input: {
  principalId: string;
  clientId: string;
  redirectUri: string;
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  scope: string;
  expiresAt: number;
}): void {
  const now = nowIso();
  openDb()
    .prepare(
      `INSERT INTO uala_connections
         (principal_id, client_id, redirect_uri, access_token, refresh_token,
          token_type, scope, expires_at, connected_at, updated_at,
          reauth_required_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
       ON CONFLICT(principal_id) DO UPDATE SET
         client_id = excluded.client_id,
         redirect_uri = excluded.redirect_uri,
         access_token = excluded.access_token,
         refresh_token = excluded.refresh_token,
         token_type = excluded.token_type,
         scope = excluded.scope,
         expires_at = excluded.expires_at,
         connected_at = excluded.connected_at,
         updated_at = excluded.updated_at,
         reauth_required_at = NULL,
         last_error = NULL`,
    )
    .run(
      input.principalId,
      input.clientId,
      input.redirectUri,
      encryptToken(input.accessToken),
      encryptToken(input.refreshToken),
      input.tokenType,
      input.scope,
      input.expiresAt,
      now,
      now,
    );
}

function rowToConnection(row: Record<string, unknown>): UalaConnectionRecord {
  return {
    principalId: String(row.principal_id),
    clientId: String(row.client_id),
    redirectUri: String(row.redirect_uri),
    accessToken: decryptToken(String(row.access_token)),
    refreshToken: decryptToken(String(row.refresh_token)),
    tokenType: String(row.token_type),
    scope: String(row.scope),
    expiresAt: Number(row.expires_at),
    connectedAt: String(row.connected_at),
    updatedAt: String(row.updated_at),
    reauthRequiredAt:
      typeof row.reauth_required_at === "string"
        ? row.reauth_required_at
        : null,
    lastError: typeof row.last_error === "string" ? row.last_error : null,
  };
}

export function getConnection(
  principalId: string,
): UalaConnectionRecord | null {
  const row = openDb()
    .prepare("SELECT * FROM uala_connections WHERE principal_id = ?")
    .get(principalId);
  return row ? rowToConnection(row as Record<string, unknown>) : null;
}

export function hasActiveConnection(principalId: string): boolean {
  const row = openDb()
    .prepare(
      `SELECT 1 AS ok FROM uala_connections
       WHERE principal_id = ? AND reauth_required_at IS NULL`,
    )
    .get(principalId);
  return Boolean(row);
}

export function listActiveConnectionPrincipals(): string[] {
  return openDb()
    .prepare(
      `SELECT principal_id FROM uala_connections
       WHERE reauth_required_at IS NULL
       ORDER BY principal_id`,
    )
    .all()
    .map((row) => String((row as Record<string, unknown>).principal_id));
}

export function updateConnectionTokens(
  principalId: string,
  input: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scope?: string;
  },
): void {
  const now = nowIso();
  openDb()
    .prepare(
      `UPDATE uala_connections
       SET access_token = ?, refresh_token = ?, expires_at = ?,
           scope = COALESCE(?, scope), updated_at = ?,
           reauth_required_at = NULL, last_error = NULL
       WHERE principal_id = ?`,
    )
    .run(
      encryptToken(input.accessToken),
      encryptToken(input.refreshToken),
      input.expiresAt,
      input.scope ?? null,
      now,
      principalId,
    );
}

export function markConnectionReauth(
  principalId: string,
  errorMessage: string,
): void {
  const now = nowIso();
  openDb()
    .prepare(
      `UPDATE uala_connections
       SET reauth_required_at = COALESCE(reauth_required_at, ?),
           updated_at = ?, last_error = ?
       WHERE principal_id = ?`,
    )
    .run(now, now, errorMessage.slice(0, 500), principalId);
}

export function markConnectionError(
  principalId: string,
  errorMessage: string,
): void {
  openDb()
    .prepare(
      `UPDATE uala_connections
       SET last_error = ?, updated_at = ?
       WHERE principal_id = ?`,
    )
    .run(errorMessage.slice(0, 500), nowIso(), principalId);
}

export function clearConnectionError(principalId: string): void {
  openDb()
    .prepare(
      `UPDATE uala_connections SET last_error = NULL, updated_at = ?
       WHERE principal_id = ?`,
    )
    .run(nowIso(), principalId);
}

export function markAccessTokenExpired(principalId: string): void {
  openDb()
    .prepare(
      `UPDATE uala_connections SET expires_at = 0, updated_at = ?
       WHERE principal_id = ?`,
    )
    .run(nowIso(), principalId);
}

/**
 * Cross-process refresh mutex. Refresh tokens are rotated on use, so two
 * processes (server + CLI, overlapping deploys, separate workers) refreshing
 * the same grant concurrently would make one of them reuse a dead token and
 * permanently mark the connection as needing re-auth.
 */
export function tryAcquireRefreshLock(
  principalId: string,
  lockToken: string,
  ttlMs: number,
): boolean {
  const now = Date.now();
  const expiresAt = now + ttlMs;
  return withTransaction((database) => {
    const existing = database
      .prepare(
        `SELECT lock_token, expires_at FROM uala_refresh_locks
         WHERE principal_id = ?`,
      )
      .get(principalId) as Record<string, unknown> | undefined;
    if (
      existing &&
      String(existing.lock_token) !== lockToken &&
      Number(existing.expires_at) > now
    ) {
      return false;
    }
    database
      .prepare(
        `INSERT INTO uala_refresh_locks (principal_id, lock_token, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT(principal_id) DO UPDATE SET
           lock_token = excluded.lock_token,
           expires_at = excluded.expires_at`,
      )
      .run(principalId, lockToken, expiresAt);
    return true;
  });
}

export function releaseRefreshLock(
  principalId: string,
  lockToken: string,
): void {
  openDb()
    .prepare(
      `DELETE FROM uala_refresh_locks
       WHERE principal_id = ? AND lock_token = ?`,
    )
    .run(principalId, lockToken);
}

export function deleteConnection(principalId: string): void {
  openDb()
    .prepare("DELETE FROM uala_connections WHERE principal_id = ?")
    .run(principalId);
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
  withTransaction((database) => {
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
  withTransaction((database) => {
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
