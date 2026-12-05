import { parseEntityId } from "@cubby/schemas/identifiers";
import type { KernelJson } from "@cubby/schemas/kernel/machinery";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  getPurchaseImportRunAgentNamespace,
  isCloudflareRuntime,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  PassPageBudgetError,
  type Claim,
  type PassResult,
} from "~/server/kernel/api";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";

const log = createLogger("catch-up");

/** Bring stopped-execution reconciliation forward; Pass admission owns its wake. */
export async function recoverMissedWork(db: Database) {
  const { scheduleRunsReconcile } = await import("./runs/reconcile-pass");
  await scheduleRunsReconcile(db);
}

/**
 * Load coordinator dispatch and host environment functions through the sanctioned
 * `workflows/` entry point so `machinery/run/coordinator-runner.ts` respects
 * `cubby/domain-layers`.
 */
export async function loadCoordinatorRuntime() {
  const [{ deliverPurchaseDispatch }, { coordinatorEnvironment }] =
    await Promise.all([
      import("~/server/domains/purchase-agent/service/dispatch"),
      import("~/server/domains/purchase-import/operations/agent-services"),
    ]);
  return { deliverPurchaseDispatch, coordinatorEnvironment };
}

async function liveHostedCoordinatorRunIds(db: Database): Promise<string[]> {
  const machinery = getHouseholdMachineryStub();
  if (machinery) {
    try {
      const active: ActiveRunSummary[] = await retryDoCall(
        async (): Promise<ActiveRunSummary[]> =>
          machinery.listRuns({ includeFinished: false, limit: 200 }),
        { maxAttempts: 2 },
      );
      return active
        .filter(
          (entry) =>
            (entry.purpose === "mail_import" ||
              entry.purpose === "photo_inventory") &&
            entry.status !== "completed" &&
            entry.status !== "failed" &&
            entry.status !== "cancelled",
        )
        .map((entry) => entry.runId);
    } catch {
      // SILENT: Fall back to Neon check if HouseholdMachineryDO is temporarily unreachable.
    }
  }
  const { rows } = await repositoryQueries(db).execute<{ id: string }>(sql`
    SELECT r.id::text AS id FROM "Run" r
    WHERE r."commitSeq" IS NOT NULL
      AND r.purpose IN (${runPurpose.enum.mail_import}, ${runPurpose.enum.photo_inventory})
      AND r.status = ${runStatus.enum.running}
      AND ${notDeleted("r")}
      AND r."retiredAt" IS NULL`);
  return rows.map((row) => row.id);
}

/** Expires stale import Runs and projects terminal Pass outcomes; every Run is kept. */
export async function maintainRunHistory(db: Database) {
  const [{ expireStaleRuns }, { reconcileRunPasses }, { liveCoordinatorRuns }] =
    await Promise.all([
      import("~/server/domains/purchase-import/operations/run-review"),
      import("~/server/workflows/runs/reconcile-pass"),
      import("~/server/workflows/runs/run-pass"),
    ]);
  const [passLive, hostedLive] = await Promise.all([
    liveCoordinatorRuns(db),
    liveHostedCoordinatorRunIds(db),
  ]);
  const stale = await expireStaleRuns(db, new Date(), {
    exempt: [...new Set([...passLive, ...hostedLive])],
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
  const { importPendingEmails, retainedAdmissionCursor } =
    await import("~/server/domains/purchase-import/repo/mail-import-run");
  const cursor = z
    .object({
      emailAfter: z.uuid().nullable().default(null),
      shipmentAfter: z.uuid().nullable().default(null),
      retained: retainedAdmissionCursor.nullable().default(null),
    })
    .parse(raw ?? {});
  try {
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
        return { cursor: { emailAfter: null, shipmentAfter }, done: false };
    }
    const pending = await importPendingEmails(db, {
      after: cursor.emailAfter,
      learnSenders: true,
      resume: cursor.retained,
      claim,
    });
    return {
      cursor: {
        emailAfter: pending.after,
        shipmentAfter: null,
        ...(pending.resume ? { retained: pending.resume } : {}),
      },
      done: !pending.after && !pending.resume,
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
