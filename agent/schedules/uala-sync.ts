import { defineSchedule } from "eve/schedules";
import { sessions } from "eve/server";
import telegram from "../channels/telegram";
import { telegramAuthForUser } from "../lib/caller";
import { remoteUalaIds } from "../lib/ledger-repo";
import { log } from "../lib/log";
import { syncUsers } from "../lib/uala/delivery";
import { notifyTelegram } from "../lib/uala/notify";
import { getUsers } from "../lib/users";

let running = false;

/**
 * Polls Ualá every 15 minutes and hands new movements to the user's Telegram
 * session, whose agent writes uncommitted entries. The rules on when to send,
 * wait, resend or give up live in lib/uala/delivery.ts.
 */
export default defineSchedule({
  cron: "*/15 * * * *",
  timezone: "America/Argentina/Buenos_Aires",
  async run({ to }) {
    if (running) {
      log.warn({ event: "uala.sync.skipped_overlap" });
      return;
    }
    running = true;
    try {
      await syncUsers(getUsers(), {
        send: (user, prompt, idempotencyKey) =>
          to(telegram, { chatId: user.telegramUserId }).send(prompt, {
            auth: telegramAuthForUser(user.telegramUserId),
            idempotencyKey,
            // A turn that started just after the check is not steered.
            turnPolicy: "queue",
          }),
        notify: (user, text) => notifyTelegram(user.telegramUserId, text),
        readSession: (sessionId, startIndex, signal) =>
          sessions
            .attach(sessionId)
            .stream({ startIndex, follow: false, signal }),
        remoteUalaIds: (user) => remoteUalaIds(user),
      });
    } finally {
      running = false;
    }
  },
});
