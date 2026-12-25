/**
 * The ledger clone in the sandbox (/workspace/ledger) and its sync with the
 * user's forge.
 *
 * Local git (add, commit, status, rebase --continue…) is free: the agent runs
 * it via `bash` and nook trusts its criteria. The sandbox has no network and
 * no credentials, so the forge side runs in the app runtime (lib/forge.ts)
 * and commits cross over as git bundles:
 *
 *   pull: runtime fetches -> bundle in -> sandbox rebases
 *   push: the same, then bundle out -> runtime validates it and pushes
 *
 * Nothing the sandbox says is trusted for a push. The remote URL comes from
 * the user registry, the branch from the remote, and the commit from the
 * validated bundle, which must match what the user approved.
 *
 * Contract: no caller of this module ever sees raw git output. Each entry
 * point returns a `LedgerOutcome`, and the model communicates the result to
 * the user.
 */

import { randomUUID } from "node:crypto";
import type { SandboxSession } from "eve/sandbox";
import type { ToolModelOutput } from "eve/tools";
import { z } from "zod";
import {
  EmptyRemoteError,
  type ForgeRepo,
  GitError,
  type GitTransport,
  MAX_BUNDLE_BYTES,
  type PendingChanges,
  remoteUrl,
  withForgeRepo,
} from "./forge.ts";
import { runBounded, SandboxRunError } from "./sandbox-run.ts";
import type { NookUser } from "./users.ts";

export const REPO = "/workspace/ledger";

/**
 * Paths the agent may leave dirty without blocking a push/pull.
 * - `precios/` holds local price caches (dolares.journal, stocks.journal)
 *   that `update_prices` rewrites but must never be pushed.
 * - `.gitignore` itself stays a manual user concern.
 */
function isIgnoredDirtyPath(path: string): boolean {
  return path === ".gitignore" || path.startsWith("precios/");
}

function isRelevantDirtyLine(line: string): boolean {
  // porcelain: XY<space>path[ -> orig]. Staged changes count too: a rebase
  // would stash them. Unmerged paths count wherever they are.
  if (line.length < 3) {
    return false;
  }
  if (/^(?:U.|.U|AA|DD)/.test(line)) {
    return true;
  }
  const raw = line.slice(3).trim();
  // Handle renames: "R  old -> new" — check the destination.
  const arrow = raw.indexOf(" -> ");
  const path = arrow >= 0 ? raw.slice(arrow + 4).trim() : raw;
  const unquoted =
    path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
  return !isIgnoredDirtyPath(unquoted);
}

export const outcomeSchema = z.discriminatedUnion("status", [
  /** Pending commits were rebased onto the remote and pushed. */
  z.object({ status: z.literal("pushed"), sha: z.string() }),
  /** Remote changes were fetched and rebased; nothing was pushed. */
  z.object({ status: z.literal("pulled"), sha: z.string() }),
  /** Nothing to push, or the remote brought nothing new. */
  z.object({ status: z.literal("clean"), reason: z.string() }),
  /** Rebase stopped on conflicts. The repo is mid-rebase, awaiting a fix. */
  z.object({
    status: z.literal("conflict"),
    files: z.array(z.string()),
    detail: z.string(),
  }),
  /** The rebase landed but the network/auth side of the push failed. */
  z.object({
    status: z.literal("push_failed"),
    sha: z.string(),
    detail: z.string(),
  }),
  /** The fetch/rebase side of a pull failed (network/auth/no upstream). */
  z.object({ status: z.literal("pull_failed"), detail: z.string() }),
  /** Refused: wrong remote, or a dirty worktree that would block the rebase. */
  z.object({
    status: z.literal("blocked"),
    reason: z.string(),
    files: z.array(z.string()),
  }),
]);

export type LedgerOutcome = z.infer<typeof outcomeSchema>;
export type LedgerStatus = LedgerOutcome["status"];

/**
 * What the model reads for a ledger outcome. Successes stay structured JSON;
 * failures become an error result (eve's `error-text`) carrying the outcome
 * plus the next step, so the provider flags them as errors while the call
 * still completes and hooks/audit keep the full structured output.
 * Hand-written literal (not `toolOutput`) so this module stays runtime-free
 * of eve and testable under `node --test`.
 */
export function ledgerModelOutput(outcome: LedgerOutcome): ToolModelOutput {
  const next = nextStepFor(outcome);
  if (next === undefined) {
    return { type: "json", value: outcome };
  }
  return {
    type: "error-text",
    value: `${JSON.stringify(outcome)}\n\nPróximo paso: ${next}`,
  };
}

