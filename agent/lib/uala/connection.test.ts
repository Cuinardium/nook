import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { fakeFetch, json, METADATA } from "./testing.ts";

const dir = mkdtempSync(join(tmpdir(), "nook-uala-"));
const KEY = Buffer.alloc(32, 7);
const TOKEN_KEY = KEY.toString("base64");
process.env.NOOK_DB_PATH = join(dir, "nook.db");
process.env.NOOK_TOKEN_KEY = TOKEN_KEY;

function encryptV1(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), data]
    .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
    .join(".");
}

// A database deployed before reauth_notified_at and v2 ciphertexts existed.
const raw = new DatabaseSync(process.env.NOOK_DB_PATH);
raw.exec(`CREATE TABLE uala_connections (
  principal_id TEXT PRIMARY KEY, client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL, access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL, token_type TEXT NOT NULL, scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL, connected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, reauth_required_at TEXT, last_error TEXT)`);
raw
  .prepare(
    `INSERT INTO uala_connections VALUES
     ('legacy', 'client-1', 'https://cb.example/', ?, ?, 'Bearer',
      'accounts:read', 0, 'x', 'x', NULL, NULL)`,
  )
  .run(encryptV1("legacy-access"), encryptV1("legacy-refresh"));

const store = await import("./connection-store.ts");
const { decryptToken, encryptToken, getTokenKey, tokenContext } = await import(
  "./crypto.ts"
);
const { UalaError, UalaReauthRequiredError } = await import("./errors.ts");
const {
  completeUalaAuthorization,
  getUalaMetadata,
  revokeUalaConnection,
  startUalaAuthorization,
} = await import("./oauth.ts");
const { getValidAccessToken } = await import("./tokens.ts");

const REDIRECT = "https://cb.example/callback";
const SCOPE = "accounts:read cards:read";

after(() => {
  raw.close();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  process.env.NOOK_TOKEN_KEY = TOKEN_KEY;
});

function connect(principalId: string, expiresAt = 0): void {
  store.saveOAuthClient({
    clientId: `client-${principalId}`,
    redirectUri: REDIRECT,
    clientSecret: "client-secret",
    scope: SCOPE,
  });
  store.saveConnection({
    principalId,
    clientId: `client-${principalId}`,
    redirectUri: REDIRECT,
    accessToken: `${principalId}-access`,
    refreshToken: `${principalId}-refresh`,
    scope: SCOPE,
    expiresAt,
  });
}

function versionOf(principalId: string): string {
  return store.getConnectionInfo(principalId)?.grantVersion ?? "";
}

const refreshed = () =>
  json({
    access_token: "new-access",
    refresh_token: "new-refresh",
    token_type: "Bearer",
    expires_in: 3599,
    scope: SCOPE,
  });

describe("token crypto", () => {
  const context = tokenContext("ana", "access_token");

  it("round-trips and rejects tampering", () => {
    const stored = encryptToken("secret", context);
    assert.match(stored, /^v2\./);
    assert.equal(decryptToken(stored, context), "secret");
    const [version, iv, tag] = stored.split(".");
    assert.throws(() => decryptToken([version, iv, tag, "AAAA"].join("."), context));
  });

  it("binds a ciphertext to its user and field", () => {
    const stored = encryptToken("secret", context);
    for (const other of [
      tokenContext("beto", "access_token"),
      tokenContext("ana", "refresh_token"),
    ]) {
      assert.throws(() => decryptToken(stored, other), UalaError);
    }
  });

  it("reads v1 but never retries a v2 value as v1", () => {
    assert.equal(decryptToken(encryptV1("old"), context), "old");
    assert.throws(() =>
      decryptToken(encryptV1("old").replace("v1.", "v2."), context),
    );
    assert.throws(() =>
      decryptToken(encryptToken("x", context).replace("v2.", "v1."), context),
    );
  });

  it("fails clearly when NOOK_TOKEN_KEY is missing", () => {
    delete process.env.NOOK_TOKEN_KEY;
    assert.throws(() => getTokenKey(), /NOOK_TOKEN_KEY no está configurada/);
  });
});

