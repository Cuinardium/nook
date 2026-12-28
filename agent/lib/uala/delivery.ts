import { errorMessage, redactSecrets } from "../audit-fields.ts";
import { log } from "../log.ts";
import type { NookUser } from "../users.ts";
import {
  getConnectionInfo,
  hasActiveConnection,
  listReauthPending,
  markReauthNotified,
} from "./connection-store.ts";
import type { StoredMovement } from "./contracts.ts";
import { UalaNotConnectedError, UalaReauthRequiredError } from "./errors.ts";
import {
  applyFailedDeliveries,
  listDeliverable,
  listFailingSources,
  listGivenUp,
  listSyncStates,
  listUnsettled,
  markFailureNotified,
  markGiveUpNotified,
  markRecorded,
  markSent,
  pruneSettled,
  setSyncPolled,
} from "./movement-store.ts";
import {
  adoptSession,
  clearPush,
  currentSession,
  markStallNotified,
  pendingPush,
  type ReadSession,
  recordStall,
  type SessionState,
  type StallReason,
  storedSession,
  unnotifiedStall,
} from "./session-state.ts";
import {
  buildUalaCronPrompt,
  describeMovement,
  detectNewUalaTransactions,
  ualaBatchIdempotencyKey,
  ualaSourceLabel,
} from "./sync.ts";

const MAX_BATCH = 25;
const HOUR_MS = 60 * 60 * 1000;
const STALL_NOTICES: Record<StallReason, string> = {
  session:
    "Hace más de un día que tengo movimientos de Ualá esperando, porque en este chat quedó algo sin terminar o sin responder. Respondé lo que esté pendiente y los cargo.",
  remote:
    "Hace más de un día que no puedo leer el repo de tu ledger, así que no sé qué movimientos de Ualá ya están cargados y no los reenvío. Puede haber vencido el token del repo.",
  error:
    "Hace más de un día que no puedo procesar tus movimientos de Ualá. Sigo intentando.",
};
const FAILING_NOTICE_MS = 24 * HOUR_MS;
const RETENTION_MS = 90 * 24 * HOUR_MS;
/** Leaves room for several users between two runs of the cron. */
const USER_TIMEOUT_MS = 3 * 60 * 1000;

/** Everything the cron does outside nook.db. */
export type SyncDeps = {
  /** Resolves once eve accepted the message; must not steer a running turn. */
  send: (
    user: NookUser,
    prompt: string,
    idempotencyKey: string,
  ) => Promise<{ sessionId: string; deliveryId: string }>;
  /** Literal message outside the session. Resolves once accepted. */
  notify: (user: NookUser, text: string) => Promise<void>;
  readSession: ReadSession;
  /** Every uala-id on the user's ledger remote. */
  remoteUalaIds: (user: NookUser) => Promise<Set<string>>;
  poll?: typeof detectNewUalaTransactions;
  now?: () => Date;
  userTimeoutMs?: number;
};

type Run = { user: NookUser; deps: SyncDeps; now: Date; signal: AbortSignal };

/** Users whose work outlived its timeout and has not finished yet. */
const inFlight = new Set<string>();
let prunedOn: string | undefined;

/** One run of the cron. A user that fails or hangs does not affect the rest. */
export async function syncUsers(
  users: readonly NookUser[],
  deps: SyncDeps,
): Promise<void> {
  const now = deps.now?.() ?? new Date();
  for (const user of users) {
    const { principalId } = user;
    if (inFlight.has(principalId)) {
      log.warn({ event: "uala.sync.still_running", principalId });
      continue;
    }
    inFlight.add(principalId);
    const timeout = AbortSignal.timeout(deps.userTimeoutMs ?? USER_TIMEOUT_MS);
    const work = syncUser({ user, deps, now, signal: timeout }).finally(() =>
      inFlight.delete(principalId),
    );
    const expired = new Promise<"expired">((resolve) => {
      timeout.addEventListener("abort", () => resolve("expired"), {
        once: true,
      });
    });
    if ((await Promise.race([work, expired])) === "expired") {
      log.error({ event: "uala.sync.timeout", principalId });
    }
  }
  prune(now);
}

