/**
 * Test fixture: a bare "forge" repo and a stand-in sandbox, both in a temp
 * directory and both real git. The sandbox maps the container's /workspace
 * and /tmp paths into that directory.
 */

import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { type LedgerSandbox, REPO } from "./ledger-repo.ts";
import type { NookUser } from "./users.ts";

export type TestForge = Awaited<ReturnType<typeof createForge>>;

export async function createForge(
  branch: string,
  { empty = false }: { empty?: boolean } = {},
) {
  const base = await mkdtemp(join(tmpdir(), "nook-test-"));
  const root = join(base, "sandbox");
  const remoteDir = join(base, "remote.git");
  const work = join(base, "work");
  const ledger = join(root, "ledger");
  await mkdir(join(root, "tmp"), { recursive: true });

  const env = {
    PATH: process.env.PATH,
    HOME: root,
    LC_ALL: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const exec = (file: string, args: string[], cwd: string) =>
    new Promise<{ exitCode: number; stdout: string; stderr: string }>(
      (resolve) => {
        execFile(file, args, { cwd, env }, (err, stdout, stderr) => {
          resolve({ exitCode: err ? Number(err.code) || 1 : 0, stdout, stderr });
        });
      },
    );
  const must = async (file: string, args: string[], cwd: string) => {
    const out = await exec(file, args, cwd);
    if (out.exitCode !== 0) {
      throw new Error(`${args.join(" ")}: ${out.stderr}`);
    }
    return out.stdout.trim();
  };

  const user: NookUser = {
    principalId: "test",
    telegramUserId: "1",
    repoUrl: pathToFileURL(remoteDir).href,
    forge: "gitea",
    forgeUsername: "test",
    token: "not-a-real-token",
  };

  const inside = (text: string) =>
    text
      .replaceAll(REPO, ledger)
      .replaceAll("/tmp/nook-", join(root, "tmp", "nook-"))
      // The replacement above also hits the fixture's own temp paths.
      .replaceAll(join(root, "tmp", "nook-test-"), "/tmp/nook-test-");

  const forge = {
    base,
    user,
    root,
    ledger,
    remoteDir,
    basicAuth: Buffer.from(`${user.forgeUsername}:${user.token}`).toString(
      "base64",
    ),
    commands: [] as string[],
    written: [] as Buffer[],
    /** Hooks to interleave with, or tamper as, the sandbox. */
    onRead: async (): Promise<void> => undefined,
    onContent: (real: Buffer): Buffer => real,
    afterRun: async (_command: string): Promise<void> => undefined,

    /** Runs a command in the ledger clone, as the agent would. */
    sb: (command: string) => must("bash", ["-c", command], ledger),
    remote: (...args: string[]) =>
      must("git", ["--git-dir", remoteDir, ...args], base),
    async commitRemote(file: string, content: string): Promise<void> {
      const path = join(work, file);
      await must("git", ["fetch", "-q", "origin"], work);
      await must("git", ["reset", "-q", "--hard", `origin/${branch}`], work);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, { flag: "a" });
      await must("git", ["add", "-A"], work);
      await must("git", ["commit", "-qm", file], work);
      await must("git", ["push", "-q", "origin", `HEAD:${branch}`], work);
    },
    cleanup: () => rm(base, { recursive: true, force: true }),

    sandbox: {
      async spawn({ command }) {
        forge.commands.push(command);
        const child = spawn("bash", ["-c", inside(command)], {
          cwd: root,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const exited = new Promise<number>((resolve) => {
          child.on("close", (code) => resolve(code ?? 1));
        });
        return {
          stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
          stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
          async wait() {
            const exitCode = await exited;
            await forge.afterRun(command);
            return { exitCode };
          },
          async kill() {
            child.kill("SIGKILL");
          },
        };
      },
      async readFile({ path }): Promise<ReadableStream<Uint8Array>> {
        const bytes: Buffer = forge.onContent(await readFile(inside(path)));
        await forge.onRead();
        return new Blob([new Uint8Array(bytes)]).stream();
      },
      async writeBinaryFile({ path, content }) {
        forge.written.push(Buffer.from(content));
        await writeFile(inside(path), content);
      },
      async removePath({ path, recursive = false, force = false }) {
        await rm(inside(path), { recursive, force });
      },
    } satisfies LedgerSandbox,
  };

  await must("git", ["init", "-q", "--bare", "-b", branch, remoteDir], base);
  if (!empty) {
    await must("git", ["init", "-q", "-b", branch, work], base);
    await must("git", ["config", "user.name", "remoto"], work);
    await must("git", ["config", "user.email", "r@x.org"], work);
    await must("git", ["remote", "add", "origin", remoteDir], work);
    await writeFile(join(work, "main.journal"), "account activos:caja\n");
    await must("git", ["add", "-A"], work);
    await must("git", ["commit", "-qm", "inicio"], work);
    await must("git", ["push", "-q", "origin", branch], work);
  }
  return forge;
}
