import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { listen, METADATA } from "./testing.ts";

const dir = mkdtempSync(join(tmpdir(), "nook-uala-lock-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
process.env.NOOK_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");

const store = await import("./connection-store.ts");
const { withRefreshLock } = await import("./refresh-lock.ts");

after(() => rmSync(dir, { recursive: true, force: true }));

const CHILD = `
const { fetchVia } = await import(process.env.LIB + "testing.ts");
const { getValidAccessToken } = await import(process.env.LIB + "tokens.ts");
const { accessToken } = await getValidAccessToken("ana", {
  rejectedToken: "old-access", fetchImpl: fetchVia(process.env.PORT),
});
process.stdout.write("TOKEN=" + accessToken);
`;

describe("refresh lease", () => {
  it("has one owner at a time and expires if the owner dies", () => {
    assert.equal(store.tryAcquireRefreshLease("x", "crashed", 60_000), true);
    assert.equal(store.tryAcquireRefreshLease("x", "other", 60_000), false);
    assert.equal(store.tryAcquireRefreshLease("y", "other", 60_000), true);
    store.releaseRefreshLease("x", "other"); // Not the owner: no effect.
    assert.equal(store.tryAcquireRefreshLease("x", "other", 60_000), false);
    store.releaseRefreshLease("x", "crashed");
    assert.equal(store.tryAcquireRefreshLease("x", "dead", -1), true);
    assert.equal(store.tryAcquireRefreshLease("x", "other", 60_000), true);
  });

  it("waits for a dead owner's lease and releases its own on failure", async () => {
    store.tryAcquireRefreshLease("z", "dead", 250);
    const started = Date.now();
    await assert.rejects(
      withRefreshLock("z", () => Promise.reject(new Error("boom"))),
      /boom/,
    );
    assert.ok(Date.now() - started >= 200);
    assert.equal(await withRefreshLock("z", async () => "ok"), "ok");
  });

  it("refreshes once across processes, with a rotating refresh token", async () => {
    store.saveOAuthClient({
      clientId: "c",
      redirectUri: "https://cb.example/",
      clientSecret: null,
      scope: "accounts:read cards:read",
    });
    store.saveConnection({
      principalId: "ana",
      clientId: "c",
      redirectUri: "https://cb.example/",
      accessToken: "old-access",
      refreshToken: "refresh-0",
      scope: "accounts:read cards:read",
      expiresAt: Date.now() + 3_600_000,
    });
    const used: Array<string | null> = [];
    const server = await listen((req, res, body) => {
      res.setHeader("content-type", "application/json");
      if (req.url !== "/token") {
        res.end(JSON.stringify(METADATA));
        return;
      }
      used.push(new URLSearchParams(body).get("refresh_token"));
      // Slow enough for the other processes to reach the lease.
      setTimeout(() => {
        res.end(
          JSON.stringify({
            access_token: `access-${used.length}`,
            refresh_token: `refresh-${used.length}`,
            token_type: "Bearer",
            expires_in: 3600,
          }),
        );
      }, 1_000);
    });
    try {
      const outputs = await Promise.all(
        Array.from({ length: 3 }, () =>
          promisify(execFile)(
            process.execPath,
            ["--input-type=module", "-e", CHILD],
            {
              env: {
                ...process.env,
                LIB: new URL("./", import.meta.url).href,
                PORT: String(server.port),
              },
            },
          ),
        ),
      );
      for (const { stdout } of outputs) {
        assert.match(stdout, /TOKEN=access-1$/);
      }
      assert.deepEqual(used, ["refresh-0"]);
      assert.equal(store.getConnection("ana")?.refreshToken, "refresh-1");
    } finally {
      server.close();
    }
  });
});
