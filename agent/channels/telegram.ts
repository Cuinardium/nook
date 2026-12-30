import {
  defaultTelegramAuth,
  telegramChannel,
  type TelegramHandle,
  type TelegramInboundResult,
  type TelegramMessage,
} from "eve/channels/telegram";
import { calls, turns, type SessionView } from "eve/events";
import { renderCard, type RenderedCard } from "../lib/cards";
import { getUserByTelegramId } from "../lib/users";
import { log } from "../lib/log";
import { sendCards, sendReply } from "../lib/telegram-reply";
import { withoutLinkPreviews } from "../lib/telegram-fetch";

// Telegram's `typing` chat action expires after ~5s, so while tool calls run we
// refresh it on an interval. Keyed by chat id because one process can serve
// several chats, and counted because a step can run several calls at once.
// The indicator stays live through the approval-card wait and the commit push
// (a call only settles after it executes), acting as the in-progress spinner.
const TYPING_REFRESH_MS = 4000;

type TypingState = {
  active: number;
  timer: ReturnType<typeof setInterval>;
};

const typing = new Map<string, TypingState>();

function chatIdOf(handle: TelegramHandle): string {
  return handle.chatId || "";
}

function stopTyping(handle: TelegramHandle): void {
  const chatId = chatIdOf(handle);
  if (!chatId) {
    return;
  }
  const state = typing.get(chatId);
  if (state) {
    clearInterval(state.timer);
    typing.delete(chatId);
  }
}

function startTyping(handle: TelegramHandle): void {
  const chatId = chatIdOf(handle);
  if (!chatId) {
    return;
  }
  stopTyping(handle);
  void handle.startTyping().catch(() => undefined);
  const timer = setInterval(() => {
    void handle.startTyping().catch(() => undefined);
  }, TYPING_REFRESH_MS);
  typing.set(chatId, { active: 0, timer });
}

function startCall(handle: TelegramHandle): void {
  const chatId = chatIdOf(handle);
  if (!chatId) {
    return;
  }
  const state = typing.get(chatId);
  if (!state) {
    startTyping(handle);
    const started = typing.get(chatId);
    if (started) {
      started.active = 1;
    }
    return;
  }
  state.active += 1;
}

function endCall(handle: TelegramHandle): void {
  const chatId = chatIdOf(handle);
  if (!chatId) {
    return;
  }
  const state = typing.get(chatId);
  if (!state) {
    return;
  }
  state.active = Math.max(0, state.active - 1);
  if (state.active === 0) {
    stopTyping(handle);
  }
}

/** The answer text of a reply part, when the channel got the whole value. */
function replyText(
  kind: string,
  phase: string,
  value: unknown,
  fallbackText: string | undefined,
): string | undefined {
  if (kind !== "text" || phase !== "reply") {
    return undefined;
  }
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return fallbackText && fallbackText.length > 0 ? fallbackText : undefined;
}

const CARD_TOOLS = ["show_entries", "show_balances"];

/**
 * The cards of the latest turn: the last completed call of each card tool, so
 * a corrected call replaces the one before it.
 */
function turnCards(view: SessionView): RenderedCard[] {
  const turnId = turns(view).at(-1)?.turnId;
  if (turnId === undefined) {
    return [];
  }
  return CARD_TOOLS.flatMap((name) => {
    const call = calls(view, { name, turnId })
      .filter(({ outcome }) => outcome === "completed")
      .at(-1);
    if (!call) {
      return [];
    }
    const card = renderCard(name, call.input);
    if (!card) {
      log.warn({ event: "reply.card_unreadable", toolName: name });
      return [];
    }
    return [card];
  });
}

export default telegramChannel({
  api: { fetch: withoutLinkPreviews(fetch) },
  uploadPolicy: {
    allowedMediaTypes: ["image/*", "application/pdf"],
    maxBytes: 10 * 1024 * 1024,
  },
  onMessage(
    ctx,
    message: TelegramMessage,
  ): TelegramInboundResult | null {
    // Clear any stale typing timer for this chat before a new turn.
    stopTyping(ctx.telegram);

    // Only private-chat senders get through
    if (message.chat.type !== "private") {
      log.warn({
        event: "message.rejected",
        reason: "not-private-chat",
        chatType: message.chat.type,
        chatId: message.chat.id,
        telegramUserId: message.from?.id ?? null,
      });
      return null;
    }

    // Only allowlisted users get through
    const userId = message.from?.id;
    if (!userId) {
      return null;
    }

    const user = getUserByTelegramId(userId);
    if (!user) {
      // Dropped by design, but never silently: the operator needs the sender id
      // to grant access, and the sender has no way to learn it on their own.
      log.warn({
        event: "message.rejected",
        reason: "not-allowlisted",
        telegramUserId: userId,
        telegramUsername: message.from?.username ?? null,
        telegramName:
          [message.from?.firstName, message.from?.lastName]
            .filter(Boolean)
            .join(" ") || null,
      });
      return null;
    }

    // Keep eve's Telegram identity as the principal. Approval buttons are
    // authenticated by eve with this same projection and never pass through
    // onMessage; a custom principal here would make the person's text and
    // their button presses two different callers, and text from a "different
    // caller" waits behind a paused turn that only a button can resume. The
    // registry user is resolved from this identity (lib/caller.ts).
    const auth = defaultTelegramAuth(message);
    if (!auth) {
      return null;
    }
    return {
      auth,
      title: `nook: ${user.principalId}`,
    };
  },
  events: {
    // Persistent "typing" while any tool call runs (the in-progress spinner).
    async "call.requested"(_event, ctx) {
      startCall(ctx.channel.telegram);
    },

    async "call.settled"(_event, ctx) {
      endCall(ctx.channel.telegram);
    },

    // The turn's answer. Narration parts are not posted: the agent speaks once.
    async "content.completed"(event, ctx) {
      const text = replyText(
        event.data.kind,
        event.data.phase,
        event.data.value,
        event.data.fallbackText,
      );
      if (text === undefined) {
        return;
      }
      stopTyping(ctx.channel.telegram);
      const cards = turnCards(ctx.view);
      const result =
        cards.length > 0
          ? await sendCards(ctx.channel.telegram, cards, text)
          : await sendReply(ctx.channel.telegram, text);
      if (result.mode === "plain" && result.reason !== "too-long") {
        log.warn({
          event: "reply.rich_fallback",
          reason: result.reason,
          msg: result.detail?.slice(0, 300) ?? null,
        });
      }
    },

    // A failed turn (a failed session settles its turn as cancelled, so this is
    // never the terminal case).
    async "turn.settled"(event, ctx) {
      stopTyping(ctx.channel.telegram);
      if (event.data.outcome !== "failed") {
        return;
      }
      await ctx.channel.telegram.post(
        "Tuve un error procesando tu pedido. Probá de nuevo o reformulalo; si sigue fallando, avisá.",
      );
    },

    async "session.ended"(event, ctx) {
      stopTyping(ctx.channel.telegram);
      if (event.data.outcome !== "failed") {
        return;
      }
      await ctx.channel.telegram.post(
        "La sesión no se pudo recuperar de un error. Mandá un mensaje nuevo para seguir.",
      );
    },
  },
});
