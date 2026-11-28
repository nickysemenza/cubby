import type { WorkClass } from "@cubby/schemas/kernel/work-windows";

import type { Database } from "~/server/db/database";
import {
  repositoryAfterCommit,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";

/**
 * Wake the background runner once a transaction that created or brought
 * forward runner-claimable work commits. Writers call it only then: a commit
 * that made nothing claimable sends no permit (ADR 0029 section 7).
 */
export async function wakeAfterCommit(
  db: RepositoryQueryInput,
  /** `routine: true` (as `markDirty`'s result carries) means the same as `workClass: "routine"`. */
  options: { workClass?: WorkClass; routine?: boolean } = {},
): Promise<void> {
  const routine = options.workClass === "routine" || options.routine === true;
  await repositoryAfterCommit(
    db,
    async () => {
      const { wakeKernel } =
        await import("~/server/workflows/background-tasks/publish");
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
  options: { workClass?: WorkClass } = {},
): Promise<void> {
  const { wakeAt } =
    await import("~/server/workflows/background-tasks/publish");
  await wakeAt(at, { source, db, routine: options.workClass === "routine" });
}

/**
 * A stale holder's recovery does not depend on its Worker reaching the end of
 * a page. Inside a delivery the unacknowledged permit is redelivered after a
 * crash, and the delivery's own offer includes every live claim deadline.
 */
export async function wakeClaimRecovery(
  deadline: Date,
  db?: Database,
  options: { workClass?: WorkClass } = {},
): Promise<void> {
  const { wakeAt, withinDelivery } =
    await import("~/server/workflows/background-tasks/publish");
  if (withinDelivery()) return;
  await wakeAt(deadline, {
    source: "kernel.claim-recovery",
    db,
    routine: options.workClass === "routine",
  });
}
