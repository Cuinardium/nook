import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { type RunSandbox, runBounded } from "./sandbox-run.ts";

let killed = 0;
const sandbox: RunSandbox = {
  async spawn({ command }) {
    const child = spawn("bash", ["-c", `exec ${command}`]);
    const exited = new Promise<number>((resolve) => {
      child.on("close", (code) => resolve(code ?? 1));
    });
    return {
      stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
      wait: async () => ({ exitCode: await exited }),
      kill: async () => {
        killed += 1;
        child.kill("SIGKILL");
      },
    };
  },
};

describe("runBounded", () => {
  it("returns the output and the exit code", async () => {
    assert.deepEqual(await runBounded(sandbox, "bash -c 'echo a; echo b >&2; exit 3'"), {
      stdout: "a\n",
      stderr: "b\n",
      exitCode: 3,
    });
  });

  it("stops a command that never ends or never shuts up", async () => {
    killed = 0;
    await assert.rejects(runBounded(sandbox, "yes"), /demasiado/);
    await assert.rejects(
      runBounded(sandbox, "sleep 30", { timeoutMs: 100 }),
      /no terminó/,
    );
    assert.equal(killed, 2);
  });
});
