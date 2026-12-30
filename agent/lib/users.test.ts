import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "nook-users-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
delete process.env.NOOK_USERS;

const { addUser, getUserByPrincipal, removeUser } = await import("./users.ts");

after(() => rmSync(dir, { recursive: true, force: true }));

const user = (principalId: string, telegramUserId: string) => ({
  principalId,
  telegramUserId,
  repoUrl: `https://git.example/${principalId}/ledger.git`,
  forge: "gitea" as const,
  forgeUsername: principalId,
  token: "forge",
});

describe("user registry", () => {
  beforeEach(() => {
    removeUser("ana");
    removeUser("beto");
  });

  it("removes only the named user", () => {
    addUser(user("ana", "1"));
    addUser(user("beto", "2"));
    assert.equal(removeUser("ana"), true);
    assert.equal(removeUser("ana"), false);
    assert.equal(getUserByPrincipal("ana"), null);
    assert.equal(getUserByPrincipal("beto")?.telegramUserId, "2");
  });

  it("refuses a duplicate alta and keeps the registered user", () => {
    addUser(user("ana", "1"));
    assert.throws(() => addUser(user("ana", "99")), /UNIQUE/);
    assert.equal(getUserByPrincipal("ana")?.telegramUserId, "1");
  });
});
