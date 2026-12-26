import crypto from "node:crypto";
import { log, type LogFields } from "./log.ts";
import {
  deleteConnection,
  getConnection,
  getOAuthClientById,
  getOAuthClientByRedirectUri,
  markAccessTokenExpired,
  markConnectionError,
  markConnectionReauth,
  releaseRefreshLock,
  saveConnection,
  saveOAuthClient,
  tryAcquireRefreshLock,
  updateConnectionTokens,
  type UalaConnectionRecord,
  type UalaOAuthClientRecord,
} from "./uala-store.ts";

export const UALA_BASE_URL = "https://mcp.uala.bank";
export const UALA_MCP_URL = `${UALA_BASE_URL}/mcp`;
export const UALA_READ_SCOPE =
  "accounts:read cards:read investments:read bill_payments:read exchange:read";

export const UALA_TOOL_ALLOWLIST = [
  "get_balance",
  "get_account_remuneration",
  "get_recent_transactions",
  "get_transaction_detail",
  "get_credit_card_transactions",
  "get_fci_balance",
  "get_fci_performance",
] as const;

// The cron polls every 15 minutes. Keep more than one interval of margin so
// the refresh happens while the refresh grant is still valid, instead of
// waking up after the access token (and possibly the grant) already expired.
const REFRESH_MARGIN_MS = 20 * 60_000;
const REFRESH_LOCK_TTL_MS = 60_000;
const REFRESH_LOCK_POLL_MS = 100;
const REFRESH_LOCK_WAIT_MS = 90_000;
const DEFAULT_TOKEN_TTL_SECONDS = 3600;
const HTTP_TIMEOUT_MS = 15_000;

export class UalaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UalaError";
  }
}

export class UalaNotConnectedError extends UalaError {
  constructor(principalId: string) {
    super(
      `Ualá no está conectada para ${principalId}. Corré el alta manual: node scripts/uala.ts authorize --principal ${principalId}`,
    );
    this.name = "UalaNotConnectedError";
  }
}

export class UalaReauthRequiredError extends UalaError {
  constructor(principalId: string, detail?: string) {
    super(
      `La conexión con Ualá de ${principalId} requiere reconectar${
        detail ? ` (${detail})` : ""
      }. Corré: node scripts/uala.ts authorize --principal ${principalId}`,
    );
    this.name = "UalaReauthRequiredError";
  }
}

function markReauth(
  principalId: string,
  reason: string,
  fields: LogFields = {},
): void {
  markConnectionReauth(principalId, reason);
  log.error({
    event: "uala.reauth_required",
    principalId,
    reason,
    ...fields,
  });
}

function summarizeOAuthError(text: string): LogFields {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const fields: LogFields = {};
    if (typeof parsed.error === "string") {
      fields.oauthError = parsed.error.slice(0, 100);
    }
    if (typeof parsed.error_description === "string") {
      fields.oauthErrorDescription = parsed.error_description.slice(0, 200);
    }
    return fields;
  } catch {
    return {};
  }
}

type FetchImpl = typeof fetch;

type OAuthMetadata = {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint?: string;
  scopes_supported?: string[];
};

type ProtectedResourceMetadata = {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
};

type TokenResponse = {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
};

type McpResponse = {
  status: number;
  headers: Headers;
  text: string;
};

