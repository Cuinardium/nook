import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readPastedCallback, waitForLocalCallback } from "./oauth-callback.ts";

const redirectUri = "http://127.0.0.1:8787/callback";

describe("pasted callback", () => {
  const read = (line: string) =>
    readPastedCallback(line, { redirectUri, state: "good" });

  it("accepts the full redirect URL", () => {
    assert.deepEqual(read(` ${redirectUri}?code=c&state=good&iss=i\n`), {
      code: "c",
      iss: "i",
    });
  });

  it("rejects bare codes, other URLs and a missing or wrong state", () => {
    for (const line of [
      "",
      "just-a-code",
      "code=c&state=good",
      "https://evil.example/callback?code=c&state=good",
      `${redirectUri}?code=c`,
      `${redirectUri}?code=c&state=bad`,
      `${redirectUri}?state=good`,
    ]) {
      assert.throws(() => read(line));
    }
  });
});

describe("local callback", () => {
  async function start(timeoutMs = 5_000) {
    let result: ReturnType<typeof waitForLocalCallback> | undefined;
    const port = await new Promise<number>((resolve) => {
      result = waitForLocalCallback({
        port: 0,
        state: "good",
        timeoutMs,
        onListening: resolve,
      });
      result.catch(() => undefined);
    });
    return { result, base: `http://127.0.0.1:${port}` };
  }

  it("ignores requests without the state, even errors, and echoes nothing", async () => {
    const { result, base } = await start();
    for (const path of [
      "//",
      "/favicon.ico",
      "/callback?error=access_denied",
      "/callback?state=<b>",
    ]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 404);
      assert.doesNotMatch(await res.text(), /<b>|access_denied/);
    }
    assert.equal((await fetch(`${base}/callback?code=c&state=good`)).status, 200);
    assert.equal((await result)?.code, "c");
  });

  it("fails on an error that carries the state", async () => {
    const { result, base } = await start();
    const res = await fetch(`${base}/callback?error=access_denied&state=good`);
    assert.equal(res.status, 400);
    await assert.rejects(async () => await result, /rechazada/);
  });

  it("times out", async () => {
    const { result } = await start(50);
    await assert.rejects(async () => await result, /tiempo de espera/);
  });
});