function nextStepFor(outcome: LedgerOutcome): string | undefined {
  switch (outcome.status) {
    case "pushed":
    case "pulled":
    case "clean":
      return undefined;
    case "conflict":
      return (
        "hay un rebase en curso. Resolvé los marcadores en `files` (conservá " +
        "tus entradas, respetá lo que cambió el remoto), corré `hledger check`, " +
        "`git add` + `git rebase --continue` y llamá `push`. Si te excede, " +
        "`git rebase --abort` y avisale al usuario."
      );
    case "push_failed":
      return (
        "los commits quedaron locales. Reintentá `push` una sola vez; si " +
        "vuelve a fallar, avisá en una línea y pará."
      );
    case "pull_failed":
      return (
        "el repo local quedó como estaba. Avisá en una línea y pará; no " +
        "reintentes a ciegas."
      );
    case "blocked":
      return (
        "arreglá la causa que indica `reason` (por ejemplo, commitear lo " +
        "pendiente) antes de volver a llamar. No repitas la misma llamada " +
        "salvo que `reason` lo pida."
      );
  }
}

/** The slice of a sandbox session this module needs. */
export type LedgerSandbox = Pick<
  SandboxSession,
  "spawn" | "readFile" | "writeBinaryFile"
>;

type SyncOptions = { transport?: GitTransport };

type GitResult = { stdout: string; stderr: string; code: number };

/**
 * No secrets are at stake in here, but a planted hook or fsmonitor should not
 * decide how nook's own commands behave either.
 */
const SANDBOX_GIT = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false";

const BUNDLE_READ_TIMEOUT_MS = 60_000;

async function runGit(sb: LedgerSandbox, args: string): Promise<GitResult> {
  const res = await runBounded(sb, `${SANDBOX_GIT} -C ${REPO} ${args}`);
  return { stdout: res.stdout, stderr: res.stderr, code: res.exitCode };
}

/** Runs a git command and throws when it fails; for steps with no recovery. */
async function git(sb: LedgerSandbox, args: string): Promise<string> {
  const res = await runGit(sb, args);
  if (res.code !== 0) {
    throw new GitError(
      `ledger: \`git ${args}\` falló (${res.code}): ${firstLines(res.stderr || res.stdout, 3)}`,
    );
  }
  return res.stdout;
}

function isGitFailure(err: unknown): err is Error {
  return err instanceof GitError || err instanceof SandboxRunError;
}

/** Rebasing would flatten them silently, dropping how they were resolved. */
async function hasLocalMerges(
  sb: LedgerSandbox,
  repo: ForgeRepo,
): Promise<boolean> {
  const count = await git(
    sb,
    `rev-list --count --merges ${trackingRef(repo)}..HEAD`,
  );
  return count.trim() !== "0";
}

/** Branch names come from the remote and may hold shell metacharacters. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function firstLines(text: string, count: number): string {
  return text.trim().split("\n").slice(0, count).join("\n");
}

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim());
}

function normalizeRemote(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
}

/**
 * Pushes never read `origin` from the sandbox, so a tampered remote cannot
 * redirect them. It is still refused: it means something went wrong in the
 * clone, and the agent should not keep working on it as if nothing happened.
 */
async function remoteMismatch(
  sb: LedgerSandbox,
  user: NookUser,
): Promise<string | null> {
  const url = remoteUrl(user);
  const expected = normalizeRemote(url);
  const fetch = await runGit(sb, "remote get-url origin");
  if (fetch.code !== 0) {
    return "el repo no tiene remote `origin`";
  }
  if (normalizeRemote(fetch.stdout) !== expected) {
    return `origin apunta a ${fetch.stdout.trim()}, esperaba ${url}`;
  }
  const push = await runGit(sb, "remote get-url --push origin");
  if (push.code === 0 && normalizeRemote(push.stdout) !== expected) {
    return `el push-URL de origin apunta a ${push.stdout.trim()}, esperaba ${url}`;
  }
  return null;
}

async function relevantDirty(sb: LedgerSandbox): Promise<string[]> {
  return lines((await runGit(sb, "status --porcelain")).stdout).filter(
    isRelevantDirtyLine,
  );
}

async function rebaseInProgress(sb: LedgerSandbox): Promise<boolean> {
  const probe = await runBounded(
    sb,
    `test -d ${REPO}/.git/rebase-merge -o -d ${REPO}/.git/rebase-apply`,
  );
  return probe.exitCode === 0;
}

