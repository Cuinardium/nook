import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";
import { telegramAuthForUser } from "../lib/caller";
import { log } from "../lib/log";
import {
  buildUalaCronPrompt,
  detectNewUalaTransactions,
  ualaBatchIdempotencyKey,
  type UalaSource,
} from "../lib/uala-sync";
import {
  hasActiveConnection,
  recordSeenKeys,
  setSyncPolled,
} from "../lib/uala-store";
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
 * and replies in the chat. Only a successful send marks the keys as seen.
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
    const startedAt = Date.now();
    try {
      const allUsers = getUsers();
      const users = allUsers.filter((user) =>
        hasActiveConnection(user.principalId),
      );
      log.info({
        event: "uala.sync.started",
        totalUsers: allUsers.length,
        activeUsers: users.length,
        principalIds: users.map((user) => user.principalId),
      });
      for (const user of users) {
        const userStartedAt = Date.now();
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
          }
          log.info({
            event: "uala.sync.user_polled",
            principalId: user.principalId,
            durationMs: Date.now() - userStartedAt,
            newTransactions: result.newTransactions.length,
            sourceErrors: result.sources.filter((source) => source.error)
              .length,
            initializedSources: result.sources.filter(
              (source) => source.initialized,
            ).length,
          });
          if (result.newTransactions.length === 0) {
            continue;
          }
          const batch = result.newTransactions.slice(0, MAX_BATCH);
          const auth = telegramAuthForUser(user.telegramUserId);
          const idempotencyKey = ualaBatchIdempotencyKey(
            user.principalId,
            batch,
          );
          try {
            await to(telegram, { chatId: user.telegramUserId }).send(
              buildUalaCronPrompt(batch),
              { auth, idempotencyKey },
            );
          } catch (sendErr) {
            const message =
              sendErr instanceof Error ? sendErr.message : String(sendErr);
            for (const source of new Set(batch.map((tx) => tx.source))) {
              setSyncPolled(user.principalId, source, message.slice(0, 500));
            }
            throw sendErr;
          }
          const bySource = new Map<UalaSource, string[]>();
          for (const tx of batch) {
            const keys = bySource.get(tx.source) ?? [];
            keys.push(tx.key);
            bySource.set(tx.source, keys);
          }
          for (const [source, keys] of bySource) {
            recordSeenKeys(user.principalId, source, keys);
          }
          log.info({
            event: "uala.sync.notified",
            principalId: user.principalId,
            count: batch.length,
            deferred: result.newTransactions.length - batch.length,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error({
            event: "uala.sync.failed",
            principalId: user.principalId,
            errorName: err instanceof Error ? err.name : typeof err,
            durationMs: Date.now() - userStartedAt,
            msg: message,
          });
        }
      }
    } finally {
      log.info({
        event: "uala.sync.finished",
        durationMs: Date.now() - startedAt,
      });
      running = false;
    }
  },
});
