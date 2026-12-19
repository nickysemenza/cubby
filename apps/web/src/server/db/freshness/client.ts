import { mergeDatabaseChanges, type DatabaseChanges } from "~/lib/doorbell";
import { afterResponse, getDatabaseFreshnessNamespace } from "~/server/cf-env";
import { createLogger } from "~/server/observability/log";

import { requestMutationOrigin } from "./member-marker";

export { recordDatabaseWrite } from "./member-marker";

const log = createLogger("database-freshness");

// The first RPC after a deploy cold-starts the Durable Object, measured at up
// to ~2.5s; a tighter bound drops write notifications and leaves cached reads stale.
const DATABASE_FRESHNESS_RPC_TIMEOUT_MS = 5000;
export const getDatabaseFreshnessPort = () =>
  getDatabaseFreshnessNamespace()?.getByName("household", {
    locationHint: "wnam",
  });

// Separate object per authenticated user. Never broadcast command activity
// to household subscribers. The socket carries no command or grant data.
export const getCaptureCommandPort = (userId: string) =>
  getDatabaseFreshnessNamespace()?.getByName("capture:" + userId, {
    locationHint: "wnam",
  });

// Overlap cold object startup with inference. Only the post-commit
// notification may advance the revision or cause a browser claim.
export async function warmCaptureCommands(userId: string) {
  const start = Date.now();
  try {
    const port = getCaptureCommandPort(userId);
    if (!port) return;
    await boundedRpc(() => port.warmCaptureCommands());
    log.info("Capture notification service ready", {
      warmupMs: Date.now() - start,
    });
  } catch (error) {
    log.warn("Capture notification warmup failed", {
      warmupMs: Date.now() - start,
      error,
    });
  }
}

export async function notifyCaptureCommands(
  userId: string,
  commandId: string,
  queuedAt: number,
) {
  try {
    const port = getCaptureCommandPort(userId);
    if (!port) return;
    await afterResponse(async () => {
      const start = Date.now();
      const fields = { commandId, dispatchMs: start - queuedAt };
      try {
        const socketsSent = await boundedRpc(() =>
          port.notifyCaptureCommands(),
        );
        log.info("Capture notification sent", {
          ...fields,
          notificationMs: Date.now() - start,
          socketsSent,
        });
      } catch (error) {
        log.warn("Capture notification failed", {
          ...fields,
          notificationMs: Date.now() - start,
          error,
        });
      }
    });
  } catch (error) {
    log.warn("Capture notification unavailable", { commandId, error });
  }
}

export async function invalidateQualityOverview(): Promise<void> {
  try {
    const target = getDatabaseFreshnessPort();
    if (target)
      await boundedRpc(() =>
        target.markObservabilitySnapshotDirty(["quality"]),
      );
  } catch (error) {
    log.warn("quality snapshot invalidation failed", { error });
  }
}

/** Failure cannot turn an already committed write into a failed save. */
export async function notifyDatabaseChanges(
  changes: DatabaseChanges,
): Promise<void> {
  try {
    const target = getDatabaseFreshnessPort();
    if (!target) return;
    const origin = requestMutationOrigin();
    await afterResponse(() =>
      boundedRpc(async () => {
        const bounded: DatabaseChanges = {};
        mergeDatabaseChanges(bounded, changes);
        await target.publishChanges(bounded, origin);
      }).catch((error: unknown) => {
        log.warn("change notification failed", { error });
      }),
    );
  } catch (error) {
    log.warn("change notification unavailable", { error });
  }
}

async function boundedRpc<T>(run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Database freshness RPC timed out")),
          DATABASE_FRESHNESS_RPC_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