async function conflictOutcome(
  sb: LedgerSandbox,
  detail: string,
): Promise<LedgerOutcome> {
  const files = lines(
    (await runGit(sb, "diff --name-only --diff-filter=U")).stdout,
  );
  return { status: "conflict", files, detail };
}

async function headSha(sb: LedgerSandbox): Promise<string> {
  return (await git(sb, "rev-parse --short HEAD")).trim();
}

/** Commits ahead of the upstream; `null` when there is no upstream to compare. */
async function aheadCount(sb: LedgerSandbox): Promise<number | null> {
  const res = await runGit(sb, "rev-list --count @{u}..HEAD");
  if (res.code !== 0) {
    return null;
  }
  const n = Number.parseInt(res.stdout.trim(), 10);
  return Number.isNaN(n) ? null : n;
}

/** Runs fn with a bundle path in the sandbox that is removed afterwards. */
async function withSandboxBundle<T>(
  sb: LedgerSandbox,
  fn: (path: string) => Promise<T>,
): Promise<T> {
  const path = `/tmp/nook-${randomUUID()}.bundle`;
  try {
    return await fn(path);
  } finally {
    await runBounded(sb, `rm -f ${path}`);
  }
}

/** Reads a file the sandbox controls: it may be endless, or never answer. */
async function readCapped(
  sb: LedgerSandbox,
  path: string,
): Promise<Uint8Array> {
  const stream = await sb.readFile({
    path,
    signal: AbortSignal.timeout(BUNDLE_READ_TIMEOUT_MS),
  });
  if (!stream) {
    throw new GitError("el sandbox no generó el bundle");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > MAX_BUNDLE_BYTES) {
      throw new GitError("el bundle del sandbox es demasiado grande");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function trackingRef(repo: ForgeRepo): string {
  return shellQuote(`refs/remotes/origin/${repo.branch}`);
}

/**
 * What `git fetch` would do: the remote's tip lands in the sandbox's tracking
 * ref. Returns that tip. The working tree is left alone.
 */
async function fetchIntoSandbox(
  sb: LedgerSandbox,
  repo: ForgeRepo,
): Promise<string> {
  const tip = await repo.fetch();
  const current = await runGit(
    sb,
    `rev-parse --verify --quiet ${trackingRef(repo)}`,
  );
  const have = current.code === 0 ? current.stdout.trim() : null;
  if (have === tip) {
    return tip;
  }
  const bundle = await repo.exportBundle(have);
  await withSandboxBundle(sb, async (path) => {
    await sb.writeBinaryFile({ path, content: bundle });
    const refspec = shellQuote(
      `+refs/heads/${repo.branch}:refs/remotes/origin/${repo.branch}`,
    );
    await git(sb, `fetch --quiet --no-tags ${path} ${refspec}`);
  });
  return tip;
}

/** Reason to refuse when HEAD is not on the branch the remote follows. */
async function wrongBranch(
  sb: LedgerSandbox,
  repo: ForgeRepo,
): Promise<LedgerOutcome | null> {
  const head = await runGit(sb, "symbolic-ref --quiet --short HEAD");
  const current = head.stdout.trim();
  if (head.code === 0 && current === repo.branch) {
    return null;
  }
  return {
    status: "blocked",
    reason: `el repo está en ${current ? `la rama ${current}` : "un commit suelto"}; el ledger se sincroniza solo en ${repo.branch}`,
    files: [],
  };
}

/** Rebases HEAD onto the tracking ref. Returns an outcome only if it needs a hand. */
async function rebaseOntoRemote(
  sb: LedgerSandbox,
  repo: ForgeRepo,
): Promise<LedgerOutcome | null> {
  const upstream = trackingRef(repo);
  const upToDate = await runGit(sb, `merge-base --is-ancestor ${upstream} HEAD`);
  if (upToDate.code === 0) {
    return null;
  }
  // --fork-point is what `git pull --rebase` does. The only dirt that gets
  // this far is ignorable (price caches), so stashing it around is safe.
  const rebase = await runGit(sb, `rebase --fork-point --autostash ${upstream}`);
  if (rebase.code === 0) {
    // git exits 0 even when the stashed changes do not apply cleanly.
    const files = lines(
      (await runGit(sb, "diff --name-only --diff-filter=U")).stdout,
    );
    return files.length === 0
      ? null
      : {
          status: "blocked",
          reason:
            "el rebase terminó, pero los cambios locales sin commitear chocan con el remoto; resolvé los marcadores (la copia quedó en `git stash`) y volvé a llamar",
          files,
        };
  }
  const detail = firstLines(rebase.stderr || rebase.stdout, 4);
  if (await rebaseInProgress(sb)) {
    return await conflictOutcome(sb, detail);
  }
  throw new GitError(detail);
}

/**
 * Brings the commits the remote lacks into the runtime repo. Returns the sha
 * read from the validated bundle, or null when there is nothing to push.
 */
async function exportFromSandbox(
  sb: LedgerSandbox,
  repo: ForgeRepo,
  remoteTip: string,
): Promise<string | null> {
  const range = `${shellQuote(`refs/heads/${repo.branch}`)} ^${remoteTip}`;
  // git refuses to create an empty bundle.
  if ((await git(sb, `rev-list --count ${range}`)).trim() === "0") {
    return null;
  }
  return await withSandboxBundle(sb, async (path) => {
    await git(sb, `bundle create --quiet --version=2 ${path} ${range}`);
    return await repo.importBundle(await readCapped(sb, path));
  });
}

/** Local reasons not to push, checked before any network. */
async function pushPreflight(
  sb: LedgerSandbox,
  user: NookUser,
): Promise<LedgerOutcome | null> {
  const mismatch = await remoteMismatch(sb, user);
  if (mismatch) {
    return { status: "blocked", reason: mismatch, files: [] };
  }

  // First: the unresolved files of a rebase would also read as dirty.
  if (await rebaseInProgress(sb)) {
    return await conflictOutcome(
      sb,
      "hay un rebase en curso de un intento anterior",
    );
  }

  const dirty = await relevantDirty(sb);
  if (dirty.length > 0) {
    return {
      status: "blocked",
      reason: "hay cambios sin commitear; commitealos con git antes de pushear",
      files: dirty,
    };
  }

  if ((await aheadCount(sb)) === 0) {
    return ALREADY_SYNCED;
  }
  return null;
}

const ALREADY_SYNCED: LedgerOutcome = {
  status: "clean",
  reason: "el repo ya está sincronizado",
};

const MERGES_PENDING: LedgerOutcome = {
  status: "blocked",
  reason:
    "hay commits de merge sin pushear; aplanalos con `git rebase @{u}` y volvé a llamar `push`",
  files: [],
};

const APPROVAL_STALE: LedgerOutcome = {
  status: "blocked",
  reason:
    "los commits no son los que aprobó el usuario (cambiaron desde la tarjeta); volvé a llamar `push` para pedir otra aprobación",
  files: [],
};

const REMOTE_MOVED: LedgerOutcome = {
  status: "blocked",
  reason:
    "el remoto cambió desde que el usuario aprobó, así que no se pusheó nada; volvé a llamar `push` para pedir otra aprobación",
  files: [],
};

/** The commit a card described, and the remote tip it was compared with. */
export type PushApproval = { sha: string; base: string };

/** What the approval card shows, and what an approval of it is good for. */
export type PushPreview = { approval: PushApproval | null; summary: string };

/**
 * Rebases the pending commits onto the remote and describes them for the
 * approval card. Computed from the bundle, in the runtime: the sandbox cannot
 * misreport what it holds. Rebasing first means the card shows the very commit
 * that will land. A null approval means nothing can be pushed; `pushPending`
 * will then say why. On conflict the repo is deliberately left mid-rebase for
 * the agent to resolve with local git.
 */
async function previewPushNow(
  sb: LedgerSandbox,
  user: NookUser,
  options: SyncOptions = {},
): Promise<PushPreview> {
  const nothing = (outcome: LedgerOutcome): PushPreview => ({
    approval: null,
    summary: `No hay nada listo para pushear: ${"reason" in outcome ? outcome.reason : "hay un rebase en curso"}.`,
  });
  try {
    const refused = await pushPreflight(sb, user);
    if (refused) {
      return nothing(refused);
    }
    return await withForgeRepo(
      user,
      async (repo) => {
        const tip = await fetchIntoSandbox(sb, repo);
        const off = await wrongBranch(sb, repo);
        if (off) {
          return nothing(off);
        }
        if (await hasLocalMerges(sb, repo)) {
          return nothing(MERGES_PENDING);
        }
        const stopped = await rebaseOntoRemote(sb, repo);
        if (stopped) {
          return nothing(stopped);
        }
        const sha = await exportFromSandbox(sb, repo, tip);
        if (!sha) {
          return nothing(ALREADY_SYNCED);
        }
        if (await repo.hasMerges(tip, sha)) {
          return nothing(MERGES_PENDING);
        }
        if (!(await repo.isAncestor(tip, sha))) {
          return nothing(APPROVAL_STALE);
        }
        return { approval: { sha, base: tip }, summary: pushSummary(await repo.pendingChanges(tip, sha)) };
      },
      options,
    );
  } catch (err) {
    if (isGitFailure(err)) {
      return {
        approval: null,
        summary: "No pude leer los commits pendientes, así que no voy a pushear.",
      };
    }
    throw err;
  }
}

/** Telegram drops the approve button past 4000 characters; stay far below. */
const MAX_LISTED = 8;
const MAX_LINE = 60;

export function pushSummary(changes: PendingChanges): string {
  const { commits, addedTransactions, removedTransactions } = changes;
  // Files that lose something first, so a long list cannot push them out.
  const files = [...changes.files].sort(
    (a, b) => Number(a.removed === "0") - Number(b.removed === "0"),
  );
  const counts = [
    plural(commits.length, "commit", "commits"),
    plural(addedTransactions, "transacción nueva", "transacciones nuevas"),
  ];
  if (removedTransactions > 0) {
    counts.push(
      plural(
        removedTransactions,
        "transacción quitada o cambiada",
        "transacciones quitadas o cambiadas",
      ),
    );
  }
  return [
    counts.join(", "),
    "",
    ...listed(commits.map((commit) => `• ${oneLine(commit.subject)}`)),
    "",
    ...listed(
      files.map((f) => `${oneLine(f.path)} (+${f.added} -${f.removed})`),
    ),
    ...(changes.rewrittenLines.length > 0
      ? [
          "",
          "Cambia líneas que ya estaban:",
          ...listed(changes.rewrittenLines.map(oneLine)),
        ]
      : []),
  ].join("\n");
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function listed(items: string[]): string[] {
  const rest = items.length - MAX_LISTED;
  return rest > 0
    ? [...items.slice(0, MAX_LISTED), `… y ${rest} más`]
    : items;
}

/** Subjects and paths are untrusted: no control or text-direction characters. */
function oneLine(text: string): string {
  const clean = [...text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")];
  return clean.length > MAX_LINE
    ? `${clean.slice(0, MAX_LINE - 1).join("")}…`
    : clean.join("");
}

/**
 * Push exactly the commit the user approved, onto exactly the remote tip its
 * card was compared with. If either changed, nothing is pushed: the next call
 * rebases and shows a new card.
 */
async function pushPendingNow(
  sb: LedgerSandbox,
  user: NookUser,
  approval: PushApproval | null,
  options: SyncOptions = {},
): Promise<LedgerOutcome> {
  const refused = await pushPreflight(sb, user);
  if (refused) {
    return refused;
  }

  const before = await headSha(sb);
  try {
    return await withForgeRepo(
      user,
      async (repo): Promise<LedgerOutcome> => {
        const tip = await fetchIntoSandbox(sb, repo);
        const off = await wrongBranch(sb, repo);
        if (off) {
          return off;
        }
        const sha = await exportFromSandbox(sb, repo, tip);
        if (!sha) {
          return ALREADY_SYNCED;
        }
        if (await repo.hasMerges(tip, sha)) {
          return MERGES_PENDING;
        }
        if (sha !== approval?.sha) {
          return APPROVAL_STALE;
        }
        if (tip !== approval.base || !(await repo.push(sha))) {
          return REMOTE_MOVED;
        }
        // The push landed whatever happens here; a stale tracking ref only
        // means the next fetch has something to bring.
        await runGit(sb, `update-ref ${trackingRef(repo)} ${sha}`).catch(
          () => undefined,
        );
        return { status: "pushed", sha: sha.slice(0, before.length) };
      },
      options,
    );
  } catch (err) {
    if (isGitFailure(err)) {
      return {
        status: "push_failed",
        sha: before,
        detail: firstLines(err.message, 4),
      };
    }
    throw err;
  }
}

/**
 * Bring remote changes in without pushing anything. For reviewing work pushed
 * from another machine: fetch + rebase, then stop. Local commits (if any)
 * are rebased onto the remote and left unpushed — run `push` afterwards to
 * push them. On conflict the repo is left mid-rebase for the agent to
 * resolve with local git, same as the push path.
 */
async function pullOnlyNow(
  sb: LedgerSandbox,
  user: NookUser,
  options: SyncOptions = {},
): Promise<LedgerOutcome> {
  const mismatch = await remoteMismatch(sb, user);
  if (mismatch) {
    return { status: "blocked", reason: mismatch, files: [] };
  }

  if (await rebaseInProgress(sb)) {
    return await conflictOutcome(
      sb,
      "hay un rebase en curso de un intento anterior",
    );
  }

  const dirty = await relevantDirty(sb);
  if (dirty.length > 0) {
    return {
      status: "blocked",
      reason: "hay cambios sin commitear; commitealos con git antes de traer",
      files: dirty,
    };
  }

  const before = await headSha(sb);
  try {
    const stopped = await withForgeRepo(
      user,
      async (repo) => {
        await fetchIntoSandbox(sb, repo);
        return (
          (await wrongBranch(sb, repo)) ?? (await rebaseOntoRemote(sb, repo))
        );
      },
      options,
    );
    if (stopped) {
      return stopped;
    }
  } catch (err) {
    if (isGitFailure(err)) {
      return { status: "pull_failed", detail: firstLines(err.message, 4) };
    }
    throw err;
  }

  const after = await headSha(sb);
  if (after === before) {
    return { status: "clean", reason: "el remoto no trajo nada nuevo" };
  }
  return { status: "pulled", sha: after };
}

/**
 * Fresh clone at session start. `origin` keeps the real URL so local git
 * (`status`, `@{u}`) reads naturally, though the sandbox can never reach it.
 */
export async function cloneLedger(
  sb: LedgerSandbox,
  user: NookUser,
  options: SyncOptions = {},
): Promise<void> {
  await withForgeRepo(
    user,
    async (repo) => {
      await repo.fetch();
      const bundle = await repo.exportBundle(null);
      await withSandboxBundle(sb, async (path) => {
        await sb.writeBinaryFile({ path, content: bundle });
        await runBounded(sb, `rm -rf ${REPO}`);
        const clone = await runBounded(
          sb,
          `${SANDBOX_GIT} clone --quiet --branch ${shellQuote(repo.branch)} ${path} ${REPO}`,
        );
        if (clone.exitCode !== 0) {
          throw new GitError(
            `ledger: falló el clone: ${firstLines(clone.stderr, 3)}`,
          );
        }
      });
      await git(sb, `remote set-url origin ${shellQuote(remoteUrl(user))}`);
    },
    options,
  );
}

/**
 * Every `uala-id: <id>` tag in the journals at the tip of the remote branch.
 * Reads the forge directly, so what a sandbox claims to have recorded does
 * not count until it is pushed.
 */
export async function remoteUalaIds(
  user: NookUser,
  options: SyncOptions = {},
): Promise<Set<string>> {
  try {
    return await withForgeRepo(
      user,
      async (repo) => {
        const tip = await repo.fetch();
        // hledger reads tags only inside comments; a value ends at a comma.
        const found = await repo.grepJournals(tip, ";.*uala-id:");
        const ids = found.flatMap((line) =>
          [
            ...line
              .slice(line.indexOf(";"))
              .matchAll(/(?<![\w-])uala-id:([^,]*)/g),
          ].map((match) => (match[1] ?? "").trim()),
        );
        return new Set(ids.filter((id) => id !== ""));
      },
      { ...options, depth: 1 },
    );
  } catch (err) {
    if (err instanceof EmptyRemoteError) {
      return new Set();
    }
    throw err;
  }
}

/** Last sync queued for each user. */
const queues = new Map<string, Promise<unknown>>();

/**
 * One sync at a time per user: the model can call `push` and `pull` in
 * parallel, and two rebases in the same clone break each other.
 */
function oneAtATime<A extends [LedgerSandbox, NookUser, ...unknown[]], T>(
  sync: (...args: A) => Promise<T>,
): (...args: A) => Promise<T> {
  return async (...args) => {
    const { principalId } = args[1];
    const previous = queues.get(principalId);
    const current = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => sync(...args));
    queues.set(principalId, current);
    try {
      return await current;
    } finally {
      if (queues.get(principalId) === current) {
        queues.delete(principalId);
      }
    }
  };
}

export const previewPush = oneAtATime(previewPushNow);
export const pushPending = oneAtATime(pushPendingNow);
export const pullOnly = oneAtATime(pullOnlyNow);