async function httpFetch(
  fetchImpl: FetchImpl,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  return await fetchImpl(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
}

async function fetchJson<T>(
  fetchImpl: FetchImpl,
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await httpFetch(fetchImpl, url, {
    ...init,
    headers: { accept: "application/json", ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new UalaError(
      `Ualá respondió ${res.status} en ${new URL(url).pathname}: ${text.slice(0, 300)}`,
    );
  }
  return JSON.parse(text) as T;
}

export async function getUalaMetadata(
  fetchImpl: FetchImpl = fetch,
): Promise<{ oauth: OAuthMetadata; resource: ProtectedResourceMetadata }> {
  const [oauth, resource] = await Promise.all([
    fetchJson<OAuthMetadata>(
      fetchImpl,
      `${UALA_BASE_URL}/.well-known/oauth-authorization-server`,
    ),
    fetchJson<ProtectedResourceMetadata>(
      fetchImpl,
      `${UALA_BASE_URL}/.well-known/oauth-protected-resource/mcp`,
    ),
  ]);
  return { oauth, resource };
}

export async function ensureClientForRedirect(
  redirectUri: string,
  fetchImpl: FetchImpl = fetch,
): Promise<UalaOAuthClientRecord> {
  const existing = getOAuthClientByRedirectUri(redirectUri);
  if (existing) {
    return existing;
  }
  const { oauth } = await getUalaMetadata(fetchImpl);
  const registration = await fetchJson<Record<string, unknown>>(
    fetchImpl,
    oauth.registration_endpoint,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "nook self-hosted",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: UALA_READ_SCOPE,
      }),
    },
  );
  const clientId = registration.client_id;
  if (typeof clientId !== "string" || clientId.length === 0) {
    throw new UalaError("El registro dinámico de Ualá no devolvió client_id.");
  }
  const clientSecret =
    typeof registration.client_secret === "string"
      ? registration.client_secret
      : null;
  saveOAuthClient({
    clientId,
    redirectUri,
    clientSecret,
    registration,
  });
  log.info({ event: "uala.client_registered", redirectUri });
  return {
    clientId,
    redirectUri,
    clientSecret,
    registration,
    createdAt: new Date().toISOString(),
  };
}

export async function startUalaAuthorization(input: {
  principalId: string;
  redirectUri: string;
  fetchImpl?: FetchImpl;
}): Promise<{
  url: string;
  state: string;
  verifier: string;
  redirectUri: string;
  client: UalaOAuthClientRecord;
}> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const [{ oauth }, client] = await Promise.all([
    getUalaMetadata(fetchImpl),
    ensureClientForRedirect(input.redirectUri, fetchImpl),
  ]);
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto
    .createHash("sha256")
    .update(verifier)
    .digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  const url = new URL(oauth.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", UALA_READ_SCOPE);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", UALA_MCP_URL);
  return {
    url: url.toString(),
    state,
    verifier,
    redirectUri: input.redirectUri,
    client,
  };
}

function positiveNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

function jwtExpirationMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1] ?? "", "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const exp = positiveNumber(payload.exp);
    return exp === null ? null : exp * 1000;
  } catch {
    return null;
  }
}

function expiresAtFrom(expiresIn: unknown, accessToken?: string): number {
  const candidates: number[] = [];
  const seconds = positiveNumber(expiresIn);
  if (seconds !== null) {
    candidates.push(Date.now() + seconds * 1000);
  }
  if (accessToken) {
    const jwtExp = jwtExpirationMs(accessToken);
    if (jwtExp !== null) {
      candidates.push(jwtExp);
    }
  }
  return candidates.length > 0
    ? Math.min(...candidates)
    : Date.now() + DEFAULT_TOKEN_TTL_SECONDS * 1000;
}

function validateTokenResponse(raw: unknown): TokenResponse {
  if (typeof raw !== "object" || raw === null) {
    throw new UalaError("Respuesta de token inválida de Ualá.");
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.access_token !== "string" ||
    record.access_token.length === 0
  ) {
    throw new UalaError("Ualá no devolvió access_token.");
  }
  return {
    access_token: record.access_token,
    token_type:
      typeof record.token_type === "string" ? record.token_type : "Bearer",
    expires_in:
      typeof record.expires_in === "number" ? record.expires_in : undefined,
    refresh_token:
      typeof record.refresh_token === "string" && record.refresh_token.length > 0
        ? record.refresh_token
        : undefined,
    scope: typeof record.scope === "string" ? record.scope : undefined,
  };
}

