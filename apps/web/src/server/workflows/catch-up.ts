import { parseEntityId } from "@cubby/schemas/identifiers";
import type { KernelJson } from "@cubby/schemas/kernel/machinery";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import {
  getPurchaseImportRunAgentNamespace,
  isCloudflareRuntime,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  PassPageBudgetError,
  type Claim,
  type PassResult,
} from "~/server/kernel/api";
import { admittingWorkWindow } from "~/server/kernel/work-window";

const log = createLogger("catch-up");

/** Bring stopped-execution reconciliation forward; Pass admission owns its wake. */
export async function recoverMissedWork(db: Database) {
  const { scheduleRunsReconcile } = await import("./runs/reconcile-pass");
  await scheduleRunsReconcile(db);
}

/** Expires stale import Runs and projects terminal Pass outcomes; every Run is kept. */
export async function maintainRunHistory(db: Database) {
  const [
    { expireStaleRuns },
    { reconcileRunPasses },
    { activeCoordinatorRuns },
  ] = await Promise.all([
    import("~/server/domains/purchase-import/operations/run-review"),
    import("~/server/workflows/runs/reconcile-pass"),
    import("~/server/domains/run/repo/coordinator-dispatch"),
  ]);
  const stale = await expireStaleRuns(db, new Date(), {
    exempt: await activeCoordinatorRuns(db),
  });
  const reconciled = await reconcileRunPasses(db);
  return { ...stale, reconciled };
}

/**
 * A settled agent Run's transcript (including Email text it read) is
 * destroyed once it settled before `before`.
 */
export async function retireCoordinators(db: Database, before: Date) {
  const coordinators = getPurchaseImportRunAgentNamespace();
  if (!coordinators) {
    if (isCloudflareRuntime())
      throw new Error("PURCHASE_IMPORT_RUN binding is unavailable");
    return null;
  }
  const { retireSettledCoordinators } =
    await import("~/server/domains/purchase-import/repo/run-retirement");
  return retireSettledCoordinators(
    db,
    (agentId) => coordinators.getByName(agentId),
    before,
  );
}

/** Advance over Shipment and Email UUIDs even when a page is ineligible. */
export async function discoverPurchases(
  db: Database,
  raw: KernelJson | null,
  claim: Claim,
): Promise<PassResult> {
  const { gmailOAuthConfigured } =
    await import("~/server/domains/purchase-import/repo/gmail/provider");
  if (!gmailOAuthConfigured()) {
    log.info("Gmail discovery skipped: Google OAuth is not configured");
    return { cursor: raw, done: true };
  }
  const {
    importPendingEmails,
    recheckSatisfiedWaits,
    retainedAdmissionCursor,
    WAIT_RECHECKS_PER_WINDOW,
    waitRecheckCursor,
  } = await import("~/server/domains/purchase-import/repo/mail-import-run");
  const cursor = z
    .object({
      emailAfter: z.uuid().nullable().default(null),
      shipmentAfter: z.uuid().nullable().default(null),
      retained: retainedAdmissionCursor.nullable().default(null),
      // Kept across cycles and windows: the waits' position and this
      // window's admissions. `waitsChecked` marks this cycle's recheck done.
      waits: waitRecheckCursor.nullable().default(null),
      waitsChecked: z.boolean().default(false),
    })
    .parse(raw ?? {});
  const window =
    (await admittingWorkWindow())?.occurrence ??
    `day:${householdLocalDate(new Date())}`;
  const waits =
    cursor.waits?.window === window
      ? cursor.waits
      : { window, admitted: 0, after: cursor.waits?.after ?? null };
  try {
    if (
      !cursor.waitsChecked &&
      !cursor.emailAfter &&
      !cursor.retained &&
      !cursor.shipmentAfter
    ) {
      const page = await recheckSatisfiedWaits(db, {
        after: waits.after,
        budget: WAIT_RECHECKS_PER_WINDOW - waits.admitted,
        claim,
      });
      const next = {
        window,
        admitted: waits.admitted + page.admitted,
        after: page.after,
      };
      return {
        cursor: {
          ...cursor,
          waits: next,
          waitsChecked:
            page.after === null || next.admitted >= WAIT_RECHECKS_PER_WINDOW,
        },
        done: false,
        ...(page.errors.length
          ? {
              itemError: new AggregateError(
                page.errors,
                "Evidence wait recheck failed.",
              ),
            }
          : {}),
      };
    }
    const carried = { waits, waitsChecked: true };
    if (!cursor.emailAfter && !cursor.retained) {
      const { linkShipmentsByOrderIdPage } =
        await import("~/server/domains/shipment/repo/evidence");
      const shipmentAfter = await linkShipmentsByOrderIdPage(
        db,
        cursor.shipmentAfter
          ? parseEntityId("shipment", cursor.shipmentAfter)
          : null,
        claim,
      );
      if (shipmentAfter)
        return {
          cursor: { emailAfter: null, shipmentAfter, ...carried },
          done: false,
        };
    }
    const pending = await importPendingEmails(db, {
      after: cursor.emailAfter,
      learnSenders: true,
      resume: cursor.retained,
      claim,
    });
    const done = !pending.after && !pending.resume;
    return {
      cursor: {
        emailAfter: pending.after,
        shipmentAfter: null,
        ...(pending.resume ? { retained: pending.resume } : {}),
        // The next cycle rechecks waits again, under this window's budget.
        waits,
        waitsChecked: !done,
      },
      done,
      ...(pending.errors.length
        ? {
            itemError: new AggregateError(
              pending.errors,
              "Retained Email admission failed.",
            ),
          }
        : {}),
    };
  } catch (error) {
    if (!(error instanceof PassPageBudgetError)) throw error;
    return { cursor, done: false };
  }
}
