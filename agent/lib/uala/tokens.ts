import { log } from "../log.ts";
import { REFRESH_MARGIN_MS, UALA_MCP_URL } from "./config.ts";
import {
  getConnection,
  getOAuthClientById,
  markAccessTokenExpired,
  markConnectionError,
  markConnectionReauth,
  updateConnectionTokens,
  type UalaConnectionRecord,
} from "./connection-store.ts";
import {
  UalaError,
  UalaNotConnectedError,
  UalaReauthRequiredError,
} from "./errors.ts";
import {
  expiresAtFrom,
  getUalaMetadata,
  httpFetch,
  validateTokenResponse,
  type FetchImpl,
} from "./oauth.ts";

const tokenLocks = new Map<string, Promise<unknown>>();

async function withPrincipalLock<T>(
  principalId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = principalId;
  const previous = tokenLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  tokenLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (tokenLocks.get(key) === run) {
      tokenLocks.delete(key);
    }
  }
}

async function refreshConnection(
  principalId: string,
  options: { force: boolean },
  fetchImpl: FetchImpl,
): Promise<{ accessToken: string; expiresAt: number; scope: string }> {
  return await withPrincipalLock(principalId, async () => {
    const connection = getConnection(principalId);
    if (!connection) {
      throw new UalaNotConnectedError(principalId);
    }
    if (connection.reauthRequiredAt) {
      throw new UalaReauthRequiredError(principalId, "requiere reautorización");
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
    const client = getOAuthClientById(connection.clientId);
    if (!client) {
      markConnectionReauth(principalId, "cliente OAuth no encontrado");
      throw new UalaReauthRequiredError(
        principalId,
        "cliente OAuth no encontrado",
      );
    }
    const { oauth } = await getUalaMetadata(fetchImpl);
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: connection.refreshToken,
      client_id: client.clientId,
      resource: UALA_MCP_URL,
    });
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
      throw new UalaError(`No se pudo renovar el acceso a Ualá: ${message}`);
    }
    const text = await res.text();
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      const reason = `refresh rechazado (${res.status})`;
      markConnectionReauth(principalId, reason);
      throw new UalaReauthRequiredError(principalId, reason);
    }
    if (!res.ok) {
      const reason = `refresh ${res.status}`;
      markConnectionError(principalId, `${reason}: ${text.slice(0, 200)}`);
      throw new UalaError(
        `Ualá respondió ${res.status} al renovar el token: ${text.slice(0, 200)}`,
      );
    }
    const tokens = validateTokenResponse(JSON.parse(text));
    const nextRefreshToken = tokens.refresh_token ?? connection.refreshToken;
    const expiresAt = expiresAtFrom(tokens.expires_in);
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
      refreshRotated: Boolean(tokens.refresh_token),
    });
    return { accessToken: tokens.access_token, expiresAt, scope };
  });
}

export async function getValidAccessToken(
  principalId: string,
  options: {
    forceRefresh?: boolean;
    fetchImpl?: FetchImpl;
  } = {},
): Promise<{ accessToken: string; expiresAt: number; scope: string }> {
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
  return await refreshConnection(
    principalId,
    { force: Boolean(options.forceRefresh) },
    options.fetchImpl ?? fetch,
  );
}

export async function forceAccessTokenRefresh(
  principalId: string,
): Promise<void> {
  markAccessTokenExpired(principalId);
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