function prune(now: Date): void {
  const today = now.toISOString().slice(0, 10);
  if (prunedOn === today) {
    return;
  }
  try {
    pruneSettled(new Date(now.getTime() - RETENTION_MS).toISOString());
    prunedOn = today;
  } catch (err) {
    log.error({ event: "uala.sync.prune_failed", msg: errorMessage(err) });
  }
}

/** Never rejects. Each stage runs even if the previous one failed. */
async function syncUser(run: Run): Promise<void> {
  const stages = { poll, deliver, notices };
  for (const [stage, work] of Object.entries(stages)) {
    try {
      // Also what stops the work of a user that ran out of time.
      run.signal.throwIfAborted();
      if (getConnectionInfo(run.user.principalId)) {
        await work(run);
      }
    } catch (err) {
      log.error({
        event: "uala.sync.failed",
        stage,
        principalId: run.user.principalId,
        msg: redactSecrets(errorMessage(err)),
      });
    }
  }
}

async function poll({ user, deps, signal }: Run): Promise<void> {
  const { principalId } = user;
  if (!hasActiveConnection(principalId)) {
    return;
  }
  let result: Awaited<ReturnType<typeof detectNewUalaTransactions>>;
  try {
    result = await (deps.poll ?? detectNewUalaTransactions)(principalId);
  } catch (err) {
    const needsUser =
      err instanceof UalaReauthRequiredError ||
      err instanceof UalaNotConnectedError;
    if (!needsUser) {
      // Failed before reaching any source, so it counts against all of them.
      for (const { source } of listSyncStates(principalId)) {
        setSyncPolled(principalId, source, errorMessage(err));
      }
    }
    throw err;
  }
  log.info({
    event: "uala.sync.polled",
    principalId,
    newMovements: result.newTransactions.length,
    failedSources: result.sources.filter(({ error }) => error).length,
  });
  for (const { source, error, issues, possibleGap } of result.sources) {
    if (error) {
      log.warn({
        event: "uala.sync.source_error",
        principalId,
        source,
        msg: error.slice(0, 300),
      });
    }
    if (issues.length > 0 || possibleGap) {
      log.warn({
        event: "uala.sync.source_issues",
        principalId,
        source,
        possibleGap: possibleGap ?? false,
        msg: issues.join("; ").slice(0, 300),
      });
    }
    if (possibleGap) {
      // Said once by itself: the next poll meets what this one stored.
      signal.throwIfAborted();
      await deps.notify(
        user,
        `Hubo más movimientos de ${ualaSourceLabel(source)} de los que Ualá me deja leer de una vez, y puede faltar alguno de los más viejos. Compará con la app.`,
      );
    }
  }
}

/** Marks as recorded what is already on the ledger remote. */
async function settle({ user, deps }: Run): Promise<void> {
  const { principalId } = user;
  const pushedAt = pendingPush(principalId);
  const remote = await deps.remoteUalaIds(user);
  const recorded = markRecorded(
    principalId,
    listUnsettled(principalId)
      .map(({ ualaId }) => ualaId)
      .filter((ualaId) => remote.has(ualaId)),
  );
  if (pushedAt !== null) {
    clearPush(principalId, pushedAt);
  }
  if (recorded.length > 0) {
    log.info({
      event: "uala.sync.recorded",
      principalId,
      count: recorded.length,
    });
  }
}

/** Reading the remote is a git fetch: false when it could not be done. */
async function trySettle(run: Run): Promise<boolean> {
  try {
    await settle(run);
    return true;
  } catch (err) {
    log.warn({
      event: "uala.sync.settle_failed",
      principalId: run.user.principalId,
      msg: redactSecrets(errorMessage(err)),
    });
    return false;
  }
}

function logDeferred(
  { user, now }: Run,
  batch: readonly StoredMovement[],
  { activity, waitingOn }: SessionState,
): void {
  const oldest = Math.min(...batch.map((m) => Date.parse(m.detectedAt)));
  log.info({
    event: "uala.sync.deferred",
    principalId: user.principalId,
    count: batch.length,
    activity,
    waitingOn,
    waitingMinutes: Math.round((now.getTime() - oldest) / 60_000),
  });
}