export async function completeUalaAuthorization(input: {
  principalId: string;
  redirectUri: string;
  code: string;
  verifier: string;
  clientId?: string;
  fetchImpl?: FetchImpl;
}): Promise<{ scope: string; expiresAt: number }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const client = input.clientId
    ? getOAuthClientById(input.clientId)
    : getOAuthClientByRedirectUri(input.redirectUri);
  if (!client || client.redirectUri !== input.redirectUri) {
    throw new UalaError(
      "No hay un cliente OAuth registrado para esa redirect_uri.",
    );
  }
  const { oauth } = await getUalaMetadata(fetchImpl);
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: client.clientId,
    code_verifier: input.verifier,
    resource: UALA_MCP_URL,
  });
  if (client.clientSecret) {
    params.set("client_secret", client.clientSecret);
  }
  const res = await httpFetch(fetchImpl, oauth.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: params,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new UalaError(
      `Ualá rechazó el código de autorización (${res.status}): ${text.slice(0, 300)}`,
    );
  }
  const tokens = validateTokenResponse(JSON.parse(text));
  if (!tokens.refresh_token) {
    throw new UalaError("Ualá no devolvió refresh_token.");
  }
  const expiresAt = expiresAtFrom(tokens.expires_in, tokens.access_token);
  saveConnection({
    principalId: input.principalId,
    clientId: client.clientId,
    redirectUri: input.redirectUri,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    tokenType: tokens.token_type ?? "Bearer",
    scope: tokens.scope ?? UALA_READ_SCOPE,
    expiresAt,
  });
  log.info({
    event: "uala.connected",
    principalId: input.principalId,
    scope: tokens.scope ?? UALA_READ_SCOPE,
  });
  return { scope: tokens.scope ?? UALA_READ_SCOPE, expiresAt };
}

