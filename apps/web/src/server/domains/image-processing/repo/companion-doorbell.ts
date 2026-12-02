import { createLogger } from "@cubby/worker-tracing";

import { getImageProcessingNamespace } from "~/server/cf-env";
import type { Database, DrizzleTransaction } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";

import type {
  CompanionWorkKind,
  ImageProcessingCompanionRpc,
} from "../operations/rpc";

// A leaf on purpose: Device writes and request context import it, and neither
// may load the image-processing repositories or the queue publisher.

const log = createLogger("image-processing");

/** The household's companion doorbell; null without the binding (Node tests, scripts). */
export function companionDoorbell(): ImageProcessingCompanionRpc | null {
  const namespace = getImageProcessingNamespace();
  // SAFETY: this binding names ImageProcessingDurableObject, whose public RPC
  // surface implements ImageProcessingCompanionRpc.
  return namespace
    ? (namespace.getByName("household") as ImageProcessingCompanionRpc)
    : null;
}

/**
 * Null without the binding or when the call fails. Callers fall back to
 * PostgreSQL or to the drained-kind expiry, so a failure costs a database
 * read or ring latency, never work.
 */
export async function callCompanionDoorbell<T>(
  name: string,
  call: (doorbell: ImageProcessingCompanionRpc) => Promise<T>,
): Promise<T | null> {
  const doorbell = companionDoorbell();
  if (!doorbell) return null;
  try {
    return await call(doorbell);
  } catch (error) {
    log.warn("companion doorbell call failed", { call: name, error });
    return null;
  }
}

/** A Device edit changes what a synced companion's idle pull may answer. */
export const invalidateCompanionDevicesAfterCommit = (
  db: Database | DrizzleTransaction,
) =>
  runAfterCommit(db, async () => {
    await callCompanionDoorbell("invalidateDevices", (doorbell) =>
      doorbell.invalidateDevices(),
    );
  });

/** Work a pull can claim appeared without a ring; the next pull reads PostgreSQL. */
export const markCompanionWorkAvailableAfterCommit = (
  db: Database | DrizzleTransaction,
  kind: CompanionWorkKind,
) =>
  runAfterCommit(db, async () => {
    await callCompanionDoorbell("markWorkAvailable", (doorbell) =>
      doorbell.markWorkAvailable(kind),
    );
  });
