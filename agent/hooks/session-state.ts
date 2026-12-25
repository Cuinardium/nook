import { defineHook, type HookContext } from "eve/hooks";
import { errorMessage } from "../lib/audit-fields.ts";
import { nookUserOf } from "../lib/caller.ts";
import { outcomeSchema } from "../lib/ledger-repo.ts";
import { log } from "../lib/log.ts";
import {
  forgetSession,
  recordFailedTurns,
  recordPush,
  recordSession,
  updateSession,
} from "../lib/uala/session-state.ts";

/** A thrown hook fails the user's turn; bookkeeping must never do that. */
function safe(ctx: HookContext, run: () => void): void {
  try {
    run();
  } catch (err) {
    log.error({
      hook: "session-state",
      sessionId: ctx.session.id,
      msg: errorMessage(err),
    });
  }
}

/** Only registered Telegram users have a session the cron writes to. */
function start(_event: unknown, ctx: HookContext): void {
  safe(ctx, () => {
    const user = nookUserOf(ctx.session.auth.current);
    if (user) {
      recordSession(user.principalId, ctx.session.id, ctx.view);
    }
  });
}

function follow(_event: unknown, ctx: HookContext): void {
  safe(ctx, () => updateSession(ctx.session.id, ctx.view));
}

/**
 * Keeps nook.db up to date with what each user's session is doing, for the
 * Ualá cron. The state comes from eve's own view of the session, so no event
 * has to be counted here. See lib/uala/session-state.ts.
 */
export default defineHook({
  events: {
    "session.started": start,
    "turn.started": start,
    "turn.paused": follow,
    "interaction.opened": follow,
    "interaction.settled": follow,

    "turn.settled"(event, ctx) {
      follow(event, ctx);
      safe(ctx, () => recordFailedTurns(ctx.session.id, ctx.view));
    },

    // Read from the event, like the audit hook: in a production build
    // `toolResultFrom` did not match the push tool.
    "call.settled"(event, ctx) {
      safe(ctx, () => {
        const output = outcomeSchema.safeParse(event.data.output);
        if (output.success && output.data.status === "pushed") {
          recordPush(ctx.session.id);
        }
      });
    },

    "session.ended"(_event, ctx) {
      safe(ctx, () => {
        recordFailedTurns(ctx.session.id, ctx.view);
        forgetSession(ctx.session.id);
      });
    },
  },
});