const tokenLocks = new Map<string, Promise<unknown>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withPrincipalLock<T>(
  principalId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = principalId;
  const previous = tokenLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    const lockToken = crypto.randomUUID();
    const lockStartedAt = Date.now();
    const deadline = lockStartedAt + REFRESH_LOCK_WAIT_MS;
    let waitedMs = 0;
    for (;;) {
      let acquired = false;
      try {
        acquired = tryAcquireRefreshLock(
          principalId,
          lockToken,
          REFRESH_LOCK_TTL_MS,
        );
      } catch (err) {
        log.warn({
          event: "uala.refresh_lock_retry",
          principalId,
          msg: err instanceof Error ? err.message : String(err),
        });
      }
      if (acquired) {
        if (waitedMs > 0) {
          log.info({
            event: "uala.refresh_lock_acquired",
            principalId,
            waitedMs: Date.now() - lockStartedAt,
          });
        }
        break;
      }
      if (waitedMs === 0) {
        log.info({
          event: "uala.refresh_lock_contended",
          principalId,
        });
      }
      waitedMs = Date.now() - lockStartedAt;
      if (Date.now() >= deadline) {
        log.error({
          event: "uala.refresh_lock_timeout",
          principalId,
          waitedMs,
        });
        throw new UalaError(
          `No se pudo obtener el lock de refresh de Ualá para ${principalId}.`,
        );
      }
      await sleep(
        REFRESH_LOCK_POLL_MS + Math.floor(Math.random() * REFRESH_LOCK_POLL_MS),
      );
    }
    try {
      return await fn();
    } finally {
      try {
        releaseRefreshLock(principalId, lockToken);
      } catch (err) {
        log.warn({
          event: "uala.refresh_lock_release_failed",
          principalId,
          msg: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });
  tokenLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (tokenLocks.get(key) === run) {
      tokenLocks.delete(key);
    }
  }
}

type ValidToken = { accessToken: string; expiresAt: number; scope: string };

async function refreshConnection(
  principalId: string,
  options: { force: boolean; rejectedAccessToken?: string },
  fetchImpl: FetchImpl,
): Promise<ValidToken> {
  return await withPrincipalLock(principalId, async () => {
    let connection = getConnection(principalId);
    if (!connection) {
      throw new UalaNotConnectedError(principalId);
    }
    if (connection.reauthRequiredAt) {
      throw new UalaReauthRequiredError(principalId, "requiere reautorización");
    }
    if (
      options.force &&
      options.rejectedAccessToken !== undefined &&
      connection.accessToken !== options.rejectedAccessToken &&
      connection.expiresAt > Date.now() + REFRESH_MARGIN_MS
    ) {
      // Another call already rotated past the token that got rejected.
      return {
        accessToken: connection.accessToken,
        expiresAt: connection.expiresAt,
        scope: connection.scope,
      };
    }
    if (
      !options.force &&
      connection.expiresAt > Date.now() + REFRESH_MARGIN_MS
    ) {
      return {
        accessToken: connection.accessToken,
        expiresAt: connection.expiresAt,
        scope: connection.scope,
      };
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const usedRefreshToken = connection.refreshToken;
      const client = getOAuthClientById(connection.clientId);
      if (!client) {
        markReauth(principalId, "cliente OAuth no encontrado", {
          attempt: attempt + 1,
          clientId: connection.clientId,
        });
        throw new UalaReauthRequiredError(
          principalId,
          "cliente OAuth no encontrado",
        );
      }
      const now = Date.now();
      log.info({
        event: "uala.token_refresh_attempt",
        principalId,
        attempt: attempt + 1,
        force: options.force,
        clientId: client.clientId,
        expiresAt: new Date(connection.expiresAt).toISOString(),
        msUntilExpiry: connection.expiresAt - now,
      });
      let oauth: OAuthMetadata;
      try {
        ({ oauth } = await getUalaMetadata(fetchImpl));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        markConnectionError(principalId, `metadata: ${message}`);
        log.warn({
          event: "uala.token_refresh_failed",
          principalId,
          attempt: attempt + 1,
          stage: "metadata",
          error: message,
        });
        throw new UalaError(`No se pudo obtener la metadata OAuth de Ualá: ${message}`);
      }
      const params = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: usedRefreshToken,
        client_id: client.clientId,
        resource: UALA_MCP_URL,
      });
      if (connection.scope) {
        params.set("scope", connection.scope);
      }
      if (client.clientSecret) {
        params.set("client_secret", client.clientSecret);
      }
      let res: Response;
      try {
        res = await httpFetch(fetchImpl, oauth.token_endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: params,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        markConnectionError(principalId, `refresh: ${message}`);
        log.warn({
          event: "uala.token_refresh_failed",
          principalId,
          attempt: attempt + 1,
          stage: "token_request",
          error: message,
        });
        throw new UalaError(`No se pudo renovar el acceso a Ualá: ${message}`);
      }
      const text = await res.text();
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        const oauthError = summarizeOAuthError(text);
        const latest = getConnection(principalId);
        if (latest && latest.refreshToken !== usedRefreshToken) {
          // The grant was rotated by another process while our request was in
          // flight. Retry with the newer refresh token instead of marking the
          // connection as revoked (which would disable the cron).
          log.warn({
            event: "uala.token_refresh_stale_rotation",
            principalId,
            attempt: attempt + 1,
            status: res.status,
            ...oauthError,
            latestReauthRequired: Boolean(latest.reauthRequiredAt),
            latestExpiresAt: new Date(latest.expiresAt).toISOString(),
          });
          if (latest.reauthRequiredAt) {
            throw new UalaReauthRequiredError(
              principalId,
              "requiere reautorización",
            );
          }
          if (latest.expiresAt > Date.now() + REFRESH_MARGIN_MS) {
            return {
              accessToken: latest.accessToken,
              expiresAt: latest.expiresAt,
              scope: latest.scope,
            };
          }
          connection = latest;
          continue;
        }
        const reason = `refresh rechazado (${res.status})`;
        log.error({
          event: "uala.token_refresh_rejected",
          principalId,
          attempt: attempt + 1,
          status: res.status,
          ...oauthError,
        });
        markReauth(principalId, reason, {
          attempt: attempt + 1,
          status: res.status,
          ...oauthError,
        });
        throw new UalaReauthRequiredError(principalId, reason);
      }
      if (!res.ok) {
        const reason = `refresh ${res.status}`;
        const oauthError = summarizeOAuthError(text);
        markConnectionError(principalId, `${reason}: ${text.slice(0, 200)}`);
        log.warn({
          event: "uala.token_refresh_failed",
          principalId,
          attempt: attempt + 1,
          stage: "token_response",
          status: res.status,
          ...oauthError,
        });
        throw new UalaError(
          `Ualá respondió ${res.status} al renovar el token: ${text.slice(0, 200)}`,
        );
      }
      const tokens = validateTokenResponse(JSON.parse(text));
      const nextRefreshToken = tokens.refresh_token ?? connection.refreshToken;
      const expiresAt = expiresAtFrom(tokens.expires_in, tokens.access_token);
      const scope = tokens.scope ?? connection.scope;
      updateConnectionTokens(principalId, {
        accessToken: tokens.access_token,
        refreshToken: nextRefreshToken,
        expiresAt,
        scope,
      });
      log.info({
        event: "uala.token_refreshed",
        principalId,
        attempt: attempt + 1,
        refreshRotated: Boolean(tokens.refresh_token),
        expiresAt: new Date(expiresAt).toISOString(),
        expiresInMs: expiresAt - Date.now(),
      });
      return { accessToken: tokens.access_token, expiresAt, scope };
    }
    throw new UalaError("No se pudo renovar el acceso a Ualá.");
  });
}

