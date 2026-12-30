/**
 * Sends the agent's reply as a Telegram rich message (Bot API 10.1
 * `sendRichMessage` with Markdown), so code spans, bold text and tables render
 * instead of showing raw Markdown. Falls back to a plain-text `post` when the
 * text is over the rich message limit or Telegram refuses the request.
 */

import { noteHtml, type RenderedCard } from "./cards.ts";

/** Telegram's cap on the text of one rich message. */
export const RICH_MESSAGE_MAX_CHARS = 32768;

type ApiResponse = {
  readonly body: unknown;
  readonly ok: boolean;
  readonly status: number;
};

/** The parts of eve's `TelegramHandle` this module uses. */
export type ReplyHandle = {
  readonly chatId: string;
  request(method: string, body?: Record<string, unknown>): Promise<ApiResponse>;
  post(message: string): Promise<unknown>;
};

export type RichFallbackReason = "too-long" | "no-chat" | "rejected" | "error";

export type SendReplyResult =
  | { readonly mode: "rich" }
  | {
      readonly mode: "plain";
      readonly reason: RichFallbackReason;
      readonly detail?: string;
    };

/**
 * Matches, in order: a fenced code block (closed or running to the end), an
 * inline code span, a backslash escape, and a bare dollar sign.
 */
const CODE_ESCAPE_OR_DOLLAR =
  /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))|(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\2(?!`)|\\[\s\S]|\$/gm;

/**
 * Escapes the dollar signs outside code. Rich Markdown reads `$...$` as a
 * LaTeX formula, so two amounts on one line would swallow the text between.
 */
export function escapeDollars(markdown: string): string {
  return markdown.replace(CODE_ESCAPE_OR_DOLLAR, (match) =>
    match === "$" ? "\\$" : match,
  );
}

/** A line that starts a block, continues one, or belongs to a table. */
const STRUCTURED_LINE = /^(?:\s|[-*+] |\d+[.)] |[|>#<]|`{3,}|~{3,}|[-=*_]{3,}\s*$)|\|/;

/**
 * Puts a blank line before each plain text line that directly follows another
 * line. Rich Markdown joins consecutive lines into one paragraph, which would
 * run line-per-item replies together. Fenced code is left alone.
 */
export function separateLines(markdown: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  let previous = "";
  for (const line of markdown.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && line.trim() === marker) {
        fence = undefined;
      }
    } else if (marker !== undefined) {
      fence = marker;
    } else if (
      previous.trim() !== "" &&
      line.trim() !== "" &&
      !STRUCTURED_LINE.test(line)
    ) {
      out.push("");
    }
    out.push(line);
    previous = line;
  }
  return out.join("\n");
}

function rejectionDetail(response: ApiResponse): string {
  const body = response.body;
  if (body && typeof body === "object" && "description" in body) {
    const description = (body as { description?: unknown }).description;
    if (typeof description === "string") {
      return `HTTP ${response.status}: ${description}`;
    }
  }
  return `HTTP ${response.status}`;
}

function accepted(response: ApiResponse): boolean {
  if (!response.ok) {
    return false;
  }
  const body = response.body;
  return Boolean(
    body && typeof body === "object" && (body as { ok?: unknown }).ok === true,
  );
}

/** Posts `text` as a rich message, or as plain text when that is not possible. */
export async function sendReply(
  handle: ReplyHandle,
  text: string,
): Promise<SendReplyResult> {
  return sendRich(
    handle,
    { markdown: escapeDollars(separateLines(text)) },
    text,
  );
}

/**
 * Posts the cards with the model's note under them, in one message. A note
 * with its own lists or tables goes in a second message. The plain fallback
 * carries the data of the cards too, because the note does not repeat it.
 */
export async function sendCards(
  handle: ReplyHandle,
  cards: readonly RenderedCard[],
  note: string,
): Promise<SendReplyResult> {
  const html = cards.map((card) => card.html).join("");
  const plain = cards.map((card) => card.plain).join("\n\n");
  const footer = noteHtml(note);
  if (footer !== undefined) {
    return sendRich(
      handle,
      { html: html + footer, skip_entity_detection: true },
      footer === "" ? plain : `${plain}\n\n${note}`,
    );
  }
  const result = await sendRich(
    handle,
    { html, skip_entity_detection: true },
    plain,
  );
  const noteResult = await sendReply(handle, note);
  return result.mode === "plain" ? result : noteResult;
}

type RichMessage =
  | { readonly markdown: string }
  | { readonly html: string; readonly skip_entity_detection: boolean };

/**
 * Only the rich attempt is guarded: a failure of the plain `post` propagates,
 * so the reply is never sent twice.
 */
async function sendRich(
  handle: ReplyHandle,
  message: RichMessage,
  text: string,
): Promise<SendReplyResult> {
  const source = "html" in message ? message.html : message.markdown;
  let fallback: SendReplyResult;
  if (source.length > RICH_MESSAGE_MAX_CHARS) {
    fallback = { mode: "plain", reason: "too-long" };
  } else if (!handle.chatId) {
    fallback = { mode: "plain", reason: "no-chat" };
  } else {
    try {
      const response = await handle.request("sendRichMessage", {
        chat_id: handle.chatId,
        rich_message: message,
      });
      if (accepted(response)) {
        return { mode: "rich" };
      }
      fallback = {
        mode: "plain",
        reason: "rejected",
        detail: rejectionDetail(response),
      };
    } catch (err) {
      fallback = {
        mode: "plain",
        reason: "error",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
  await handle.post(text);
  return fallback;
}
