import crypto from "node:crypto";
import {
  discoverAuthorizationServerMetadata,
  exchangeAuthorization,
  type FetchLike,
  type OAuthMetadata,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/client";
import { log } from "../log.ts";
import { UALA_BASE_URL, UALA_MCP_URL, UALA_READ_SCOPE } from "./config.ts";
import {
  deleteConnection,
  deleteOAuthClient,
  findOAuthClient,
  getConnection,
  getConnectionInfo,
  getOAuthClientById,
  saveConnection,
  saveOAuthClient,
  type UalaOAuthClientRecord,
} from "./connection-store.ts";
import { UalaError, UalaRequestError } from "./errors.ts";
import { describeFailure, type FetchImpl, ualaRequest } from "./http.ts";
import { withRefreshLock } from "./refresh-lock.ts";

/** An authorization in progress; it lives only in the CLI's memory. */
export type UalaAuthorization = {
  principalId: string;
  redirectUri: string;
  clientId: string;
  url: string;
  state: string;
  verifier: string;
};

/**
 * Discovers Ualá's OAuth endpoints. The SDK already rejects a foreign issuer;
 * the endpoints get the same check because codes, tokens and the user's
 * browser are sent to them.
 */
export async function getUalaMetadata(
  fetchImpl: FetchImpl = fetch,
): Promise<OAuthMetadata> {
  const metadata = (await ualaRequest(
    fetchImpl,
    "leer la configuración OAuth de Ualá",
    async (fetchFn) =>
      await discoverAuthorizationServerMetadata(UALA_BASE_URL, { fetchFn }),
  )) as OAuthMetadata | undefined;
  if (!metadata) {
    throw new UalaError("Ualá no publicó su configuración OAuth.");
  }
  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
    metadata.revocation_endpoint,
  ]) {
    if (endpoint && URL.parse(endpoint)?.origin !== UALA_BASE_URL) {
      throw new UalaError(
        "La configuración OAuth de Ualá apunta fuera de su dominio.",
      );
    }
  }
  return metadata;
}

export function clientInformation(client: UalaOAuthClientRecord) {
  return {
    client_id: client.clientId,
    client_secret: client.clientSecret ?? undefined,
  };
}

/** OAuth errors that mean the registered client itself no longer works. */
export function isUnusableClient(oauthCode: string): boolean {
  return oauthCode === "invalid_client" || oauthCode === "unauthorized_client";
}

async function ensureClient(
  redirectUri: string,
  metadata: OAuthMetadata,
  fetchImpl: FetchImpl,
): Promise<UalaOAuthClientRecord> {
  const existing = findOAuthClient(redirectUri, UALA_READ_SCOPE);
  if (existing) {
    return existing;
  }
  const registered = await ualaRequest(
    fetchImpl,
    "registrar nook en Ualá",
    async (fetchFn) =>
      await registerClient(UALA_BASE_URL, {
        metadata,
        clientMetadata: {
          client_name: "nook self-hosted",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope: UALA_READ_SCOPE,
        },
        fetchFn,
      }),
  );
  const client = {
    clientId: registered.client_id,
    redirectUri,
    clientSecret: registered.client_secret ?? null,
  };
  saveOAuthClient({ ...client, scope: UALA_READ_SCOPE });
  log.info({ event: "uala.client_registered", redirectUri });
  return client;
}

export async function startUalaAuthorization(input: {
  principalId: string;
  redirectUri: string;
  fetchImpl?: FetchImpl;
}): Promise<UalaAuthorization> {
  const { principalId, redirectUri, fetchImpl = fetch } = input;
  const metadata = await getUalaMetadata(fetchImpl);
  const client = await ensureClient(redirectUri, metadata, fetchImpl);
  const state = crypto.randomBytes(24).toString("base64url");
  try {
    const { authorizationUrl, codeVerifier } = await startAuthorization(
      UALA_BASE_URL,
      {
        metadata,
        clientInformation: clientInformation(client),
        redirectUrl: redirectUri,
        scope: UALA_READ_SCOPE,
        state,
        resource: UALA_MCP_URL,
      },
    );
    return {
      principalId,
      redirectUri,
      clientId: client.clientId,
      url: authorizationUrl.toString(),
      state,
      verifier: codeVerifier,
    };
  } catch {
    throw new UalaError("Ualá no soporta el flujo OAuth que usa nook.");
  }
}

export function expiresAtFrom(expiresIn: number | undefined): number {
  const seconds =
    expiresIn !== undefined && Number.isFinite(expiresIn) && expiresIn > 0
      ? expiresIn
      : 3600;
  return Date.now() + seconds * 1000;
}

