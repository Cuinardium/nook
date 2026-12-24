import type { SessionAuthContext } from "eve/context";
import {
  getUserByPrincipal,
  getUserByTelegramId,
  type NookUser,
} from "./users.ts";

/**
 * The verified Telegram user id behind an eve caller, or null.
 *
 * nook keeps eve's own Telegram identity (`defaultTelegramAuth`:
 * `telegram:<userId>`, `attributes.user_id`) as the session principal, so a
 * person's messages and their approval-button presses are the same principal
 * (see docs/concepts/security-model.md, "A turn runs as one principal"). The
 * registry user is resolved from that identity here, never stamped over it.
 *
 * Only private-chat identities count: group identities are scoped to the chat
 * (`telegram:<chatId>:<userId>`) and nook does not answer groups.
 */
export function telegramUserIdOf(
  auth: SessionAuthContext | null | undefined,
): string | null {
  if (auth?.authenticator !== "telegram-webhook") {
    return null;
  }
  if (auth.issuer !== "telegram" || auth.principalType !== "user") {
    return null;
  }
  // Typed as a string; read defensively since the channel builds it.
  const userId: unknown = auth.attributes.user_id;
  if (typeof userId !== "string" && typeof userId !== "number") {
    return null;
  }
  const id = String(userId);
  return auth.principalId === `telegram:${id}` ? id : null;
}

/**
 * Whose ledger credentials a tool call uses. The turn's caller decides when
 * present (and must be registered: fail closed). Without caller auth, fall
 * back to the session owner captured at session start (lib/owner.ts).
 */
export function resolveToolUser(
  tool: string,
  auth: SessionAuthContext | null | undefined,
  ownerPrincipalId: string | null,
): NookUser {
  if (auth) {
    const user = nookUserOf(auth);
    if (!user) {
      throw new Error(
        `${tool}: el principal ${auth.principalId} no está en el registro de usuarios`,
      );
    }
    return user;
  }
  if (!ownerPrincipalId) {
    throw new Error(`${tool}: no se pudo resolver el principal de la sesión`);
  }
  const owner = getUserByPrincipal(ownerPrincipalId);
  if (!owner) {
    throw new Error(
      `${tool}: el principal ${ownerPrincipalId} no está en el registro de usuarios`,
    );
  }
  return owner;
}

/**
 * Log label for an eve principal id: the registry principal ("cuini") when
 * `telegram:<userId>` belongs to a registered user, else the raw id. Keeps
 * audit rows queryable by nook user.
 */
export function registryLabelOf(principalId: string): string {
  const match = /^telegram:(\d+)$/u.exec(principalId);
  const user = match?.[1] ? getUserByTelegramId(match[1]) : null;
  return user?.principalId ?? principalId;
}

/** The registered nook user behind an eve caller, or null. */
export function nookUserOf(
  auth: SessionAuthContext | null | undefined,
): NookUser | null {
  const telegramUserId = telegramUserIdOf(auth);
  return telegramUserId ? getUserByTelegramId(telegramUserId) : null;
}

/**
 * The same private-chat Telegram identity defaultTelegramAuth builds for a
 * message, reconstructed for proactive sends started by a schedule. Tools,
 * hooks and the sandbox resolve the user through telegramUserIdOf().
 */
export function telegramAuthForUser(
  telegramUserId: string,
): SessionAuthContext {
  return {
    attributes: {
      chat_id: telegramUserId,
      chat_type: "private",
      user_id: telegramUserId,
    },
    authenticator: "telegram-webhook",
    issuer: "telegram",
    principalId: `telegram:${telegramUserId}`,
    principalType: "user",
  };
}
