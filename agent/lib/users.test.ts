import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "nook-users-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
process.env.NOOK_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");
delete process.env.NOOK_USERS;

const { addUser, getUserByPrincipal, removeUser, removeUserWithBankData } =
  await import("./users.ts");
const { getConnection, hasActiveConnection, saveConnection } = await import(
  "./uala/connection-store.ts"
);
const { getKnownKeys, listSyncStates, recordPoll } = await import(
  "./uala/movement-store.ts"
);

after(() => rmSync(dir, { recursive: true, force: true }));

const user = (principalId: string, telegramUserId: string) => ({
  principalId,
  telegramUserId,
  repoUrl: `https://git.example/${principalId}/ledger.git`,
  forge: "gitea" as const,
  forgeUsername: principalId,
  token: "forge",
});

function connectBank(principalId: string): void {
  saveConnection({
    principalId,
    clientId: "client",
    redirectUri: "http://127.0.0.1/callback",
    accessToken: "access",
    refreshToken: "refresh",
    tokenType: "Bearer",
    scope: "read",
    expiresAt: Date.now() + 60_000,
  });
  recordPoll(principalId, "checking:ARS", [
    {
      source: "checking:ARS",
      key: "tx-1",
      ualaId: "tx-1",
      date: "2026-12-24",
      amount: "100",
      currency: "ARS",
      direction: "DEBIT",
      state: "PROCESSED",
      type: null,
      title: null,
      detail: null,
    },
  ]);
}

function assertNoBankData(principalId: string): void {
  assert.equal(hasActiveConnection(principalId), false);
  assert.deepEqual(listSyncStates(principalId), []);
  assert.equal(getKnownKeys(principalId, "checking:ARS").size, 0);
}

const noConnection = async () => ({
  revokedRemote: false,
  hadConnection: false,
});

describe("user removal", () => {
  beforeEach(async () => {
    for (const id of ["ana", "beto"]) {
      await removeUserWithBankData(id, noConnection);
    }
  });

  it("revokes while the connection still exists, then deletes everything", async () => {
    addUser(user("ana", "1"));
    addUser(user("beto", "2"));
    connectBank("ana");
    connectBank("beto");
    const result = await removeUserWithBankData("ana", async (id) => {
      assert.equal(getConnection(id)?.refreshToken, "refresh");
      return { revokedRemote: true, hadConnection: true };
    });
    assert.deepEqual(result, { removed: true, revocation: "revoked" });
    assert.equal(getUserByPrincipal("ana"), null);
    assertNoBankData("ana");
    assert.equal(hasActiveConnection("beto"), true);
    assert.equal(listSyncStates("beto").length, 1);
  });

  it("reports a revocation the bank did not accept", async () => {
    addUser(user("ana", "1"));
    connectBank("ana");
    const result = await removeUserWithBankData("ana", async () => ({
      revokedRemote: false,
      hadConnection: true,
    }));
    assert.deepEqual(result, { removed: true, revocation: "failed" });
    assertNoBankData("ana");
  });

  it("removes the user when the stored tokens cannot be read", async () => {
    addUser(user("ana", "1"));
    connectBank("ana");
    const key = process.env.NOOK_TOKEN_KEY;
    delete process.env.NOOK_TOKEN_KEY;
    try {
      const result = await removeUserWithBankData("ana", async (id) => {
        getConnection(id);
        assert.fail("decryption should have thrown");
      });
      assert.deepEqual(result, { removed: true, revocation: "failed" });
    } finally {
      process.env.NOOK_TOKEN_KEY = key;
    }
    assertNoBankData("ana");
  });

  it("purges leftovers when the user is already gone", async () => {
    connectBank("ana");
    const result = await removeUserWithBankData("ana", noConnection);
    assert.deepEqual(result, { removed: false, revocation: "none" });
    assertNoBankData("ana");
  });
});

describe("addUser", () => {
  beforeEach(async () => {
    await removeUserWithBankData("ana", noConnection);
  });

  it("never inherits bank data left under the same principal", () => {
    addUser(user("ana", "1"));
    connectBank("ana");
    assert.equal(removeUser("ana"), true);
    assert.equal(removeUser("ana"), false);
    addUser(user("ana", "99"));
    assertNoBankData("ana");
  });

  it("keeps the bank data of a registered user on a duplicate alta", () => {
    addUser(user("ana", "1"));
    connectBank("ana");
    assert.throws(() => addUser(user("ana", "99")), /UNIQUE/);
    assert.equal(hasActiveConnection("ana"), true);
    assert.equal(listSyncStates("ana").length, 1);
  });
});
