/**
 * Contracts shared by the Ualá modules: the MCP client (mcp.ts), the movement
 * outbox (movement-store.ts) and the schedule that joins them.
 */

/** Calls one Ualá tool inside an already initialized MCP session. */
export type UalaToolCaller = (
  toolName: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

/** Runs `fn` with one MCP session for every call it makes, then closes it. */
export type WithUalaSession = <T>(
  principalId: string,
  fn: (callTool: UalaToolCaller) => Promise<T>,
) => Promise<T>;

/**
 * Life of a movement. `sent` only means eve accepted the message; a movement
 * is settled once its uala-id is on the ledger remote (`recorded`) or the
 * user dismissed it (`discarded`).
 */
export type MovementStatus = "detected" | "sent" | "recorded" | "discarded";

export type UalaSource = "checking:ARS" | "checking:USD" | "credit_card";

export type UalaMovement = {
  source: UalaSource;
  /** Dedupe key, unique per principal and source. */
  key: string;
  /** Value of the journal's `uala-id` tag; unique per principal. */
  ualaId: string;
  date: string | null;
  /** Decimal string as sent by Ualá; never a rounded float. */
  amount: string;
  currency: string;
  direction: string | null;
  state: string | null;
  type: string | null;
  title: string | null;
  detail: string | null;
};

export type StoredMovement = UalaMovement & {
  status: MovementStatus;
  detectedAt: string;
  sentAt: string | null;
  /** eve session it was last sent to; null again when that turn failed. */
  sessionId: string | null;
  /** How many times it was sent. */
  attempts: number;
  /** How many of those ended in a turn that failed or was cancelled. */
  failures: number;
  /** After a failure, not to be sent again before this (ISO time). */
  retryAt: string | null;
};
