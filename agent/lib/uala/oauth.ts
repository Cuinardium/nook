import crypto from "node:crypto";
import { log } from "../log.ts";
import {
  HTTP_TIMEOUT_MS,
  UALA_BASE_URL,
  UALA_MCP_URL,
  UALA_READ_SCOPE,
} from "./config.ts";
import {
  deleteConnection,
  getConnection,
  getOAuthClientById,
  getOAuthClientByRedirectUri,
  saveConnection,
  saveOAuthClient,
  type UalaOAuthClientRecord,
} from "./connection-store.ts";
import { UalaError } from "./errors.ts";

export type FetchImpl = typeof fetch;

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

export async function httpFetch(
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

export function expiresAtFrom(expiresIn: unknown): number {
  const seconds =
    typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
      ? expiresIn
      : 3600;
  return Date.now() + seconds * 1000;
}

export function validateTokenResponse(raw: unknown): TokenResponse {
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
  fetchImpl?: FetchImpl;
}): Promise<{ scope: string; expiresAt: number }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const client = getOAuthClientByRedirectUri(input.redirectUri);
  if (!client) {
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
  const expiresAt = expiresAtFrom(tokens.expires_in);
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