export async function completeUalaAuthorization(
  authorization: UalaAuthorization,
  callback: { code: string; iss?: string },
  fetchImpl: FetchImpl = fetch,
): Promise<{ scope: string; expiresAt: number }> {
  const { principalId, redirectUri, clientId } = authorization;
  const client = getOAuthClientById(clientId);
  if (!client) {
    throw new UalaError("No se encontró el cliente OAuth de esta alta.");
  }
  const metadata = await getUalaMetadata(fetchImpl);
  let tokens: Awaited<ReturnType<typeof exchangeAuthorization>>;
  try {
    tokens = await ualaRequest(
      fetchImpl,
      "canjear el código de autorización de Ualá",
      async (fetchFn) =>
        await exchangeAuthorization(UALA_BASE_URL, {
          metadata,
          clientInformation: clientInformation(client),
          authorizationCode: callback.code,
          iss: callback.iss,
          codeVerifier: authorization.verifier,
          redirectUri,
          resource: UALA_MCP_URL,
          fetchFn,
        }),
    );
  } catch (err) {
    if (
      err instanceof UalaRequestError &&
      err.oauthCode &&
      isUnusableClient(err.oauthCode)
    ) {
      deleteOAuthClient(clientId);
    }
    throw err;
  }
  // RFC 6749 §5.1: a response without scope granted exactly what was asked.
  const scope = tokens.scope ?? UALA_READ_SCOPE;
  const allowed = UALA_READ_SCOPE.split(" ");
  const excessive = scope
    .split(/\s+/u)
    .some((item) => item !== "" && !allowed.includes(item));
  if (excessive || !tokens.refresh_token) {
    await revokeRemote(
      client,
      tokens.refresh_token
        ? { token: tokens.refresh_token, hint: "refresh_token" }
        : { token: tokens.access_token, hint: "access_token" },
      metadata,
      fetchImpl,
    ).catch(() => false);
    throw new UalaError(
      excessive
        ? "Ualá otorgó más permisos que los de solo lectura pedidos; la conexión no se guardó. Revisá las conexiones en la app de Ualá."
        : "Ualá no devolvió refresh_token; la conexión no se guardó.",
    );
  }
  const expiresAt = expiresAtFrom(tokens.expires_in);
  saveConnection({
    principalId,
    clientId,
    redirectUri,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    scope,
    expiresAt,
  });
  log.info({ event: "uala.connected", principalId, scope });
  return { scope, expiresAt };
}

/** RFC 7009. Hand-written because the SDK has no revocation call. */
async function revokeRemote(
  client: UalaOAuthClientRecord,
  { token, hint }: { token: string; hint: "refresh_token" | "access_token" },
  metadata: OAuthMetadata,
  fetchImpl: FetchImpl,
): Promise<boolean> {
  const endpoint = metadata.revocation_endpoint;
  if (!endpoint) {
    return false;
  }
  const body = new URLSearchParams({
    token,
    token_type_hint: hint,
    client_id: client.clientId,
  });
  if (client.clientSecret) {
    body.set("client_secret", client.clientSecret);
  }
  return await ualaRequest(
    fetchImpl,
    "revocar el acceso en Ualá",
    async (fetchFn: FetchLike) => {
      const res = await fetchFn(endpoint, { method: "POST", body });
      await res.body?.cancel();
      return res.ok;
    },
  );
}

/**
 * Revokes the grant at Ualá when possible and always deletes it locally.
 * Losing NOOK_TOKEN_KEY makes the tokens unreadable, but must not leave the
 * user stuck with a connection they cannot remove: `revokedRemote: false`
 * tells the caller to send them to the Ualá app.
 */
export async function revokeUalaConnection(
  principalId: string,
  fetchImpl: FetchImpl = fetch,
): Promise<{ revokedRemote: boolean; hadConnection: boolean }> {
  return await withRefreshLock(principalId, async () => {
    if (!getConnectionInfo(principalId)) {
      return { revokedRemote: false, hadConnection: false };
    }
    let revokedRemote = false;
    try {
      const connection = getConnection(principalId);
      const client = connection && getOAuthClientById(connection.clientId);
      if (connection && client) {
        revokedRemote = await revokeRemote(
          client,
          { token: connection.refreshToken, hint: "refresh_token" },
          await getUalaMetadata(fetchImpl),
          fetchImpl,
        );
      }
    } catch (err) {
      log.warn({
        event: "uala.revoke_remote_failed",
        principalId,
        msg: describeFailure(err),
      });
    }
    deleteConnection(principalId);
    log.info({ event: "uala.revoked", principalId, revokedRemote });
    return { revokedRemote, hadConnection: true };
  });
}