/** Sends what is ready. Returns what holds movements back, if anything. */
async function deliverBatch(run: Run): Promise<StallReason | null> {
  const { user, deps, now, signal } = run;
  const { principalId } = user;
  const unsettled = listUnsettled(principalId);
  if (unsettled.length === 0) {
    return null;
  }
  // undefined: the remote was not read in this run.
  let settled: boolean | undefined;
  if (
    pendingPush(principalId) !== null &&
    unsettled.some(({ status }) => status === "sent")
  ) {
    settled = await trySettle(run);
  }

  const session = await currentSession(principalId, deps.readSession, signal);
  // After currentSession, which can find out about a failed turn.
  applyFailedDeliveries(principalId, now);
  const pending = (resend: boolean) =>
    listDeliverable(principalId, {
      limit: MAX_BATCH,
      now,
      ...(resend ? { currentSessionId: session.sessionId } : {}),
    });

  let batch = pending(true);
  if (batch.length === 0) {
    return null;
  }
  if (session.activity !== "idle") {
    logDeferred(run, batch, session);
    return "session";
  }
  if (batch.some(({ status }) => status === "sent")) {
    // Never resend what a push already settled, nor without knowing.
    settled ??= await trySettle(run);
    batch = pending(settled);
    if (batch.length === 0) {
      return settled ? null : "remote";
    }
  }

  const prompt = buildUalaCronPrompt(batch);
  const key = ualaBatchIdempotencyKey(principalId, batch);
  signal.throwIfAborted();
  // Last thing before the send: the user may have written meanwhile.
  const latest = storedSession(principalId);
  if (
    latest.activity !== "idle" ||
    latest.sessionId !== session.sessionId
  ) {
    logDeferred(run, batch, latest);
    return "session";
  }
  const delivery = await deps.send(user, prompt, key);
  markSent(principalId, batch, delivery.sessionId, delivery.deliveryId);
  adoptSession(principalId, delivery.sessionId);
  log.info({
    event: "uala.sync.notified",
    principalId,
    count: batch.length,
    resent: batch.filter(({ status }) => status === "sent").length,
  });
  return settled === false ? "remote" : null;
}

async function deliver(run: Run): Promise<void> {
  const { principalId } = run.user;
  try {
    recordStall(principalId, await deliverBatch(run), run.now);
  } catch (err) {
    recordStall(principalId, "error", run.now);
    throw err;
  }
}

/** Tells the user, once each, about what needs their attention. */
async function notices({ user, deps, now, signal }: Run): Promise<void> {
  const { principalId } = user;
  const notify = async (reason: string, text: string): Promise<void> => {
    signal.throwIfAborted();
    await deps.notify(user, text);
    log.info({ event: "uala.sync.notice", principalId, reason });
  };

  const givenUp = listGivenUp(principalId).slice(0, MAX_BATCH);
  if (givenUp.length > 0) {
    await notify(
      "gave_up",
      [
        "No pude procesar estos movimientos de Ualá después de varios intentos y no los voy a reintentar. Fijate si ya están en tu ledger y, si no, pasámelos para cargarlos:",
        ...givenUp.map((movement) => `- ${describeMovement(movement)}`),
      ].join("\n"),
    );
    markGiveUpNotified(principalId, givenUp);
  }

  if (listReauthPending().includes(principalId)) {
    await notify(
      "reauth",
      "Se venció la conexión con Ualá y dejé de recibir tus movimientos. Hay que reconectarla con el alta manual.",
    );
    markReauthNotified(principalId);
  }

  const dayAgo = new Date(now.getTime() - FAILING_NOTICE_MS).toISOString();
  const stall = unnotifiedStall(principalId, dayAgo);
  if (stall) {
    await notify(`stalled_${stall}`, STALL_NOTICES[stall]);
    markStallNotified(principalId);
  }

  const failing = hasActiveConnection(principalId)
    ? listFailingSources(principalId, dayAgo)
    : [];
  if (failing.length > 0) {
    await notify(
      "source_failing",
      `Hace más de un día que no puedo leer de Ualá: ${failing.map(ualaSourceLabel).join(", ")}. Sigo intentando; mientras tanto puede haber movimientos sin avisar.`,
    );
    markFailureNotified(principalId, failing);
  }
}
