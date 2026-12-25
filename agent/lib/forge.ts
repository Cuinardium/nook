/**
 * Network git, run in the app runtime.
 *
 * The forge token never enters the sandbox: the model has bash there, and
 * text it reads (bank transfer concepts, receipts) can carry instructions.
 * Everything that talks to the forge happens here instead, in a throwaway
 * bare repo, and commits cross to and from the sandbox as git bundles (see
 * lib/ledger-repo.ts). Bundles coming out of the sandbox are untrusted input.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NookUser } from "./users.ts";

/** Colon-separated GIT_ALLOW_PROTOCOL list. Tests widen it to `file`/`http`. */
export type GitTransport = { protocols: string };

const HTTPS_ONLY: GitTransport = { protocols: "https" };

const GIT_TIMEOUT_MS = 90_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Largest bundle accepted from the sandbox; a ledger push is a few KB. */
export const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;

/**
 * Same limit once unpacked: a few KB of pack can hold gigabytes, which git
 * would load to diff them.
 */
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

/** A transaction header in a -U0 diff: `+2026-01-31 …`, or `+01/31 …`. */
const ADDED_TRANSACTION =
  /^\+(?:\d{4}[-/.])?\d{1,2}[-/.]\d{1,2}(?=[\s=]|$)/gm;
const REMOVED_TRANSACTION =
  /^-(?:\d{4}[-/.])?\d{1,2}[-/.]\d{1,2}(?=[\s=]|$)/gm;

const SHA = /^[0-9a-f]{40}$/;

/** A git command (or a check on its result) failed. Never carries the token. */
export class GitError extends Error {
  override name = "GitError";
}

/** The remote has no commits yet, so there is no branch to follow. */
export class EmptyRemoteError extends GitError {
  override name = "EmptyRemoteError";
}

export type Commit = { sha: string; subject: string };

export type PendingChanges = {
  /** Oldest first. */
  commits: Commit[];
  /** Files changed between the merge base and the tip. */
  files: { path: string; added: string; removed: string }[];
  addedTransactions: number;
  removedTransactions: number;
  /** Journal hunks that touch existing lines, as `-old` / `+new` lines. */
  rewrittenLines: string[];
};

export type ForgeRepo = {
  /** Branch the remote HEAD points at: the only one nook reads or pushes. */
  readonly branch: string;
  /** Refreshes the branch from the remote and returns its tip. */
  fetch(): Promise<string>;
  /** Bundle of the branch, without what is reachable from `have` if known. */
  exportBundle(have: string | null): Promise<Uint8Array>;
  /** Validates an untrusted bundle, imports it and returns the branch tip. */
  importBundle(bundle: Uint8Array): Promise<string>;
  isAncestor(ancestor: string, descendant: string): Promise<boolean>;
  hasMerges(base: string, tip: string): Promise<boolean>;
  pendingChanges(base: string, tip: string): Promise<PendingChanges>;
  /** Fast-forward push of exactly `sha`. False when the remote moved. */
  push(sha: string): Promise<boolean>;
  /** Lines matching an extended regexp in the *.journal files at `sha`. */
  grepJournals(sha: string, pattern: string): Promise<string[]>;
};

/** The registry URL, without any userinfo someone may have typed into it. */
export function remoteUrl(user: NookUser): string {
  const url = new URL(user.repoUrl);
  url.username = "";
  url.password = "";
  return url.toString();
}

function basicAuth(user: NookUser): string {
  // Gitea expects the token's owning username in basic auth. GitHub PATs use
  // the fixed "x-access-token" username instead.
  const username =
    user.forge === "github" ? "x-access-token" : user.forgeUsername;
  return Buffer.from(`${username}:${user.token}`).toString("base64");
}

/** Config through the environment: argv is world-readable, environ is not. */
function configEnv(entries: [string, string][]): Record<string, string> {
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(entries.length),
  };
  for (const [i, [key, value]] of entries.entries()) {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  }
  return env;
}

const BASE_CONFIG: [string, string][] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["core.quotePath", "false"],
  ["credential.helper", ""],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  // A redirect could carry the Authorization header somewhere else.
  ["http.followRedirects", "false"],
  ["http.lowSpeedLimit", "1000"],
  ["http.lowSpeedTime", "30"],
];

type GitOptions = {
  /** Adds the credentials. Only for commands that talk to the forge. */
  network?: boolean;
  input?: Uint8Array;
  encoding?: BufferEncoding;
};

type GitOutput = { code: number; stdout: string; stderr: string };

/**
 * Runs fn against a fresh bare repo in a private temp directory, removed
 * afterwards even when fn throws. Nothing is shared between operations.
 */