describe("connection store", () => {
  it("migrates an old database and upgrades v1 tokens on write", () => {
    assert.equal(store.getConnection("legacy")?.accessToken, "legacy-access");
    assert.equal(
      store.updateConnectionTokens("legacy", versionOf("legacy"), {
        accessToken: "a2",
        refreshToken: "r2",
        expiresAt: 1,
        scope: SCOPE,
      }),
      true,
    );
    const row = raw
      .prepare("SELECT * FROM uala_connections WHERE principal_id = 'legacy'")
      .get();
    assert.match(String(row?.access_token), /^v2\./);
    assert.match(String(row?.refresh_token), /^v2\./);
    assert.ok(row && "reauth_notified_at" in row);
    assert.equal(store.getConnection("legacy")?.refreshToken, "r2");
  });

  it("rejects ciphertext copied between users in the database", () => {
    connect("copy-a");
    connect("copy-b");
    raw.exec(`UPDATE uala_connections SET access_token =
      (SELECT access_token FROM uala_connections WHERE principal_id = 'copy-a')
      WHERE principal_id = 'copy-b'`);
    assert.throws(() => store.getConnection("copy-b"), UalaError);
  });

  it("tracks who still has to be told to reconnect", () => {
    connect("notify");
    store.markReauthNotified("notify"); // Not pending: must not stick.
    store.markConnectionReauth("notify", "x", versionOf("notify"));
    assert.equal(store.hasActiveConnection("notify"), false);
    assert.deepEqual(store.listReauthPending(), ["notify"]);
    store.markReauthNotified("notify");
    assert.deepEqual(store.listReauthPending(), []);
    connect("notify");
    store.markConnectionReauth("notify", "x", versionOf("notify"));
    assert.deepEqual(store.listReauthPending(), ["notify"]);
    store.updateConnectionTokens("notify", versionOf("notify"), {
      accessToken: "a",
      refreshToken: "r",
      expiresAt: 1,
      scope: SCOPE,
    });
    assert.deepEqual(store.listReauthPending(), []);
  });

  it("does not let a stale refresh touch a newer grant", () => {
    connect("stale");
    const old = versionOf("stale");
    connect("stale");
    assert.equal(store.markConnectionReauth("stale", "x", old), false);
    assert.equal(
      store.updateConnectionTokens("stale", old, {
        accessToken: "a",
        refreshToken: "r",
        expiresAt: 1,
        scope: SCOPE,
      }),
      false,
    );
    assert.equal(store.getConnection("stale")?.accessToken, "stale-access");
  });

  it("only expires the token that was rejected", () => {
    connect("evict", 5_000);
    store.expireAccessToken("evict", "an-older-token");
    assert.equal(store.getConnectionInfo("evict")?.expiresAt, 5_000);
    store.expireAccessToken("evict", "evict-access");
    assert.equal(store.getConnectionInfo("evict")?.expiresAt, 0);
  });
});

