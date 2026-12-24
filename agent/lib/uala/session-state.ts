import type { DatabaseSync } from "node:sqlite";
import {
  activeTurn,
  deliveries,
  emptySessionView,
  foldEvents,
  openInteractions,
  type SessionView,
  turn,
} from "eve/events";
import type { SessionStreamEvent } from "eve/client";
import { openNookDb } from "../db.ts";
import { recordFailedDeliveries } from "./movement-store.ts";

/**
 * What each user's Telegram session is doing, stored in nook.db by
 * hooks/session-state.ts. The cron writes as the user, so a message sent while
 * a turn runs or waits would steer it or withdraw its approval: it has to know.
 *
 * The stored state can outlive the truth. A hook does not run for a session
 * that expired or was wiped by a deploy, nor for events written right before a
 * crash. Neither age nor a process restart proves anything, because eve
 * resumes sessions, open approvals included. What does is the session's own
 * recorded stream, so `currentSession` checks against it:
 * - no stream, or one with `session.ended`: the session is gone;
 * - otherwise a stored "busy" stands only if the whole stream agrees.
 */
export type SessionActivity = "idle" | "active" | "paused";

export type SessionState = {
  /** Null when no session is known to be alive. */
  sessionId: string | null;
  activity: SessionActivity;
  /** Kind of the oldest open request: approval, question, sign-in, budget. */
  waitingOn: string | null;
};

/** Reads what a session has recorded so far, from a line (-1 is the last). */
export type ReadSession = (
  sessionId: string,
  startIndex: number,
  signal: AbortSignal,
) => AsyncIterable<SessionStreamEvent>;

const NO_SESSION: SessionState = {
  sessionId: null,
  activity: "idle",
  waitingOn: null,
};

let db: DatabaseSync | undefined;

function openDb(): DatabaseSync {
  if (!db) {
    const opened = openNookDb();
    opened.exec(`
      CREATE TABLE IF NOT EXISTS nook_sessions (
        principal_id TEXT PRIMARY KEY,
        session_id   TEXT,
        activity     TEXT NOT NULL,
        waiting_on   TEXT,
        pushed_at    TEXT,
        version      INTEGER NOT NULL DEFAULT 0
      )
    `);
    db = opened;
  }
  return db;
}

function describeView(view: SessionView): Omit<SessionState, "sessionId"> {
  const [request] = openInteractions(view);
  if (request) {
    return { activity: "paused", waitingOn: request.request.kind };
  }
  return { activity: activeTurn(view) ? "active" : "idle", waitingOn: null };
}

/** The user's session is now this one. Call when a session or turn starts. */
export function recordSession(
  principalId: string,
  sessionId: string,
  view: SessionView,
): void {
  const { activity, waitingOn } = describeView(view);
  openDb()
    .prepare(
      `INSERT INTO nook_sessions
         (principal_id, session_id, activity, waiting_on)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (principal_id) DO UPDATE SET
         session_id = excluded.session_id,
         activity = excluded.activity,
         waiting_on = excluded.waiting_on,
         version = version + 1`,
    )
    .run(principalId, sessionId, activity, waitingOn);
}

/**
 * The cron's message was accepted by this session. Normally its hook already
 * recorded it. If it did not, this keeps the session from passing for gone,
 * which would resend on every run; "active" makes the next run verify it.
 */
export function adoptSession(principalId: string, sessionId: string): void {
  openDb()
    .prepare(
      `INSERT INTO nook_sessions (principal_id, session_id, activity)
       VALUES (?, ?, 'active')
       ON CONFLICT (principal_id) DO UPDATE SET
         session_id = excluded.session_id,
         activity = excluded.activity,
         waiting_on = NULL,
         version = version + 1
       WHERE session_id IS NOT excluded.session_id`,
    )
    .run(principalId, sessionId);
}

function principalOf(sessionId: string): string | null {
  const row = openDb()
    .prepare("SELECT principal_id FROM nook_sessions WHERE session_id = ?")
    .get(sessionId);
  return row ? String(row.principal_id) : null;
}

/**
 * Follows a session already recorded. By session id, so a late event of an
 * older session never touches the current one.
 */
