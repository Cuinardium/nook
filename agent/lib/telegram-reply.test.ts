import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  escapeDollars,
  RICH_MESSAGE_MAX_CHARS,
  type ReplyHandle,
  sendCards,
  sendReply,
  separateLines,
} from "./telegram-reply.ts";

type Call = { method: string; body?: Record<string, unknown> };

function fakeHandle(
  respond: () => Promise<{ body: unknown; ok: boolean; status: number }>,
  chatId = "42",
) {
  const requests: Call[] = [];
  const posts: string[] = [];
  const handle: ReplyHandle = {
    chatId,
    async request(method, body) {
      requests.push({ method, body });
      return respond();
    },
    async post(message) {
      posts.push(message);
      return {};
    },
  };
  return { handle, requests, posts };
}

const okResponse = async () => ({
  body: { ok: true, result: { message_id: 1 } },
  ok: true,
  status: 200,
});

describe("sendReply", () => {
  it("sends a rich Markdown message and does not post plain text", async () => {
    const f = fakeHandle(okResponse);
    const result = await sendReply(f.handle, "Usé `gastos:comida`");
    assert.deepEqual(result, { mode: "rich" });
    assert.deepEqual(f.requests, [
      {
        method: "sendRichMessage",
        body: {
          chat_id: "42",
          rich_message: { markdown: "Usé `gastos:comida`" },
        },
      },
    ]);
    assert.deepEqual(f.posts, []);
  });

  it("falls back to plain text when Telegram rejects the message", async () => {
    const f = fakeHandle(async () => ({
      body: { ok: false, description: "Bad Request: can't parse" },
      ok: false,
      status: 400,
    }));
    const result = await sendReply(f.handle, "**roto");
    assert.equal(result.mode, "plain");
    assert.equal(result.mode === "plain" && result.reason, "rejected");
    assert.match(
      (result.mode === "plain" && result.detail) || "",
      /HTTP 400: Bad Request/,
    );
    assert.deepEqual(f.posts, ["**roto"]);
  });

  it("falls back to plain text when the request throws", async () => {
    const f = fakeHandle(async () => {
      throw new TypeError("fetch failed");
    });
    const result = await sendReply(f.handle, "hola");
    assert.equal(result.mode === "plain" && result.reason, "error");
    assert.deepEqual(f.posts, ["hola"]);
  });

  it("skips the rich attempt for text over the limit", async () => {
    const f = fakeHandle(okResponse);
    const text = "x".repeat(RICH_MESSAGE_MAX_CHARS + 1);
    const result = await sendReply(f.handle, text);
    assert.equal(result.mode === "plain" && result.reason, "too-long");
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.posts, [text]);
  });

  it("skips the rich attempt without a chat id", async () => {
    const f = fakeHandle(okResponse, "");
    const result = await sendReply(f.handle, "hola");
    assert.equal(result.mode === "plain" && result.reason, "no-chat");
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.posts, ["hola"]);
  });

  it("propagates a failure of the plain post", async () => {
    const f = fakeHandle(async () => ({ body: {}, ok: false, status: 500 }));
    f.handle.post = async () => {
      throw new Error("down");
    };
    await assert.rejects(sendReply(f.handle, "hola"), /down/);
  });
});

describe("escapeDollars", () => {
  const cases: [string, string, string][] = [
    ["amounts in text", "a $10 y $-20", "a \\$10 y \\$-20"],
    ["bold amounts", "**$10**", "**\\$10**"],
    ["table cells", "| a | $1 |\n| b | $2 |", "| a | \\$1 |\n| b | \\$2 |"],
    ["inline code", "`x $1` $2 ``a ` $3``", "`x $1` \\$2 ``a ` $3``"],
    ["fenced code", "$1\n```\na $2\n```\n$3", "\\$1\n```\na $2\n```\n\\$3"],
    ["an unclosed fence", "$1\n```\na $2", "\\$1\n```\na $2"],
    ["an already escaped dollar", "\\$1", "\\$1"],
    ["an unpaired backtick", "a ` $1", "a ` \\$1"],
  ];
  for (const [name, input, expected] of cases) {
    it(`handles ${name}`, () => {
      assert.equal(escapeDollars(input), expected);
    });
  }

  it("is applied to the rich message but not to the plain fallback", async () => {
    const f = fakeHandle(async () => ({ body: {}, ok: false, status: 400 }));
    await sendReply(f.handle, "$1 y $2");
    assert.deepEqual(f.requests[0]?.body?.rich_message, {
      markdown: "\\$1 y \\$2",
    });
    assert.deepEqual(f.posts, ["$1 y $2"]);
  });
});

describe("separateLines", () => {
  const cases: [string, string, string][] = [
    ["plain lines", "a\nb\nc", "a\n\nb\n\nc"],
    ["existing paragraphs", "a\n\nb", "a\n\nb"],
    ["lists", "a:\n- b\n- c\n1. d", "a:\n- b\n- c\n1. d"],
    ["tables", "| a | b |\n|---|--:|\n| c | d |", "| a | b |\n|---|--:|\n| c | d |"],
    ["text after a table", "| c | d |\nfin", "| c | d |\n\nfin"],
    ["a bold title", "a\n**b**\n| c |", "a\n\n**b**\n| c |"],
    ["fenced code", "```\na\nb\n```\nc\nd", "```\na\nb\n```\n\nc\n\nd"],
    ["an unclosed fence", "```\na\nb", "```\na\nb"],
  ];
  for (const [name, input, expected] of cases) {
    it(`handles ${name}`, () => {
      assert.equal(separateLines(input), expected);
    });
  }
});

describe("sendCards", () => {
  const card = { html: "<p>card</p>", plain: "card" };

  it("sends the card and the note in one message", async () => {
    const f = fakeHandle(okResponse);
    await sendCards(f.handle, [card], "Asumí BBVA.");
    assert.deepEqual(
      f.requests.map((r) => r.body?.rich_message),
      [{ html: "<p>card</p><p>Asumí BBVA.</p>", skip_entity_detection: true }],
    );
  });

  it("keeps the data of the card in the plain fallback", async () => {
    const f = fakeHandle(async () => ({ body: {}, ok: false, status: 400 }));
    await sendCards(f.handle, [card], "Asumí BBVA.");
    assert.deepEqual(f.posts, ["card\n\nAsumí BBVA."]);
  });

  it("sends a structured note as a second message", async () => {
    const f = fakeHandle(okResponse);
    await sendCards(f.handle, [card], "Falta:\n- a");
    assert.equal(f.requests.length, 2);
  });
});
