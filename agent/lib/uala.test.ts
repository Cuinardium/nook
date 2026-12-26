import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { UalaCallTool } from "./uala-sync.ts";

const dir = mkdtempSync(join(tmpdir(), "nook-uala-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
process.env.NOOK_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");

const {
  getOAuthClientByRedirectUri,
  getConnection,
  hasActiveConnection,
  listActiveConnectionPrincipals,
  markConnectionReauth,
  saveConnection,
  saveOAuthClient,
  updateConnectionTokens,
} = await import("./uala-store.ts");
const { decryptToken, encryptToken } = await import("./uala-crypto.ts");
const {
  UalaReauthRequiredError,
  completeUalaAuthorization,
  getValidAccessToken,
  startUalaAuthorization,
} = await import("./uala.ts");
const {
  buildUalaCronPrompt,
  detectNewUalaTransactions,
  ualaBatchIdempotencyKey,
} = await import("./uala-sync.ts");
const { recordSeenKeys } = await import("./uala-store.ts");

after(() => rmSync(dir, { recursive: true, force: true }));

describe("token crypto", () => {
  it("round-trips and rejects tampering", () => {
    const key = Buffer.alloc(32, 3);
    const stored = encryptToken("secret-token", key);
    assert.notEqual(stored, "secret-token");
    assert.equal(decryptToken(stored, key), "secret-token");
    const parts = stored.split(".");
    const tampered = [parts[0], parts[1], parts[2], "AAAA"].join(".");
    assert.throws(() => decryptToken(tampered, key));
  });

  it("fails clearly when NOOK_TOKEN_KEY is missing", async () => {
    const previous = process.env.NOOK_TOKEN_KEY;
    delete process.env.NOOK_TOKEN_KEY;
    try {
      const { getTokenKey } = await import("./uala-crypto.ts");
      assert.throws(() => getTokenKey(), /NOOK_TOKEN_KEY no está configurada/);
    } finally {
      process.env.NOOK_TOKEN_KEY = previous;
    }
  });
});

describe("uala store", () => {
  it("stores clients without secret in registration JSON", () => {
    saveOAuthClient({
      clientId: "client-1",
      redirectUri: "http://127.0.0.1:8787/callback",
      clientSecret: "super-secret",
      registration: {
        client_id: "client-1",
        client_secret: "super-secret",
        redirect_uris: ["http://127.0.0.1:8787/callback"],
      },
    });
    const client = getOAuthClientByRedirectUri(
      "http://127.0.0.1:8787/callback",
    );
    assert.equal(client?.clientId, "client-1");
    assert.equal(client?.clientSecret, "super-secret");
    assert.equal(client?.registration.client_secret, undefined);
  });

  it("persists encrypted tokens and connection state", () => {
    saveConnection({
      principalId: "ana",
      clientId: "client-1",
      redirectUri: "http://127.0.0.1:8787/callback",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      tokenType: "Bearer",
      scope: "accounts:read",
      expiresAt: Date.now() + 60_000,
    });
    assert.equal(hasActiveConnection("ana"), true);
    assert.deepEqual(listActiveConnectionPrincipals(), ["ana"]);
    assert.equal(getConnection("ana")?.accessToken, "access-1");

    updateConnectionTokens("ana", {
      accessToken: "access-2",
      refreshToken: "refresh-2",
      expiresAt: Date.now() + 120_000,
      scope: "accounts:read cards:read",
    });
    const updated = getConnection("ana");
    assert.equal(updated?.accessToken, "access-2");
    assert.equal(updated?.refreshToken, "refresh-2");
    assert.equal(updated?.scope, "accounts:read cards:read");

    markConnectionReauth("ana", "invalid_grant");
    assert.equal(hasActiveConnection("ana"), false);
    assert.ok(getConnection("ana")?.reauthRequiredAt);
  });
});

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return await handler(url, init);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const metadataFetch = (
  onToken: (params: URLSearchParams) => Response,
): typeof fetch =>
  mockFetch(async (url, init) => {
    if (url.endsWith("/.well-known/oauth-authorization-server")) {
      return jsonResponse({
        authorization_endpoint: "https://mcp.uala.bank/authorize",
        token_endpoint: "https://mcp.uala.bank/token",
        registration_endpoint: "https://mcp.uala.bank/register",
        revocation_endpoint: "https://mcp.uala.bank/revoke",
      });
    }
    if (url.endsWith("/.well-known/oauth-protected-resource/mcp")) {
      return jsonResponse({ resource: "https://mcp.uala.bank/mcp" });
    }
    if (url.endsWith("/token")) {
      const body = String(init?.body ?? "");
      return onToken(new URLSearchParams(body));
    }
    return jsonResponse({ error: "unexpected" }, 500);
  });

describe("token refresh", () => {
  it("refreshes an expired token and persists the rotated refresh token", async () => {
    saveOAuthClient({
      clientId: "client-refresh",
      redirectUri: "https://callback.example/cb",
      registration: { client_id: "client-refresh" },
    });
    saveConnection({
      principalId: "refresh-user",
      clientId: "client-refresh",
      redirectUri: "https://callback.example/cb",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      tokenType: "Bearer",
      scope: "accounts:read",
      expiresAt: Date.now() - 1_000,
    });
    let calls = 0;
    const fetchImpl = metadataFetch((params) => {
      calls += 1;
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(params.get("refresh_token"), "old-refresh");
      assert.equal(params.get("client_id"), "client-refresh");
      assert.equal(params.get("resource"), "https://mcp.uala.bank/mcp");
      return jsonResponse({
        access_token: "new-access",
        refresh_token: "new-refresh",
        token_type: "Bearer",
        expires_in: 3599,
        scope: "accounts:read cards:read",
      });
    });
    const token = await getValidAccessToken("refresh-user", { fetchImpl });
    assert.equal(token.accessToken, "new-access");
    assert.equal(token.scope, "accounts:read cards:read");
    const stored = getConnection("refresh-user");
    assert.equal(stored?.accessToken, "new-access");
    assert.equal(stored?.refreshToken, "new-refresh");

    const cached = await getValidAccessToken("refresh-user", { fetchImpl });
    assert.equal(cached.accessToken, "new-access");
    assert.equal(calls, 1);
  });

  it("refreshes proactively before expiry, matching the 15-minute cron cadence", async () => {
    saveOAuthClient({
      clientId: "client-early",
      redirectUri: "https://callback.example/early",
      registration: { client_id: "client-early" },
    });
    saveConnection({
      principalId: "early-user",
      clientId: "client-early",
      redirectUri: "https://callback.example/early",
      accessToken: "expiring-access",
      refreshToken: "early-refresh",
      tokenType: "Bearer",
      scope: "accounts:read",
      expiresAt: Date.now() + 10 * 60_000,
    });
    let calls = 0;
    const fetchImpl = metadataFetch(() => {
      calls += 1;
      return jsonResponse({
        access_token: "fresh-access",
        refresh_token: "fresh-refresh",
        token_type: "Bearer",
        expires_in: "3599",
      });
    });
    const token = await getValidAccessToken("early-user", { fetchImpl });
    assert.equal(calls, 1);
    assert.equal(token.accessToken, "fresh-access");
    assert.ok(token.expiresAt > Date.now() + 3_000_000);
    assert.equal(getConnection("early-user")?.refreshToken, "fresh-refresh");
  });

  it("keeps the connection when another process already rotated the refresh token", async () => {
    saveOAuthClient({
      clientId: "client-race",
      redirectUri: "https://callback.example/race",
      registration: { client_id: "client-race" },
    });
    saveConnection({
      principalId: "race-user",
      clientId: "client-race",
      redirectUri: "https://callback.example/race",
      accessToken: "stale-access",
      refreshToken: "stale-refresh",
      tokenType: "Bearer",
      scope: "accounts:read",
      expiresAt: Date.now() - 1_000,
    });
    let calls = 0;
    const fetchImpl = metadataFetch((params) => {
      calls += 1;
      if (calls === 1) {
        assert.equal(params.get("refresh_token"), "stale-refresh");
        updateConnectionTokens("race-user", {
          accessToken: "winner-access",
          refreshToken: "winner-refresh",
          expiresAt: Date.now() + 60 * 60_000,
        });
        return jsonResponse({ error: "invalid_grant" }, 400);
      }
      return jsonResponse({ error: "unexpected refresh" }, 500);
    });
    const token = await getValidAccessToken("race-user", { fetchImpl });
    assert.equal(calls, 1);
    assert.equal(token.accessToken, "winner-access");
    assert.equal(hasActiveConnection("race-user"), true);
    assert.equal(getConnection("race-user")?.reauthRequiredAt, null);
  });

  it("marks the connection for reauth when the refresh token is rejected", async () => {
    saveOAuthClient({
      clientId: "client-reauth",
      redirectUri: "https://callback.example/reauth",
      registration: { client_id: "client-reauth" },
    });
    saveConnection({
      principalId: "reauth-user",
      clientId: "client-reauth",
      redirectUri: "https://callback.example/reauth",
      accessToken: "dead-access",
      refreshToken: "dead-refresh",
      tokenType: "Bearer",
      scope: "accounts:read",
      expiresAt: Date.now() - 1_000,
    });
    const fetchImpl = metadataFetch(
      () => jsonResponse({ error: "invalid_grant" }, 400),
    );
    await assert.rejects(
      () => getValidAccessToken("reauth-user", { fetchImpl }),
      (err: unknown) => err instanceof UalaReauthRequiredError,
    );
    assert.equal(hasActiveConnection("reauth-user"), false);
    assert.ok(getConnection("reauth-user")?.reauthRequiredAt);
  });
});

describe("oauth authorization", () => {
  it("registers a client, builds a PKCE URL, and saves exchanged tokens", async () => {
    const redirectUri = "https://callback.example/auth-test";
    const captured: {
      registeredBody?: Record<string, unknown>;
      tokenParams?: URLSearchParams;
    } = {};
    const fetchImpl = mockFetch(async (url, init) => {
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return jsonResponse({
          authorization_endpoint: "https://mcp.uala.bank/authorize",
          token_endpoint: "https://mcp.uala.bank/token",
          registration_endpoint: "https://mcp.uala.bank/register",
          revocation_endpoint: "https://mcp.uala.bank/revoke",
        });
      }
      if (url.endsWith("/.well-known/oauth-protected-resource/mcp")) {
        return jsonResponse({ resource: "https://mcp.uala.bank/mcp" });
      }
      if (url.endsWith("/register")) {
        captured.registeredBody = JSON.parse(
          String(init?.body ?? "{}"),
        ) as Record<string, unknown>;
        return jsonResponse(
          {
            client_id: "client-auth",
            client_secret: "client-secret",
            redirect_uris: [redirectUri],
          },
          201,
        );
      }
      if (url.endsWith("/token")) {
        captured.tokenParams = new URLSearchParams(String(init?.body ?? ""));
        return jsonResponse({
          access_token: "auth-access",
          refresh_token: "auth-refresh",
          token_type: "Bearer",
          expires_in: 3599,
          scope: "accounts:read",
        });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    });

    const started = await startUalaAuthorization({
      principalId: "auth-user",
      redirectUri,
      fetchImpl,
    });
    assert.equal(started.client.clientId, "client-auth");
    assert.deepEqual(captured.registeredBody?.redirect_uris, [redirectUri]);
    const authUrl = new URL(started.url);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("resource"), "https://mcp.uala.bank/mcp");
    assert.equal(authUrl.searchParams.get("client_id"), "client-auth");
    assert.ok(authUrl.searchParams.get("code_challenge"));

    const completed = await completeUalaAuthorization({
      principalId: "auth-user",
      redirectUri,
      code: "the-code",
      verifier: started.verifier,
      fetchImpl,
    });
    assert.equal(completed.scope, "accounts:read");
    assert.equal(captured.tokenParams?.get("code"), "the-code");
    assert.equal(captured.tokenParams?.get("code_verifier"), started.verifier);
    assert.equal(captured.tokenParams?.get("client_secret"), "client-secret");
    const stored = getConnection("auth-user");
    assert.equal(stored?.accessToken, "auth-access");
    assert.equal(stored?.refreshToken, "auth-refresh");
  });
});

type Row = Record<string, unknown>;

describe("uala detection", () => {
  const checkingResponse: Row[] = [
    {
      id: "tx-new",
      fecha: "2026-12-24",
      monto: 4500,
      moneda: "ARS",
      sentido: "DEBIT",
      estado: "PROCESSED",
      tipo: "COMPRA",
      titulo: "Café",
      detalle: "Café de especialidad",
      source: "checking:ARS",
    },
    {
      id: "tx-pending",
      fecha: "2026-12-24",
      monto: 1000,
      moneda: "ARS",
      sentido: "DEBIT",
      estado: "CREATED",
      titulo: "Pendiente",
    },
    {
      id: "tx-canceled",
      fecha: "2026-12-24",
      monto: 2000,
      moneda: "ARS",
      sentido: "DEBIT",
      estado: "CANCELED",
      titulo: "Cancelado",
    },
    {
      id: "tx-baseline",
      fecha: "2026-12-20",
      monto: 100,
      moneda: "ARS",
      sentido: "CREDIT",
      estado: "PROCESSED",
      titulo: "Existente",
    },
  ];

  const cardResponse: Row[] = [
    {
      id: "card-new",
      date: "2026-12-23",
      amount: 8000,
      currency: "ARS",
      direction: "DEBIT",
      status: "PROCESSED",
      type: "PURCHASE",
      title: "Supermercado",
      detail: "Compra en cuotas",
    },
  ];

  function fakeCallTool(responses: Record<string, Row[]>): UalaCallTool {
    return async (_principal, toolName, args) => {
      if (toolName === "get_recent_transactions") {
        const currency = String(args?.currency ?? "ARS");
        if (currency === "USD") {
          throw new Error("no tenés caja de ahorro en dólares");
        }
        return { transactions: responses["checking:ARS"] ?? [] };
      }
      if (toolName === "get_credit_card_transactions") {
        return { transactions: responses.credit_card ?? [] };
      }
      throw new Error(`unexpected tool ${toolName}`);
    };
  }

  it("bootstraps a baseline, then reports only new final movements", async () => {
    const responses: Record<string, Row[]> = {
      "checking:ARS": [checkingResponse[3] as Row],
      credit_card: [],
    };
    const first = await detectNewUalaTransactions("detect-user", {
      callTool: fakeCallTool(responses),
    });
    assert.equal(first.newTransactions.length, 0);
    const bySource = Object.fromEntries(
      first.sources.map((source) => [source.source, source]),
    );
    assert.equal(bySource["checking:ARS"]?.initialized, false);
    assert.equal(bySource.credit_card?.initialized, false);
    assert.equal(bySource["checking:USD"]?.error !== undefined, true);

    responses["checking:ARS"] = checkingResponse;
    responses.credit_card = cardResponse;
    const second = await detectNewUalaTransactions("detect-user", {
      callTool: fakeCallTool(responses),
    });
    assert.deepEqual(
      second.newTransactions.map((tx) => tx.id),
      ["tx-new", "card-new"],
    );
    assert.equal(
      second.newTransactions.find((tx) => tx.id === "card-new")?.currency,
      "ARS",
    );
    assert.equal(
      second.newTransactions.find((tx) => tx.id === "tx-new")?.amount,
      4500,
    );

    for (const tx of second.newTransactions) {
      recordSeenKeys("detect-user", tx.source, [tx.key]);
    }
    const third = await detectNewUalaTransactions("detect-user", {
      callTool: fakeCallTool(responses),
    });
    assert.equal(third.newTransactions.length, 0);
  });

  it("treats a missing credit card resource (404) as an empty source", async () => {
    const result = await detectNewUalaTransactions("no-card-user", {
      callTool: async (_principal, toolName) => {
        if (toolName === "get_credit_card_transactions") {
          throw new Error(
            "Ualá MCP: La operación falló (HTTP 404): El servicio de movimientos de tarjeta de crédito no encontró el recurso.",
          );
        }
        return { transactions: [] };
      },
    });
    const card = result.sources.find((s) => s.source === "credit_card");
    assert.ok(card);
    assert.equal(card.error, undefined);
    assert.equal(card.fetched, 0);
  });

  it("builds a cron prompt with dedupe instructions and stable batch key", async () => {
    const result = await detectNewUalaTransactions("prompt-user", {
      callTool: fakeCallTool({
        "checking:ARS": [
          {
            id: "old",
            fecha: "2026-12-01",
            monto: 10,
            estado: "PROCESSED",
          },
        ],
        credit_card: [],
      }),
    });
    assert.equal(result.newTransactions.length, 0);
    const prompt = buildUalaCronPrompt([
      {
        source: "checking:ARS",
        key: "k1",
        id: "k1",
        date: "2026-12-24",
        amount: 4500,
        currency: "ARS",
        direction: "DEBIT",
        state: "PROCESSED",
        type: "COMPRA",
        title: "Café",
        detail: null,
      },
    ]);
    assert.match(prompt, /^\[Aviso automático de Ualá\]/);
    assert.match(prompt, /uala-id/);
    assert.match(prompt, /sin commitear ni pushear/);
    const key1 = ualaBatchIdempotencyKey("ana", [
      {
        source: "checking:ARS",
        key: "b",
        id: "b",
        date: null,
        amount: 1,
        currency: "ARS",
        direction: null,
        state: null,
        type: null,
        title: null,
        detail: null,
      },
      {
        source: "checking:ARS",
        key: "a",
        id: "a",
        date: null,
        amount: 1,
        currency: "ARS",
        direction: null,
        state: null,
        type: null,
        title: null,
        detail: null,
      },
    ]);
    const key2 = ualaBatchIdempotencyKey("ana", [
      {
        source: "checking:ARS",
        key: "a",
        id: "a",
        date: null,
        amount: 1,
        currency: "ARS",
        direction: null,
        state: null,
        type: null,
        title: null,
        detail: null,
      },
      {
        source: "checking:ARS",
        key: "b",
        id: "b",
        date: null,
        amount: 1,
        currency: "ARS",
        direction: null,
        state: null,
        type: null,
        title: null,
        detail: null,
      },
    ]);
    assert.equal(key1, key2);
  });
});