export async function getValidAccessToken(
  principalId: string,
  options: {
    forceRefresh?: boolean;
    rejectedAccessToken?: string;
    fetchImpl?: FetchImpl;
  } = {},
): Promise<ValidToken> {
  const connection = getConnection(principalId);
  if (!connection) {
    throw new UalaNotConnectedError(principalId);
  }
  if (connection.reauthRequiredAt) {
    throw new UalaReauthRequiredError(principalId, "requiere reautorización");
  }
  if (
    !options.forceRefresh &&
    connection.expiresAt > Date.now() + REFRESH_MARGIN_MS
  ) {
    return {
      accessToken: connection.accessToken,
      expiresAt: connection.expiresAt,
      scope: connection.scope,
    };
  }
  if (
    options.forceRefresh &&
    options.rejectedAccessToken !== undefined &&
    connection.accessToken !== options.rejectedAccessToken &&
    connection.expiresAt > Date.now() + REFRESH_MARGIN_MS
  ) {
    return {
      accessToken: connection.accessToken,
      expiresAt: connection.expiresAt,
      scope: connection.scope,
    };
  }
  return await refreshConnection(
    principalId,
    {
      force: Boolean(options.forceRefresh),
      rejectedAccessToken: options.rejectedAccessToken,
    },
    options.fetchImpl ?? fetch,
  );
}

export async function forceAccessTokenRefresh(
  principalId: string,
): Promise<void> {
  markAccessTokenExpired(principalId);
  log.info({ event: "uala.token_evicted", principalId });
}

export async function revokeUalaConnection(
  principalId: string,
  fetchImpl: FetchImpl = fetch,
): Promise<{ revokedRemote: boolean; hadConnection: boolean }> {
  const connection = getConnection(principalId);
  if (!connection) {
    return { revokedRemote: false, hadConnection: false };
  }
  const client = getOAuthClientById(connection.clientId);
  let revokedRemote = false;
  try {
    const { oauth } = await getUalaMetadata(fetchImpl);
    if (oauth.revocation_endpoint && client) {
      const params = new URLSearchParams({
        token: connection.refreshToken,
        token_type_hint: "refresh_token",
        client_id: client.clientId,
      });
      if (client.clientSecret) {
        params.set("client_secret", client.clientSecret);
      }
      const res = await httpFetch(fetchImpl, oauth.revocation_endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: params,
      });
      revokedRemote = res.ok;
    }
  } catch (err) {
    log.warn({
      event: "uala.revoke_remote_failed",
      principalId,
      msg: err instanceof Error ? err.message : String(err),
    });
  }
  deleteConnection(principalId);
  log.info({ event: "uala.revoked", principalId, revokedRemote });
  return { revokedRemote, hadConnection: true };
}