export function updateSession(sessionId: string, view: SessionView): void {
  const { activity, waitingOn } = describeView(view);
  openDb()
    .prepare(
      `UPDATE nook_sessions
       SET activity = ?, waiting_on = ?, version = version + 1
       WHERE session_id = ?`,
    )
    .run(activity, waitingOn, sessionId);
}

export function forgetSession(sessionId: string): void {
  openDb()
    .prepare(
      `UPDATE nook_sessions
       SET session_id = NULL, activity = 'idle', waiting_on = NULL,
           version = version + 1
       WHERE session_id = ?`,
    )
    .run(sessionId);
}

/** Notes which messages of the cron ended in a failed or cancelled turn. */
export function recordFailedTurns(sessionId: string, view: SessionView): void {
  const principalId = principalOf(sessionId);
  if (principalId === null) {
    return;
  }
  const failed = deliveries(view).filter((delivery) => {
    const { source, outcome, turnId } = delivery;
    if (!source || !("scheduleId" in source) || !source.scheduleId) {
      return false;
    }
    const ended = turnId === undefined ? undefined : turn(view, turnId);
    return (
      outcome === "failed" ||
      outcome === "refused" ||
      ended?.outcome === "failed" ||
      ended?.outcome === "cancelled"
    );
  });
  recordFailedDeliveries(
    principalId,
    failed.map((delivery) => delivery.deliveryId),
  );
}

/** The user pushed: movements may have reached the ledger remote. */
export function recordPush(sessionId: string): void {
  openDb()
    .prepare("UPDATE nook_sessions SET pushed_at = ? WHERE session_id = ?")
    .run(new Date().toISOString(), sessionId);
}

/** Time of a push whose movements were not settled yet. */
export function pendingPush(principalId: string): string | null {
  const row = openDb()
    .prepare("SELECT pushed_at FROM nook_sessions WHERE principal_id = ?")
    .get(principalId);
  return typeof row?.pushed_at === "string" ? row.pushed_at : null;
}

/** Keeps a push newer than `pushedAt`: the remote was read before it. */
export function clearPush(principalId: string, pushedAt: string): void {
  openDb()
    .prepare(
      `UPDATE nook_sessions SET pushed_at = NULL
       WHERE principal_id = ? AND pushed_at = ?`,
    )
    .run(principalId, pushedAt);
}

/** The stored state, unchecked. Cheap enough to read right before a send. */
export function storedSession(principalId: string): SessionState {
  const row = openDb()
    .prepare("SELECT * FROM nook_sessions WHERE principal_id = ?")
    .get(principalId);
  return typeof row?.session_id === "string"
    ? {
        sessionId: row.session_id,
        activity: row.activity as SessionActivity,
        waitingOn: typeof row.waiting_on === "string" ? row.waiting_on : null,
      }
    : NO_SESSION;
}

/** Changes with every write of the user's session state. */
function versionOf(principalId: string): number {
  const row = openDb()
    .prepare("SELECT version FROM nook_sessions WHERE principal_id = ?")
    .get(principalId);
  return Number(row?.version ?? -1);
}

/**
 * The stored state, corrected against the session's stream. Throws when the
 * stream cannot be read: not knowing is not the same as idle.
 */
export async function currentSession(
  principalId: string,
  readSession: ReadSession,
  signal: AbortSignal,
): Promise<SessionState> {
  const stored = storedSession(principalId);
  const { sessionId } = stored;
  const version = versionOf(principalId);
  if (sessionId === null) {
    return stored;
  }
  // The last line is enough to know that an idle session is still there.
  const events: SessionStreamEvent[] = [];
  const from = stored.activity === "idle" ? -1 : 0;
  for await (const event of readSession(sessionId, from, signal)) {
    events.push(event);
  }
  // An aborted read ends early without an error.
  signal.throwIfAborted();
  if (
    events.length === 0 ||
    events.some((event) => event.type === "session.ended")
  ) {
    forgetSession(sessionId);
  } else if (stored.activity !== "idle") {
    const view = foldEvents(emptySessionView(), events);
    recordFailedTurns(sessionId, view);
    // If a hook wrote meanwhile, it knows better than this snapshot.
    if (versionOf(principalId) === version) {
      updateSession(sessionId, view);
    }
  }
  return storedSession(principalId);
}
