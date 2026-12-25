import type { DatabaseSync } from "node:sqlite";
import { openNookDb, withTransaction } from "../db.ts";
import { decryptToken, encryptToken, tokenContext } from "./crypto.ts";

/** Ualá OAuth clients and per-user connections, stored in nook.db. */

export type UalaOAuthClientRecord = {
  clientId: string;
  redirectUri: string;
  clientSecret: string | null;
};

/** What can be read about a connection without NOOK_TOKEN_KEY. */
export type UalaConnectionInfo = {
  principalId: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  expiresAt: number;
  connectedAt: string;
  updatedAt: string;
  reauthRequiredAt: string | null;
  lastError: string | null;
  /**
   * Changes every time tokens are written. A slow refresh passes it back so it
   * cannot overwrite, or mark as dead, a grant that replaced the one it used.
   */
  grantVersion: string;
};

export type UalaConnectionRecord = UalaConnectionInfo & {
  accessToken: string;
  refreshToken: string;
};

let db: DatabaseSync | undefined;

function openDb(): DatabaseSync {
  if (db) {
    return db;
  }
  const opened = openNookDb();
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
      last_error         TEXT,
      reauth_notified_at TEXT
    );
    CREATE TABLE IF NOT EXISTS uala_refresh_leases (
      principal_id TEXT PRIMARY KEY,
      owner        TEXT NOT NULL,
      expires_at   INTEGER NOT NULL
    );
  `);
  addReauthNotifiedColumn(opened);
  db = opened;
  return opened;
}

/** Databases created before the column existed get it here. */
function addReauthNotifiedColumn(database: DatabaseSync): void {
  const isMissing = () =>
    !database
      .prepare("PRAGMA table_info(uala_connections)")
      .all()
      .some((column) => column.name === "reauth_notified_at");
  if (!isMissing()) {
    return;
  }
  // Checked again under the write lock: the CLI and the server may both be
  // opening the database for the first time after an upgrade.
  withTransaction(database, () => {
    if (isMissing()) {
      database.exec(
        "ALTER TABLE uala_connections ADD COLUMN reauth_notified_at TEXT",
      );
    }
  });
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Stores a registered client. Of the registration response only the scope
 * nook asked for is kept: the rest is unused and may contain secrets.
 */
export function saveOAuthClient(
  input: UalaOAuthClientRecord & { scope: string },
): void {
  openDb()
    .prepare(
      `INSERT OR REPLACE INTO uala_oauth_clients
         (client_id, redirect_uri, client_secret, registration_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      input.clientId,
      input.redirectUri,
      input.clientSecret
        ? encryptToken(
            input.clientSecret,
            tokenContext(input.clientId, "client_secret"),
          )
        : null,
      JSON.stringify({ scope: input.scope }),
      nowIso(),
    );
}

function rowToClient(row: Record<string, unknown>): UalaOAuthClientRecord {
  const clientId = String(row.client_id);
  return {
    clientId,
    redirectUri: String(row.redirect_uri),
    clientSecret: row.client_secret
      ? decryptToken(
          String(row.client_secret),
          tokenContext(clientId, "client_secret"),
        )
      : null,
  };
}

/**
 * Latest client registered for this redirect URI with exactly this scope. One
 * registered with other scopes, or with a secret that can no longer be
 * decrypted, is skipped so that a new one gets registered.
 */
