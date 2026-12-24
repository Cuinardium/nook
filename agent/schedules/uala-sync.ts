import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";
import { telegramAuthForUser } from "../lib/caller";
import { log } from "../lib/log";
import {
  buildUalaCronPrompt,
  detectNewUalaTransactions,
  ualaBatchIdempotencyKey,
} from "../lib/uala/sync";
import { hasActiveConnection } from "../lib/uala/connection-store";
import { listDeliverable, markSent } from "../lib/uala/movement-store";
import { getUsers } from "../lib/users";

const MAX_BATCH = 25;
const CRON = "*/15 * * * *";
const TIMEZONE = "America/Argentina/Buenos_Aires";

let running = false;

/**
 * Polls Ualá every 15 minutes for users with an active connection. On the
 * first poll of each source it records a baseline without notifying. When new
 * transactions appear, it starts a Telegram turn for that user with the
 * movements as source material; the agent writes uncommitted journal entries
 * and replies in the chat. Movements wait in the outbox until eve accepts the
 * message.
 */
export default defineSchedule({
  cron: CRON,
  timezone: TIMEZONE,
  async run({ to }) {
    if (running) {
      log.warn({ event: "uala.sync.skipped_overlap" });
      return;
    }
    running = true;
    try {
      const users = getUsers().filter((user) =>
        hasActiveConnection(user.principalId),
      );
      for (const user of users) {
        try {
          const result = await detectNewUalaTransactions(user.principalId);
          for (const source of result.sources) {
            if (source.error) {
              log.warn({
                event: "uala.sync.source_error",
                principalId: user.principalId,
                source: source.source,
                msg: source.error.slice(0, 300),
              });
            }
            if (source.issues.length > 0 || source.possibleGap) {
              log.warn({
                event: "uala.sync.source_issues",
                principalId: user.principalId,
                source: source.source,
                possibleGap: source.possibleGap ?? false,
                msg: source.issues.join("; ").slice(0, 300),
              });
            }
          }
          const batch = listDeliverable(user.principalId, {
            limit: MAX_BATCH,
          });
          if (batch.length === 0) {
            continue;
          }
          const delivery = await to(telegram, {
            chatId: user.telegramUserId,
          }).send(buildUalaCronPrompt(batch), {
            auth: telegramAuthForUser(user.telegramUserId),
            idempotencyKey: ualaBatchIdempotencyKey(user.principalId, batch),
          });
          markSent(user.principalId, batch, delivery.sessionId);
          log.info({
            event: "uala.sync.notified",
            principalId: user.principalId,
            count: batch.length,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error({
            event: "uala.sync.failed",
            principalId: user.principalId,
            msg: message,
          });
        }
      }
    } finally {
      running = false;
    }
  },
});