export async function withForgeRepo<T>(
  user: NookUser,
  fn: (repo: ForgeRepo) => Promise<T>,
  options: { transport?: GitTransport; depth?: number } = {},
): Promise<T> {
  const { protocols } = options.transport ?? HTTPS_ONLY;
  const url = remoteUrl(user);
  if (!protocols.split(":").includes(new URL(url).protocol.slice(0, -1))) {
    throw new GitError("la URL del repo tiene que ser https");
  }

  // mkdtemp creates the directory with mode 0700.
  const dir = await mkdtemp(join(tmpdir(), "nook-git-"));
  const gitDir = join(dir, "repo.git");
  const baseEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: dir,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: protocols,
  };
  const localEnv = { ...baseEnv, ...configEnv(BASE_CONFIG) };
  const auth = basicAuth(user);
  const networkEnv = {
    ...baseEnv,
    ...configEnv([
      ...BASE_CONFIG,
      [
        `http.${new URL(url).origin}/.extraHeader`,
        `Authorization: Basic ${auth}`,
      ],
    ]),
  };
  // The forge may echo what it was sent; its output reaches logs and the model.
  const redact = (text: string) =>
    text.replaceAll(user.token, "***").replaceAll(auth, "***");

  const run = (
    args: string[],
    { network = false, input, encoding = "utf8" }: GitOptions = {},
  ): Promise<GitOutput> =>
    new Promise((resolve, reject) => {
      const child = execFile(
        "git",
        args,
        {
          cwd: dir,
          env: network ? networkEnv : localEnv,
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
          encoding,
        },
        (err, stdout, stderr) => {
          if (err && typeof err.code !== "number") {
            // Spawn failure, timeout or oversized output: no exit code.
            const why = err.killed ? "tardó demasiado" : String(err.code);
            reject(new GitError(`git ${args[0]} no terminó: ${why}`));
            return;
          }
          resolve({
            code: Number(err?.code ?? 0),
            stdout: redact(stdout),
            stderr: redact(stderr),
          });
        },
      );
      // git may exit before reading all of it; the exit code tells the story.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    });

  const git = async (args: string[], opts?: GitOptions): Promise<string> => {
    const out = await run(args, opts);
    if (out.code !== 0) {
      throw new GitError(
        out.stderr.trim() || `git ${args[0]} falló (${out.code})`,
      );
    }
    return out.stdout;
  };
  const inRepo = (...args: string[]) => ["--git-dir", gitDir, ...args];
  const unpackedBytes = async (): Promise<number> => {
    const sizes = await git(
      inRepo(
        "cat-file",
        "--batch-all-objects",
        // biome-ignore lint/security/noSecrets: a git format string
        "--batch-check=%(objectsize)",
        "--unordered",
      ),
    );
    return nonEmptyLines(sizes).reduce((sum, size) => sum + Number(size), 0);
  };

  try {
    await git(["init", "--quiet", "--bare", gitDir]);

    // All refs, not just HEAD: a HEAD that points at a missing branch is not
    // listed, and must not pass for an empty repo.
    const head = await git(["ls-remote", "--symref", url], { network: true });
    const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head)?.[1];
    if (!head.trim()) {
      throw new EmptyRemoteError("el repo remoto está vacío");
    }
    if (!branch) {
      throw new GitError("el repo remoto no tiene una rama por defecto");
    }
    const ref = `refs/heads/${branch}`;

    return await fn({
      branch,

      async fetch() {
        const depth = options.depth ? [`--depth=${options.depth}`] : [];
        await git(
          inRepo("fetch", "--quiet", "--no-tags", ...depth, url, `+${ref}:${ref}`),
          { network: true },
        );
        return (await git(inRepo("rev-parse", ref))).trim();
      },

      async exportBundle(have) {
        const file = join(dir, "out.bundle");
        const known =
          have !== null &&
          SHA.test(have) &&
          (await run(inRepo("merge-base", "--is-ancestor", have, ref))).code ===
            0;
        await git(
          inRepo(
            "bundle",
            "create",
            "--quiet",
            "--version=2",
            file,
            ref,
            ...(known ? [`^${have}`] : []),
          ),
        );
        return await readFile(file);
      },

      async importBundle(bundle) {
        const { sha, pack } = parseBundle(bundle, ref);
        const file = join(dir, "in.bundle");
        await writeFile(file, bundle, { mode: 0o600 });
        // Checks that the prerequisites are commits we got from the remote.
        await git(inRepo("bundle", "verify", "--quiet", file));
        // Unpacked by hand because older gits skip transfer.fsckObjects for
        // bundles. --strict runs fsck and requires every linked object.
        const before = await unpackedBytes();
        await git(inRepo("index-pack", "--stdin", "--fix-thin", "--strict"), {
          input: pack,
        });
        if ((await unpackedBytes()) - before > MAX_UNPACKED_BYTES) {
          throw new GitError("los commits del sandbox son demasiado grandes");
        }
        const type = await git(inRepo("cat-file", "-t", sha));
        if (type.trim() !== "commit") {
          throw new GitError("el bundle no apunta a un commit");
        }
        // A few trees that repeat each other expand to billions of paths, which
        // git diff would hold in memory. This one streams, so its output limit
        // stops it.
        await git(inRepo("ls-tree", "-r", "--name-only", sha));
        return sha;
      },

      async isAncestor(ancestor, descendant) {
        const out = await run(
          inRepo("merge-base", "--is-ancestor", ancestor, descendant),
        );
        if (out.code > 1) {
          throw new GitError(out.stderr.trim());
        }
        return out.code === 0;
      },

      async hasMerges(base, tip) {
        const count = await git(
          inRepo("rev-list", "--count", "--merges", `${base}..${tip}`),
        );
        return Number(count) > 0;
      },

      async pendingChanges(base, tip) {
        const log = await git(
          inRepo("log", "--reverse", "--format=%H %s", `${base}..${tip}`),
        );
        // Three dots: what the commits change, not what the remote gained.
        const range = [base, tip].join("...");
        // --text: a planted .gitattributes must not hide a journal as binary.
        const diff = ["diff", "--text", "--no-renames"];
        const numstat = await git(inRepo(...diff, "--numstat", range));
        const journals = await git(
          inRepo(...diff, "--unified=0", range, "--", "*.journal"),
        );
        return {
          commits: nonEmptyLines(log).map((line) => {
            const [sha = "", ...subject] = line.split(" ");
            return { sha, subject: subject.join(" ") };
          }),
          files: nonEmptyLines(numstat).map((line) => {
            const [added = "", removed = "", ...path] = line.split("\t");
            return { added, removed, path: path.join(" ") };
          }),
          addedTransactions: journals.match(ADDED_TRANSACTION)?.length ?? 0,
          removedTransactions: journals.match(REMOVED_TRANSACTION)?.length ?? 0,
          rewrittenLines: rewrittenLines(journals),
        };
      },

      async push(sha) {
        // A plain refspec: git refuses anything but a fast-forward.
        const out = await run(
          inRepo("push", "--porcelain", "--no-verify", url, `${sha}:${ref}`),
          { network: true },
        );
        if (out.code === 0) {
          return true;
        }
        const text = `${out.stderr}\n${out.stdout}`;
        // Only a moved remote is worth another cycle; anything else (auth,
        // network, a protected branch) fails the same way on a retry.
        if (/\[rejected\]|cannot lock ref|incorrect old value/i.test(text)) {
          return false;
        }
        throw new GitError(text.trim());
      },

      async grepJournals(sha, pattern) {
        const out = await run(
          inRepo("grep", "-h", "--text", "-E", "-e", pattern, sha, "--", "*.journal"),
        );
        if (out.code > 1) {
          throw new GitError(out.stderr.trim());
        }
        return nonEmptyLines(out.stdout);
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim());
}

/** The hunks of a -U0 diff that remove or change something. */
function rewrittenLines(diff: string): string[] {
  const found: string[] = [];
  let hunk: string[] | null = null;
  const flush = () => {
    if (hunk?.some((line) => line.startsWith("-"))) {
      found.push(...hunk);
    }
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@") || line.startsWith("diff --git ")) {
      flush();
      hunk = line.startsWith("@@") ? [] : null;
    } else if (/^[+-]/.test(line)) {
      hunk?.push(line);
    }
  }
  flush();
  return found;
}

/**
 * Splits a v2 bundle into its single ref and its pack. Stricter than git on
 * purpose: any other ref or a partial (filtered) v3 bundle is refused.
 */
function parseBundle(
  bundle: Uint8Array,
  ref: string,
): { sha: string; pack: Uint8Array } {
  if (bundle.byteLength > MAX_BUNDLE_BYTES) {
    throw new GitError("el bundle del sandbox es demasiado grande");
  }
  const bytes = Buffer.from(
    bundle.buffer,
    bundle.byteOffset,
    bundle.byteLength,
  );
  const end = bytes.indexOf("\n\n");
  const [signature, ...rest] = bytes
    .subarray(0, Math.max(end, 0))
    .toString("utf8")
    .split("\n");
  const refs = rest.filter((line) => !line.startsWith("-"));
  const sha = refs[0]?.slice(0, 40) ?? "";
  if (
    signature !== "# v2 git bundle" ||
    refs.length !== 1 ||
    !SHA.test(sha) ||
    refs[0] !== `${sha} ${ref}`
  ) {
    throw new GitError("el sandbox devolvió un bundle inválido");
  }
  return { sha, pack: bytes.subarray(end + 2) };
}