type McpSession = {
  sessionId: string | null;
  token: string;
};

function parseJsonRpc(
  text: string,
  contentType: string,
  expectedId?: number,
): Record<string, unknown> | null {
  if (contentType.includes("text/event-stream")) {
    let fallback: Record<string, unknown> | null = null;
    for (const block of text.split(/\r?\n\r?\n/u)) {
      const data = block
        .split(/\r?\n/u)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!data) {
        continue;
      }
      try {
        const parsed = JSON.parse(data) as unknown;
        if (typeof parsed === "object" && parsed !== null) {
          const record = parsed as Record<string, unknown>;
          if (expectedId !== undefined && record.id === expectedId) {
            return record;
          }
          fallback = record;
        }
      } catch {
        // Ignore heartbeat or non-JSON SSE data.
      }
    }
    return fallback;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function mcpPost(
  fetchImpl: FetchImpl,
  session: McpSession,
  payload: Record<string, unknown>,
): Promise<McpResponse> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${session.token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (session.sessionId) {
    headers["mcp-session-id"] = session.sessionId;
  }
  const res = await httpFetch(fetchImpl, UALA_MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const sessionId = res.headers.get("mcp-session-id") ?? session.sessionId;
  if (sessionId) {
    session.sessionId = sessionId;
  }
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function extractToolResult(
  message: Record<string, unknown>,
): unknown {
  const result = message.result as Record<string, unknown> | undefined;
  if (!result) {
    const error = message.error as Record<string, unknown> | undefined;
    if (error) {
      throw new UalaError(
        `Ualá MCP devolvió un error: ${String(error.message ?? "desconocido")}`,
      );
    }
    throw new UalaError("Respuesta MCP de Ualá sin result.");
  }
  const content = Array.isArray(result.content)
    ? (result.content as Array<Record<string, unknown>>)
    : [];
  const textParts = content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text));
  if (result.isError === true) {
    throw new UalaError(
      `Ualá MCP: ${textParts.join(" ").slice(0, 500) || "la tool falló"}`,
    );
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  if (textParts.length === 1) {
    const text = textParts[0] ?? "";
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  if (textParts.length > 1) {
    return textParts;
  }
  return null;
}

async function runWithMcpToken<T>(
  principalId: string,
  fn: (session: McpSession) => Promise<T>,
  fetchImpl: FetchImpl,
): Promise<T> {
  let tokenInfo = await getValidAccessToken(principalId, { fetchImpl });
  const attempt = async (token: string): Promise<T> => {
    const session: McpSession = { sessionId: null, token };
    const init = await mcpPost(fetchImpl, session, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "nook", version: "0.1.0" },
      },
    });
    if (init.status === 401) {
      throw new UalaUnauthorizedError();
    }
    if (init.status !== 200) {
      throw new UalaError(
        `Ualá MCP initialize respondió ${init.status}: ${init.text.slice(0, 300)}`,
      );
    }
    await mcpPost(fetchImpl, session, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    return await fn(session);
  };
  try {
    return await attempt(tokenInfo.accessToken);
  } catch (err) {
    if (!(err instanceof UalaUnauthorizedError)) {
      throw err;
    }
    log.warn({
      event: "uala.mcp_unauthorized",
      principalId,
      tokenExpiresAt: new Date(tokenInfo.expiresAt).toISOString(),
      msUntilExpiry: tokenInfo.expiresAt - Date.now(),
      forcedRefresh: true,
    });
    tokenInfo = await getValidAccessToken(principalId, {
      forceRefresh: true,
      rejectedAccessToken: tokenInfo.accessToken,
      fetchImpl,
    });
    try {
      const value = await attempt(tokenInfo.accessToken);
      log.info({
        event: "uala.mcp_retry_succeeded",
        principalId,
        tokenExpiresAt: new Date(tokenInfo.expiresAt).toISOString(),
      });
      return value;
    } catch (retryErr) {
      if (retryErr instanceof UalaUnauthorizedError) {
        const latest = getConnection(principalId);
        if (
          latest &&
          latest.accessToken !== tokenInfo.accessToken &&
          !latest.reauthRequiredAt &&
          latest.expiresAt > Date.now() + REFRESH_MARGIN_MS
        ) {
          log.warn({
            event: "uala.mcp_stale_token_retry",
            principalId,
            latestTokenExpiresAt: new Date(latest.expiresAt).toISOString(),
          });
          try {
            const value = await attempt(latest.accessToken);
            log.info({
              event: "uala.mcp_retry_succeeded",
              principalId,
              tokenExpiresAt: new Date(latest.expiresAt).toISOString(),
            });
            return value;
          } catch (finalErr) {
            if (!(finalErr instanceof UalaUnauthorizedError)) {
              throw finalErr;
            }
            tokenInfo = {
              accessToken: latest.accessToken,
              expiresAt: latest.expiresAt,
              scope: latest.scope,
            };
          }
        }
        const current = getConnection(principalId);
        if (!current || current.accessToken === tokenInfo.accessToken) {
          markReauth(principalId, "token rechazado por Ualá MCP", {
            tokenExpiresAt: new Date(tokenInfo.expiresAt).toISOString(),
          });
        } else {
          log.warn({
            event: "uala.mcp_token_rejected_without_reauth",
            principalId,
            reason: "el token cambió en la DB durante el reintento",
          });
        }
        throw new UalaReauthRequiredError(
          principalId,
          "token rechazado por Ualá MCP",
        );
      }
      throw retryErr;
    }
  }
}

class UalaUnauthorizedError extends Error {}

export async function callUalaTool<T = unknown>(
  principalId: string,
  toolName: string,
  args: Record<string, unknown> = {},
  options: { fetchImpl?: FetchImpl } = {},
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  return await runWithMcpToken(
    principalId,
    async (session) => {
      const res = await mcpPost(fetchImpl, session, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      if (res.status === 401) {
        throw new UalaUnauthorizedError();
      }
      if (res.status !== 200) {
        throw new UalaError(
          `Ualá MCP ${toolName} respondió ${res.status}: ${res.text.slice(0, 300)}`,
        );
      }
      const message = parseJsonRpc(
        res.text,
        res.headers.get("content-type") ?? "",
        2,
      );
      if (!message) {
        throw new UalaError(`Respuesta MCP inválida de Ualá en ${toolName}.`);
      }
      return extractToolResult(message) as T;
    },
    fetchImpl,
  );
}

export async function listUalaTools(
  principalId: string,
  options: { fetchImpl?: FetchImpl } = {},
): Promise<Array<{ name: string; description?: string }>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  return await runWithMcpToken(
    principalId,
    async (session) => {
      const res = await mcpPost(fetchImpl, session, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      });
      if (res.status === 401) {
        throw new UalaUnauthorizedError();
      }
      if (res.status !== 200) {
        throw new UalaError(
          `Ualá MCP tools/list respondió ${res.status}: ${res.text.slice(0, 300)}`,
        );
      }
      const message = parseJsonRpc(
        res.text,
        res.headers.get("content-type") ?? "",
        2,
      );
      const result = message?.result as Record<string, unknown> | undefined;
      const tools = Array.isArray(result?.tools)
        ? (result.tools as Array<Record<string, unknown>>)
        : [];
      return tools.map((tool) => ({
        name: String(tool.name),
        description:
          typeof tool.description === "string" ? tool.description : undefined,
      }));
    },
    fetchImpl,
  );
}

export function activeConnectionOrThrow(
  principalId: string,
): UalaConnectionRecord {
  const connection = getConnection(principalId);
  if (!connection) {
    throw new UalaNotConnectedError(principalId);
  }
  if (connection.reauthRequiredAt) {
    throw new UalaReauthRequiredError(principalId, "requiere reautorización");
  }
  return connection;
}
