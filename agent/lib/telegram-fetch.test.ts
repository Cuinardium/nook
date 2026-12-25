import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withoutLinkPreviews } from "./telegram-fetch.ts";

describe("withoutLinkPreviews", () => {
  it("covers sent and edited messages, and nothing else", async () => {
    const bodies: unknown[] = [];
    const fake = withoutLinkPreviews(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    });
    for (const method of ["sendMessage", "editMessageText", "sendChatAction"]) {
      await fake(`https://api.telegram.org/botX/${method}`, {
        method: "POST",
        body: JSON.stringify({ chat_id: 1 }),
      });
    }
    const off = { chat_id: 1, link_preview_options: { is_disabled: true } };
    assert.deepEqual(bodies, [off, off, { chat_id: 1 }]);
  });
});
