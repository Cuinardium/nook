import { deleteConnection } from "./connection-store.ts";
import { deleteMovementData } from "./movement-store.ts";

/** Removes everything nook stores locally about a user's Ualá account. */
export function purgeUalaData(principalId: string): void {
  deleteConnection(principalId);
  deleteMovementData(principalId);
}
