import type { Database } from "~/server/db/database";
import {
  repositoryAfterCommit,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";

/**
 * Wake the background runner once a transaction that created or brought
 * forward runner-claimable work commits. Routes through HouseholdMachineryDO's
 * dirty signal so quiet-hours routine wakes arm the DO alarm only (zero queue send).
 */
export async function wakeAfterCommit(
  db: RepositoryQueryInput,
  { routine = false }: { routine?: boolean } = {},
): Promise<void> {
  await repositoryAfterCommit(
    db,
    async () => {
      const [
        { wakeKernel, withinDelivery },
        { getHouseholdMachineryStub, notifyHouseholdMachineryDirty },
        { afterResponse },
      ] = await Promise.all([
        import("~/server/workflows/background-tasks/publish"),
        import("~/server/machinery/client"),
        import("~/server/cf-env"),
      ]);
      if (withinDelivery()) return;
      if (getHouseholdMachineryStub()) {
        await afterResponse(async () => {
          const notified = await notifyHouseholdMachineryDirty({ routine });
          if (!notified) {
            await wakeKernel({
              source: routine ? "kernel.routine" : "kernel.dirty",
              routine,
            });
          }
        });
        return;
      }
      await wakeKernel({
        source: routine ? "kernel.routine" : "kernel.dirty",
        routine,
      });
    },
    routine ? "kernel.routine-wake" : "kernel.wake",
  );
}

/** Offer a future deadline this writer set, after its transaction commits. */
export async function wakeAtDeadline(
  db: Database,
  at: Date,
  source: string,
  { routine = false }: { routine?: boolean } = {},
): Promise<void> {
  const { wakeAt } =
    await import("~/server/workflows/background-tasks/publish");
  await wakeAt(at, { source, db, routine });
}

/**
 * A stale holder's recovery does not depend on its Worker reaching the end of
 * a page. Inside a delivery the unacknowledged permit is redelivered after a
 * crash, and the delivery's own offer includes every live claim deadline.
 */
export async function wakeClaimRecovery(
  deadline: Date,
  db?: Database,
  { routine = false }: { routine?: boolean } = {},
): Promise<void> {
  const { wakeAt, withinDelivery } =
    await import("~/server/workflows/background-tasks/publish");
  if (withinDelivery()) return;
  await wakeAt(deadline, {
    source: "kernel.claim-recovery",
    db,
    routine,
  });
}
