import type { SandboxSession } from "eve/sandbox";

export type RunSandbox = Pick<SandboxSession, "spawn">;

type Bounds = { timeoutMs?: number; maxBytes?: number };

/** The command never finished, or wrote more than anything here ever should. */
export class SandboxRunError extends Error {
  override name = "SandboxRunError";
}

/**
 * Runs a command whose behaviour the sandbox controls. `sandbox.run()` buffers
 * all the output and waits forever; in here a replaced binary could use that to
 * exhaust the memory of the process that serves every user.
 */
export async function runBounded(
  sb: RunSandbox,
  command: string,
  { timeoutMs = 60_000, maxBytes = 4 * 1024 * 1024 }: Bounds = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const signal = AbortSignal.timeout(timeoutMs);
  const proc = await sb.spawn({ command, signal });

  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  let size = 0;
  const read = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const reader = stream.getReader();
    readers.push(reader);
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return Buffer.concat(chunks).toString("utf8");
      }
      size += value.byteLength;
      if (size > maxBytes) {
        throw new SandboxRunError("un comando del sandbox devolvió demasiado");
      }
      chunks.push(value);
    }
  };
  const expired = new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => reject(new SandboxRunError("un comando del sandbox no terminó")),
      { once: true },
    );
  });

  try {
    const [stdout, stderr, { exitCode }] = await Promise.race([
      Promise.all([read(proc.stdout), read(proc.stderr), proc.wait()]),
      expired,
    ]);
    return { stdout, stderr, exitCode };
  } catch (err) {
    // Not awaited: a sandbox that ignores us must not hold the caller.
    for (const reader of readers) {
      void reader.cancel().catch(() => undefined);
    }
    void Promise.resolve(proc.kill()).catch(() => undefined);
    if (signal.aborted && !(err instanceof SandboxRunError)) {
      throw new SandboxRunError("un comando del sandbox no terminó");
    }
    throw err;
  }
}