describe("token refresh", () => {
  it("refreshes an expired token and persists the rotated one", async () => {
    connect("refresh");
    const fetchImpl = fakeFetch({ "/token": refreshed });
    const token = await getValidAccessToken("refresh", { fetchImpl });
    assert.equal(token.accessToken, "new-access");
    assert.equal(store.getConnection("refresh")?.refreshToken, "new-refresh");
    await getValidAccessToken("refresh", { fetchImpl });

    const calls = fetchImpl.requests.filter(({ path }) => path === "/token");
    assert.equal(calls.length, 1);
    const params = new URLSearchParams(calls[0]?.body);
    assert.equal(params.get("grant_type"), "refresh_token");
    assert.equal(params.get("refresh_token"), "refresh-refresh");
    assert.equal(params.get("client_id"), "client-refresh");
    assert.equal(params.get("client_secret"), "client-secret");
    assert.equal(params.get("resource"), "https://mcp.uala.bank/mcp");
    assert.ok(fetchImpl.requests.every(({ redirect }) => redirect === "error"));
  });

  it("refreshes before expiry, ahead of the next cron run", async () => {
    connect("early", Date.now() + 16 * 60_000);
    const fetchImpl = fakeFetch({ "/token": refreshed });
    const token = await getValidAccessToken("early", { fetchImpl });
    assert.equal(token.accessToken, "new-access");
  });

  it("logs why and when the session ended, without tokens", async (t) => {
    connect("logged");
    const lines: string[] = [];
    for (const level of ["info", "error"] as const) {
      t.mock.method(console, level, (line: string) => lines.push(line));
    }
    const token = "x".repeat(64);
    const fetchImpl = fakeFetch({
      "/token": () =>
        json(
          {
            error: "invalid_grant",
            error_description: `session expired for ${token}`,
          },
          400,
        ),
    });
    await assert.rejects(
      getValidAccessToken("logged", { fetchImpl }),
      (err: Error) => !err.message.includes("session expired"),
    );
    const events = lines.map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map(({ event }) => event),
      ["uala.token_refresh_attempt", "uala.reauth_required"],
    );
    assert.equal(events[1].detail, "session expired for [oculto]");
    assert.equal(events[1].sessionMinutes, 0);
    assert.doesNotMatch(lines.join(), /x{20}|logged-(access|refresh)/);
  });

  it("shares one refresh among callers rejected with the same token", async () => {
    connect("shared", Date.now() + 3_600_000);
    const fetchImpl = fakeFetch({ "/token": refreshed });
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        getValidAccessToken("shared", {
          rejectedToken: "shared-access",
          fetchImpl,
        }),
      ),
    );
    assert.ok(results.every((result) => result.accessToken === "new-access"));
    assert.equal(
      fetchImpl.requests.filter(({ path }) => path === "/token").length,
      1,
    );
  });

  for (const code of ["invalid_grant", "invalid_client", "unauthorized_client"]) {
    it(`asks to reconnect on ${code}`, async () => {
      connect(code);
      const fetchImpl = fakeFetch({
        "/token": () => json({ error: code, error_description: "SECRET" }, 400),
      });
      await assert.rejects(
        getValidAccessToken(code, { fetchImpl }),
        UalaReauthRequiredError,
      );
      const info = store.getConnectionInfo(code);
      assert.ok(info?.reauthRequiredAt);
      assert.equal(info.lastError, `refresh rechazado: ${code}`);
      // A client Ualá no longer accepts must not be reused by authorize.
      assert.equal(
        store.getOAuthClientById(`client-${code}`) === null,
        code !== "invalid_grant",
      );
    });
  }

  const transient: Array<[string, () => Response | Promise<Response>]> = [
    ["403-waf", () => new Response("<html>SECRET</html>", { status: 403 })],
    ["429", () => json({ error: "invalid_grant" }, 429)],
    ["503", () => json({ error: "invalid_grant" }, 503)],
    ["odd-code", () => json({ error: "SECRET" }, 400)],
    ["bad-json", () => new Response("SECRET")],
    ["no-token", () => json({ secret: "SECRET" })],
    ["network", () => Promise.reject(new TypeError("SECRET"))],
    ["timeout", () => Promise.reject(new DOMException("SECRET", "TimeoutError"))],
  ];
  for (const [name, respond] of transient) {
    it(`treats ${name} as transient and leaks nothing`, async () => {
      connect(name);
      await assert.rejects(
        getValidAccessToken(name, { fetchImpl: fakeFetch({ "/token": respond }) }),
        (err: unknown) =>
          err instanceof UalaError &&
          !(err instanceof UalaReauthRequiredError) &&
          !err.message.includes("SECRET"),
      );
      const info = store.getConnectionInfo(name);
      assert.equal(info?.reauthRequiredAt, null);
      assert.ok(info?.lastError);
      assert.doesNotMatch(info.lastError, /SECRET/);
    });
  }
});

describe("oauth metadata", () => {
  it("rejects a foreign issuer or endpoint", async () => {
    for (const change of [
      { issuer: "https://evil.example" },
      { token_endpoint: "https://evil.example/token" },
      { token_endpoint: "http://mcp.uala.bank/token" },
      { revocation_endpoint: "https://mcp.uala.bank.evil.example/revoke" },
    ]) {
      const fetchImpl = fakeFetch({}, { ...METADATA, ...change });
      await assert.rejects(getUalaMetadata(fetchImpl), UalaError);
    }
  });
});

