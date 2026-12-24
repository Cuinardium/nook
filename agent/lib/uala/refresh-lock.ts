import crypto from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { HTTP_TIMEOUT_MS } from "./config.ts";
import {
  releaseRefreshLease,
  tryAcquireRefreshLease,
} from "./connection-store.ts";
import { UalaError } from "./errors.ts";

/**
 * Longer than the slowest refresh (two discovery requests plus the token
 * request, each with its own timeout), so only a dead holder's lease expires.
 */
const LEASE_TTL_MS = 4 * HTTP_TIMEOUT_MS;
const LEASE_POLL_MS = 100;

const locks = new Map<string, Promise<unknown>>();

/**
 * Serializes work on one user's grant. Refresh tokens rotate, so two
 * refreshes with the same one can kill the grant. The map covers this process
 * and the SQLite lease covers the admin CLI, which is a separate one. The
 * lease is a row, not a transaction: nothing is held open across an await.
 */
export async function withRefreshLock<T>(
  principalId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(principalId) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => withLease(principalId, fn));
  locks.set(principalId, run);
  try {
    return await run;
  } finally {
    if (locks.get(principalId) === run) {
      locks.delete(principalId);
    }
  }
}

async function withLease<T>(
  principalId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const owner = crypto.randomUUID();
  const deadline = Date.now() + LEASE_TTL_MS + HTTP_TIMEOUT_MS;
  while (!tryAcquireRefreshLease(principalId, owner, LEASE_TTL_MS)) {
    if (Date.now() > deadline) {
      throw new UalaError(
        "Otro proceso está renovando el acceso a Ualá. Probá de nuevo en un rato.",
      );
    }
    await sleep(LEASE_POLL_MS);
  }
  try {
    return await fn();
  } finally {
    releaseRefreshLease(principalId, owner);
  }
}