export function findOAuthClient(
  redirectUri: string,
  scope: string,
): UalaOAuthClientRecord | null {
  const rows = openDb()
    .prepare(
      `SELECT * FROM uala_oauth_clients
       WHERE redirect_uri = ?
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(redirectUri);
  for (const row of rows) {
    try {
      const registration = JSON.parse(String(row.registration_json)) as {
        scope?: unknown;
      };
      if (sameScope(registration.scope, scope)) {
        return rowToClient(row);
      }
    } catch {
      // Unreadable client: keep looking.
    }
  }
  return null;
}

function sameScope(stored: unknown, wanted: string): boolean {
  const normalize = (scope: string) => scope.split(/\s+/u).sort().join(" ");
  return typeof stored === "string" && normalize(stored) === normalize(wanted);
}

export function getOAuthClientById(
  clientId: string,
): UalaOAuthClientRecord | null {
  const row = openDb()
    .prepare("SELECT * FROM uala_oauth_clients WHERE client_id = ?")
    .get(clientId);
  return row ? rowToClient(row) : null;
}

export function deleteOAuthClient(clientId: string): void {
  openDb()
    .prepare("DELETE FROM uala_oauth_clients WHERE client_id = ?")
    .run(clientId);
}

export function saveConnection(input: {
  principalId: string;
  clientId: string;
  redirectUri: string;
  accessToken: string;
  refreshToken: string;
  scope: string;
  expiresAt: number;
}): void {
  const now = nowIso();
  openDb()
    .prepare(
      `INSERT INTO uala_connections
         (principal_id, client_id, redirect_uri, access_token, refresh_token,
          token_type, scope, expires_at, connected_at, updated_at,
          reauth_required_at, last_error, reauth_notified_at)
       VALUES (?, ?, ?, ?, ?, 'Bearer', ?, ?, ?, ?, NULL, NULL, NULL)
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
         last_error = NULL,
         reauth_notified_at = NULL`,
    )
    .run(
      input.principalId,
      input.clientId,
      input.redirectUri,
      ...encryptPair(input.principalId, input),
      input.scope,
      input.expiresAt,
      now,
      now,
    );
}

function encryptPair(
  principalId: string,
  tokens: { accessToken: string; refreshToken: string },
): [string, string] {
  return [
    encryptToken(tokens.accessToken, tokenContext(principalId, "access_token")),
    encryptToken(
      tokens.refreshToken,
      tokenContext(principalId, "refresh_token"),
    ),
  ];
}

function selectConnection(
  principalId: string,
): Record<string, unknown> | undefined {
  return openDb()
    .prepare("SELECT * FROM uala_connections WHERE principal_id = ?")
    .get(principalId);
}

function rowToInfo(row: Record<string, unknown>): UalaConnectionInfo {
  return {
    principalId: String(row.principal_id),
    clientId: String(row.client_id),
    redirectUri: String(row.redirect_uri),
    scope: String(row.scope),
    expiresAt: Number(row.expires_at),
    connectedAt: String(row.connected_at),
    updatedAt: String(row.updated_at),
    reauthRequiredAt:
      typeof row.reauth_required_at === "string"
        ? row.reauth_required_at
        : null,
    lastError: typeof row.last_error === "string" ? row.last_error : null,
    grantVersion: String(row.refresh_token),
  };
}

export function getConnectionInfo(
  principalId: string,
): UalaConnectionInfo | null {
  const row = selectConnection(principalId);
  return row ? rowToInfo(row) : null;
}

/** Throws when NOOK_TOKEN_KEY is missing or is not the one used to encrypt. */
export function getConnection(
  principalId: string,
): UalaConnectionRecord | null {
  const row = selectConnection(principalId);
  return row
    ? {
        ...rowToInfo(row),
        accessToken: decryptToken(
          String(row.access_token),
          tokenContext(principalId, "access_token"),
        ),
        refreshToken: decryptToken(
          String(row.refresh_token),
          tokenContext(principalId, "refresh_token"),
        ),
      }
    : null;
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

/** Saves refreshed tokens. False when the grant was replaced or removed. */
export function updateConnectionTokens(
  principalId: string,
  grantVersion: string,
  input: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scope: string;
  },
): boolean {
  const { changes } = openDb()
    .prepare(
      `UPDATE uala_connections
       SET access_token = ?, refresh_token = ?, expires_at = ?,
           scope = ?, updated_at = ?,
           reauth_required_at = NULL, last_error = NULL,
           reauth_notified_at = NULL
       WHERE principal_id = ? AND refresh_token = ?`,
    )
    .run(
      ...encryptPair(principalId, input),
      input.expiresAt,
      input.scope,
      nowIso(),
      principalId,
      grantVersion,
    );
  return changes > 0;
}

/** Marks a dead grant. False when it was already replaced or removed. */
export function markConnectionReauth(
  principalId: string,
  reason: string,
  grantVersion: string,
): boolean {
  const now = nowIso();
  const { changes } = openDb()
    .prepare(
      `UPDATE uala_connections
       SET reauth_required_at = COALESCE(reauth_required_at, ?),
           updated_at = ?, last_error = ?
       WHERE principal_id = ? AND refresh_token = ?`,
    )
    .run(now, now, reason, principalId, grantVersion);
  return changes > 0;
}

/** Users who must reconnect and have not been told yet. */
export function listReauthPending(): string[] {
  return openDb()
    .prepare(
      `SELECT principal_id FROM uala_connections
       WHERE reauth_required_at IS NOT NULL AND reauth_notified_at IS NULL
       ORDER BY principal_id`,
    )
    .all()
    .map((row) => String(row.principal_id));
}

/** No-op if the user reconnected meanwhile, so the next expiry is notified. */
export function markReauthNotified(principalId: string): void {
  openDb()
    .prepare(
      `UPDATE uala_connections SET reauth_notified_at = ?
       WHERE principal_id = ? AND reauth_required_at IS NOT NULL`,
    )
    .run(nowIso(), principalId);
}

/** `message` must be a safe category, never a response body. */
export function markConnectionError(
  principalId: string,
  message: string,
): void {
  openDb()
    .prepare(
      `UPDATE uala_connections
       SET last_error = ?, updated_at = ?
       WHERE principal_id = ?`,
    )
    .run(message, nowIso(), principalId);
}

/**
 * Makes the next read refresh the access token. With `rejectedToken` it only
 * expires that one: if somebody already refreshed it, the new one stays.
 */
export function expireAccessToken(
  principalId: string,
  rejectedToken?: string,
): void {
  const connection = getConnection(principalId);
  if (
    !connection ||
    (rejectedToken !== undefined && connection.accessToken !== rejectedToken)
  ) {
    return;
  }
  openDb()
    .prepare(
      `UPDATE uala_connections SET expires_at = 0, updated_at = ?
       WHERE principal_id = ? AND refresh_token = ?`,
    )
    .run(nowIso(), principalId, connection.grantVersion);
}

export function deleteConnection(principalId: string): void {
  openDb()
    .prepare("DELETE FROM uala_connections WHERE principal_id = ?")
    .run(principalId);
}

/**
 * Takes the right to refresh a user's grant, across processes. One atomic
 * statement: it only succeeds if nobody holds the lease or it has expired, so
 * a crashed holder blocks the others for `ttlMs` at most.
 */
export function tryAcquireRefreshLease(
  principalId: string,
  owner: string,
  ttlMs: number,
): boolean {
  const now = Date.now();
  const { changes } = openDb()
    .prepare(
      `INSERT INTO uala_refresh_leases (principal_id, owner, expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT(principal_id) DO UPDATE SET
         owner = excluded.owner, expires_at = excluded.expires_at
       WHERE uala_refresh_leases.expires_at <= ?`,
    )
    .run(principalId, owner, now + ttlMs, now);
  return changes > 0;
}

export function releaseRefreshLease(principalId: string, owner: string): void {
  openDb()
    .prepare(
      "DELETE FROM uala_refresh_leases WHERE principal_id = ? AND owner = ?",
    )
    .run(principalId, owner);
}
