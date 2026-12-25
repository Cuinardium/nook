import { refreshAuthorization } from "@modelcontextprotocol/client";
import { log } from "../log.ts";
import { REFRESH_MARGIN_MS, UALA_BASE_URL, UALA_MCP_URL } from "./config.ts";
import {
  deleteOAuthClient,
  getConnection,
  getOAuthClientById,
  markConnectionError,
  markConnectionReauth,
  updateConnectionTokens,
  type UalaConnectionRecord,
} from "./connection-store.ts";
import {
  UalaError,
  UalaNotConnectedError,
  UalaReauthRequiredError,
  UalaRequestError,
} from "./errors.ts";
import { type FetchImpl, ualaRequest } from "./http.ts";
import {
  clientInformation,
  expiresAtFrom,
  getUalaMetadata,
  isUnusableClient,
} from "./oauth.ts";
import { withRefreshLock } from "./refresh-lock.ts";

export type UalaAccess = {
  accessToken: string;
  expiresAt: number;
  scope: string;
};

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

/**
 * Returns a usable access token, refreshing it when it is about to expire or
 * when it is the one Ualá just rejected. Naming the rejected token, instead of
 * forcing a refresh, lets concurrent callers share a single refresh.
 */
export async function getValidAccessToken(
  principalId: string,
  options: { rejectedToken?: string; fetchImpl?: FetchImpl } = {},
): Promise<UalaAccess> {
  const isUsable = (connection: UalaConnectionRecord) =>
    connection.expiresAt > Date.now() + REFRESH_MARGIN_MS &&
    connection.accessToken !== options.rejectedToken;

  const connection = activeConnectionOrThrow(principalId);
  if (isUsable(connection)) {
    return accessOf(connection);
  }
  return await withRefreshLock(principalId, async () => {
    // Another caller may have refreshed while this one waited for the lock.
    const current = activeConnectionOrThrow(principalId);
    return isUsable(current)
      ? accessOf(current)
      : await refresh(current, options.fetchImpl ?? fetch);
  });
}

/**
 * Ualá rejected a token that had just been refreshed: only the user can fix
 * that. Returns the error to throw. If the grant was replaced meanwhile the
 * rejection is about a dead token and the connection is left alone.
 */
export function rejectAccessToken(
  principalId: string,
  rejectedToken: string,
): UalaError {
  const connection = getConnection(principalId);
  const reason = "token rechazado por Ualá MCP";
  if (
    connection?.accessToken === rejectedToken &&
    markConnectionReauth(principalId, reason, connection.grantVersion)
  ) {
    return new UalaReauthRequiredError(principalId, reason);
  }
  return new UalaError("Ualá rechazó el acceso. Probá de nuevo en un rato.");
}

function accessOf(connection: UalaConnectionRecord): UalaAccess {
  return {
    accessToken: connection.accessToken,
    expiresAt: connection.expiresAt,
    scope: connection.scope,
  };
}

async function refresh(
  connection: UalaConnectionRecord,
  fetchImpl: FetchImpl,
): Promise<UalaAccess> {
  const { principalId, grantVersion } = connection;
  const client = getOAuthClientById(connection.clientId);
  if (!client) {
    return requireReauth(connection, "cliente OAuth no encontrado");
  }
  let tokens: Awaited<ReturnType<typeof refreshAuthorization>>;
  try {
    const metadata = await getUalaMetadata(fetchImpl);
    tokens = await ualaRequest(
      fetchImpl,
      "renovar el acceso a Ualá",
      async (fetchFn) =>
        await refreshAuthorization(UALA_BASE_URL, {
          metadata,
          clientInformation: clientInformation(client),
          refreshToken: connection.refreshToken,
          resource: UALA_MCP_URL,
          fetchFn,
        }),
    );
  } catch (err) {
    const code = err instanceof UalaRequestError ? err.oauthCode : null;
    if (code && isUnusableClient(code)) {
      // Forget the client, or the next authorize would reuse it and fail too.
      deleteOAuthClient(client.clientId);
    }
    if (code === "invalid_grant" || (code && isUnusableClient(code))) {
      return requireReauth(connection, `refresh rechazado: ${code}`);
    }
    // Everything else (WAF page, 429, 5xx, timeout, bad body) is transient.
    const message =
      err instanceof UalaError
        ? err.message
        : "No se pudo renovar el acceso a Ualá.";
    markConnectionError(principalId, message);
    throw err instanceof UalaError ? err : new UalaError(message);
  }
  const access = {
    accessToken: tokens.access_token,
    expiresAt: expiresAtFrom(tokens.expires_in),
    scope: tokens.scope ?? connection.scope,
  };
  const saved = updateConnectionTokens(principalId, grantVersion, {
    ...access,
    refreshToken: tokens.refresh_token ?? connection.refreshToken,
  });
  if (!saved) {
    // Revoked or authorized again meanwhile: that write wins over ours.
    return accessOf(activeConnectionOrThrow(principalId));
  }
  log.info({ event: "uala.token_refreshed", principalId });
  return access;
}

/** Marks the grant as dead, unless a newer one replaced it: then uses that. */
function requireReauth(
  connection: UalaConnectionRecord,
  reason: string,
): UalaAccess {
  const { principalId, grantVersion } = connection;
  if (markConnectionReauth(principalId, reason, grantVersion)) {
    throw new UalaReauthRequiredError(principalId, reason);
  }
  return accessOf(activeConnectionOrThrow(principalId));
}
