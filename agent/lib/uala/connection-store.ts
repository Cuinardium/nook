import type { DatabaseSync } from "node:sqlite";
import { openNookDb } from "../db.ts";
import { decryptToken, encryptToken } from "./crypto.ts";

/** Ualá OAuth clients and per-user connections, stored in nook.db. */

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
      last_error         TEXT
    );
  `);
  db = opened;
  return opened;
}

function nowIso(): string {
  return new Date().toISOString();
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

export function deleteConnection(principalId: string): void {
  openDb()
    .prepare("DELETE FROM uala_connections WHERE principal_id = ?")
    .run(principalId);
}
