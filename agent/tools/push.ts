import { defineState } from "eve/context";
import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  ledgerModelOutput,
  outcomeSchema,
  previewPush,
  type PushApproval,
  pushPending,
  type LedgerOutcome,
} from "../lib/ledger-repo.ts";
import type { LogFields } from "../lib/log.ts";
import { sessionOwner } from "../lib/owner.ts";
import { resolveToolUser, telegramUserIdOf } from "../lib/caller.ts";

/**
 * The only door out. Local git (add, commit, rebase --continue…) is free via
 * `bash`; this tool rebases onto the remote and pushes, from the app runtime.
 *
 * The approval card describes the commits as the runtime read them, and the
 * approval is good for that exact commit: `execute` refuses if HEAD or the
 * remote changed.
 */

/**
 * What each call's card showed. Durable, since an approval can take days. By
 * call, because a step can open several cards at once: with a single slot, one
 * card's approval would be good for whatever is there when it is settled.
 * Entries are never dropped, or a call could be described again after its card.
 */
const shownOnCards = defineState(
  "nook.push-approvals",
  (): Record<string, PushApproval | null> => ({}),
);

/**
 * Card text, handed from the async request policy to the sync prompt callback.
 * eve calls the second right after the first, in the same process.
 */
const cardText = new Map<string, string>();

export const outputSchema = outcomeSchema;
export type PushOutput = LedgerOutcome;

/** Audit fields for the ledger.push row; throws when output drifts off-contract. */
export function auditProjection(raw: unknown): LogFields {
  const parsed = outputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("push output did not match its schema");
  }
  const out = parsed.data;
  switch (out.status) {
    case "pushed":
      return { status: out.status, sha: out.sha, pushed: true };
    case "push_failed":
      return { status: out.status, sha: out.sha, pushed: false };
    case "conflict":
      return { status: out.status, pushed: false, files: out.files };
    case "blocked":
    case "clean":
      return { status: out.status, pushed: false, reason: out.reason };
    case "pulled":
      return { status: out.status, pushed: false, sha: out.sha };
    case "pull_failed":
      return { status: out.status, pushed: false, reason: out.detail };
  }
}

export default defineTool({
  description:
    "Pushea al remoto del ledger en /workspace/ledger: rebasea los commits locales sobre el remoto y los pushea (pide aprobación: la tarjeta le muestra al usuario un resumen de los commits; si los cambiás después, hay que pedirla de nuevo). El git local (add, commit, resolver conflictos) lo hacés vos con bash. Devuelve un status estructurado; nunca pongas credenciales ni toques el remote a mano.",
  inputSchema: z.object({}),
  outputSchema,
  toModelOutput: ledgerModelOutput,
  approval: {
    // Asks whenever something could be pushed. With no commit there is nothing to
    // approve, and `pushPending` pushes nothing without an approval, so
    // `execute` may go ahead and report why. eve runs this again once approved,
    // before `execute`: the card is already settled then, so what it showed
    // must stay as it was.
    request: async (ctx) => {
      let approval = shownOnCards.get()[ctx.callId];
      if (approval === undefined) {
        const user = resolveToolUser(
          "push",
          ctx.session.auth.current,
          sessionOwner.get(),
        );
        const preview = await previewPush(await ctx.getSandbox(), user);
        approval = preview.approval;
        const shown = approval;
        shownOnCards.update((all) => ({ ...all, [ctx.callId]: shown }));
        if (approval) {
          cardText.set(ctx.callId, preview.summary);
        }
      }
      return approval ? "user-approval" : "not-applicable";
    },
    prompt: ({ callId }) => {
      const summary = cardText.get(callId);
      cardText.delete(callId);
      return `Confirmar push\n\n${summary ?? "No pude armar el resumen de los commits."}`;
    },
    // Only the requester may settle the push. Messages and button presses
    // both carry eve's Telegram identity (channels/telegram.ts), so the
    // verified Telegram ids of both sides must match.
    response: ({ request, response }) => {
      const requester = telegramUserIdOf(request.principal);
      const responder = telegramUserIdOf(response.principal);
      return requester !== null && responder === requester
        ? { status: "allowed" }
        : {
            status: "rejected",
            reason: "Solo el dueño de la sesión puede confirmar el push.",
          };
    },
  },
  async execute(_input, ctx) {
    // Resolving the user again after the approval means a removed principal
    // fails closed before any git work.
    // Fall back to the captured owner when the turn carries no session auth.
    const user = resolveToolUser(
      "push",
      ctx.session.auth.current,
      sessionOwner.get(),
    );

    const sb = await ctx.getSandbox();
    const approval = shownOnCards.get()[ctx.callId] ?? null;
    return await pushPending(sb, user, approval);
  },
});