describe("oauth authorization", () => {
  const register = () =>
    json({ client_id: "registered", client_secret: "s", redirect_uris: [REDIRECT] }, 201);

  it("registers a client, builds a PKCE URL and saves the tokens", async () => {
    const redirectUri = "https://cb.example/full";
    const fetchImpl = fakeFetch({ "/register": register, "/token": refreshed });
    const authorization = await startUalaAuthorization({
      principalId: "auth",
      redirectUri,
      fetchImpl,
    });
    const params = new URL(authorization.url).searchParams;
    assert.equal(params.get("client_id"), "registered");
    assert.equal(params.get("scope"), SCOPE);
    assert.equal(params.get("state"), authorization.state);
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.equal(params.get("resource"), "https://mcp.uala.bank/mcp");

    await completeUalaAuthorization(authorization, { code: "c" }, fetchImpl);
    const token = new URLSearchParams(fetchImpl.requests.at(-1)?.body);
    assert.equal(token.get("code"), "c");
    assert.equal(token.get("code_verifier"), authorization.verifier);
    assert.equal(token.get("client_secret"), "s");
    assert.equal(store.getConnection("auth")?.accessToken, "new-access");

    // Same redirect URI and scope: the client is reused.
    await startUalaAuthorization({ principalId: "auth", redirectUri, fetchImpl });
    assert.equal(
      fetchImpl.requests.filter(({ path }) => path === "/register").length,
      1,
    );
  });

  it("does not reuse a client registered with other scopes", async () => {
    const redirectUri = "https://cb.example/scopes";
    store.saveOAuthClient({
      clientId: "wide",
      redirectUri,
      clientSecret: null,
      scope: `${SCOPE} investments:read`,
    });
    const authorization = await startUalaAuthorization({
      principalId: "auth",
      redirectUri,
      fetchImpl: fakeFetch({ "/register": register }),
    });
    assert.equal(authorization.clientId, "registered");
  });

  it("refuses and revokes a grant wider than read-only", async () => {
    const fetchImpl = fakeFetch({
      "/register": register,
      "/revoke": () => new Response(null),
      "/token": () =>
        json({
          access_token: "a",
          refresh_token: "wide-refresh",
          token_type: "Bearer",
          scope: `${SCOPE} transfers:write`,
        }),
    });
    const authorization = await startUalaAuthorization({
      principalId: "wide",
      redirectUri: "https://cb.example/wide",
      fetchImpl,
    });
    await assert.rejects(
      completeUalaAuthorization(authorization, { code: "c" }, fetchImpl),
      /más permisos/,
    );
    assert.equal(store.getConnectionInfo("wide"), null);
    const last = fetchImpl.requests.at(-1);
    assert.equal(last?.path, "/revoke");
    assert.equal(new URLSearchParams(last?.body).get("token"), "wide-refresh");
  });
});

describe("revocation", () => {
  it("revokes with the refresh token and deletes the connection", async () => {
    connect("revoke");
    const fetchImpl = fakeFetch({ "/revoke": () => new Response(null) });
    assert.deepEqual(await revokeUalaConnection("revoke", fetchImpl), {
      hadConnection: true,
      revokedRemote: true,
    });
    const params = new URLSearchParams(fetchImpl.requests.at(-1)?.body);
    assert.equal(params.get("token"), "revoke-refresh");
    assert.equal(params.get("token_type_hint"), "refresh_token");
    assert.equal(store.getConnectionInfo("revoke"), null);
  });

  for (const [name, key] of [
    ["missing", undefined],
    ["changed", Buffer.alloc(32, 9).toString("base64")],
  ] as const) {
    it(`deletes locally when NOOK_TOKEN_KEY is ${name}`, async () => {
      connect(`key-${name}`);
      if (key) {
        process.env.NOOK_TOKEN_KEY = key;
      } else {
        delete process.env.NOOK_TOKEN_KEY;
      }
      // What `status` reads.
      assert.equal(store.getConnectionInfo(`key-${name}`)?.scope, SCOPE);
      const fetchImpl = fakeFetch({});
      assert.deepEqual(await revokeUalaConnection(`key-${name}`, fetchImpl), {
        hadConnection: true,
        revokedRemote: false,
      });
      assert.equal(fetchImpl.requests.length, 0);
      assert.equal(store.getConnectionInfo(`key-${name}`), null);
    });
  }
});
