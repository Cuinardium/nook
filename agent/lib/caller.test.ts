import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { SessionAuthContext } from "eve/context";

// users.ts reads NOOK_DB_PATH at load: point it at a throwaway db first.
const dir = mkdtempSync(join(tmpdir(), "nook-caller-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
const { addUser } = await import("./users.ts");
const {
  nookUserOf,
  registryLabelOf,
  resolveToolUser,
  telegramAuthForUser,
  telegramUserIdOf,
} = await import("./caller.ts");

after(() => rmSync(dir, { recursive: true, force: true }));

addUser({
  principalId: "ana",
  telegramUserId: "1001",
  repoUrl: "https://git.example.org/ana/ledger",
  forge: "gitea",
  forgeUsername: "ana",
  token: "t0ken",
});

/** What eve's defaultTelegramAuth builds for a private chat. */
function telegramAuth(
  userId: string,
  overrides: Partial<SessionAuthContext> = {},
): SessionAuthContext {
  return {
    authenticator: "telegram-webhook",
    issuer: "telegram",
    principalId: `telegram:${userId}`,
    principalType: "user",
    attributes: { chat_type: "private", user_id: userId },
    ...overrides,
  };
}

describe("telegram user id", () => {
  it("reads the verified Telegram id of a private-chat caller", () => {
    assert.equal(telegramUserIdOf(telegramAuth("1001")), "1001");
  });

  it("refuses other authenticators, group identities and mismatched ids", () => {
    assert.equal(telegramUserIdOf(null), null);
    assert.equal(
      telegramUserIdOf(telegramAuth("1", { authenticator: "local-dev" })),
      null,
    );
    assert.equal(
      telegramUserIdOf(
        telegramAuth("1", {
          issuer: "telegram:-100",
          principalId: "telegram:-100:1",
        }),
      ),
      null,
    );
    assert.equal(
      telegramUserIdOf(telegramAuth("1", { principalId: "telegram:2" })),
      null,
    );
  });
});

describe("nookUserOf", () => {
  it("resolves the registry user from eve's Telegram identity", () => {
    assert.equal(nookUserOf(telegramAuth("1001"))?.principalId, "ana");
  });

  it("returns null for an unregistered Telegram user", () => {
    assert.equal(nookUserOf(telegramAuth("1")), null);
  });

  it("builds the same private-chat identity for proactive sends", () => {
    const auth = telegramAuthForUser("1001");
    assert.equal(telegramUserIdOf(auth), "1001");
    assert.equal(nookUserOf(auth)?.principalId, "ana");
  });
});

describe("resolveToolUser", () => {
  it("uses the turn's caller when present", () => {
    const user = resolveToolUser("push", telegramAuth("1001"), null);
    assert.equal(user.principalId, "ana");
  });

  it("fails closed for an unregistered caller even with an owner", () => {
    assert.throws(
      () => resolveToolUser("push", telegramAuth("1"), "ana"),
      /telegram:1 no está en el registro/,
    );
  });

  it("falls back to the session owner without caller auth", () => {
    assert.equal(resolveToolUser("pull", null, "ana").principalId, "ana");
    assert.throws(() => resolveToolUser("pull", null, null), /no se pudo/);
  });
});

describe("registryLabelOf", () => {
  it("labels registered Telegram principals by nook user", () => {
    assert.equal(registryLabelOf("telegram:1001"), "ana");
    assert.equal(registryLabelOf("telegram:1"), "telegram:1");
    assert.equal(registryLabelOf("local-dev"), "local-dev");
  });
});
