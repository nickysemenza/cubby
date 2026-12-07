import { parseEntityId } from "@cubby/schemas/identifiers";
import type { KernelJson } from "@cubby/schemas/kernel/machinery";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { purchaseAgentEvent } from "@cubby/schemas/purchase-import";
import { runStatus, runWorkClass } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { and, asc, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { z } from "zod";

import {
  getPurchaseImportRunAgentNamespace,
  isCloudflareRuntime,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";
import { convergePhotoPurchaseDuplicatesPage } from "~/server/domains/product/operations/converge-duplicates";
import { expireStaleRunsPage } from "~/server/domains/purchase-import/operations/run-review";
import { retainedMailDiscoveryScope } from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import { gmailOAuthConfigured } from "~/server/domains/purchase-import/repo/gmail/provider";
import {
  importPendingEmails,
  retainedAdmissionCursor,
} from "~/server/domains/purchase-import/repo/mail-import-run";
import { retireSettledCoordinators } from "~/server/domains/purchase-import/repo/run-retirement";
import { dirtyUnsettledEmailsForLinkedShipmentsPage } from "~/server/domains/purchase-money/repo/fulfillment-graph";
import { linkShipmentsByOrderIdPage } from "~/server/domains/shipment/repo/evidence";
import { relinkUnlinkedShopOrdersPage } from "~/server/domains/shop/operations/order-intake";
import { PassPageBudgetError } from "~/server/kernel/api";
import type { Claim, PassResult } from "~/server/kernel/declare";
import { PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import { retryDoCall } from "~/server/lib/do-retry";
import {
  getHouseholdMachineryStub,
  getRunStub,
  hasRunActorBinding,
  isRunActorHostedPurpose,
} from "~/server/machinery/client";
import type { RunActorState } from "~/server/machinery/run/rpc";
import {
  buildRunActorInput,
  startOrResumeRunActor,
  toRunActorTrigger,
} from "~/server/workflows/runs/lifecycle";

const log = createLogger("catch-up");
const LIVE_HOSTED_COORDINATOR_WINDOW_MS = 10 * 60_000;
const ORPHAN_HOSTED_RUN_AGE_MS = 2 * 60_000;
const ORPHAN_HOSTED_RUN_LIMIT = 50;

const progressAttemptSchema = z.object({
  attempt: z.number().int().nonnegative(),
});

function hasMemberRequestProgress(progress: unknown): boolean {
  return (
    typeof progress === "object" &&
    progress !== null &&
    PASS_MEMBER_KEY in progress &&
    progress[PASS_MEMBER_KEY] !== null &&
    progress[PASS_MEMBER_KEY] !== undefined
  );
}

async function liveHostedCoordinatorRunIds(now: Date): Promise<string[]> {
  const machinery = getHouseholdMachineryStub();
  if (!machinery) return [];
  try {
    const active: ActiveRunSummary[] = await retryDoCall(
      async (): Promise<ActiveRunSummary[]> =>
        machinery.listRuns({ includeFinished: false, limit: 200 }),
      { maxAttempts: 2 },
    );
    const cutoffMs = now.getTime() - LIVE_HOSTED_COORDINATOR_WINDOW_MS;
    return active
      .filter((entry) => {
        if (
          entry.purpose !== "mail_import" &&
          entry.purpose !== "photo_inventory"
        ) {
          return false;
        }
        if (entry.status !== "running") return false;
        const updatedAtMs = Date.parse(entry.updatedAt);
        return Number.isFinite(updatedAtMs) && updatedAtMs >= cutoffMs;
      })
      .map((entry) => entry.runId);
  } catch {
    // SILENT: Do not blanket-exempt Neon running coordinators if HouseholdMachineryDO is unavailable.
    return [];
  }
}

/**
 * Revive hosted `running` Runs whose post-commit RunDO start RPC was lost
 * (leaving the DO empty while Neon shows `running`). Bounded and best-effort.
 */
export async function reconcileOrphanedHostedRuns(
  db: Database,
  now = new Date(),
): Promise<number> {
  if (!hasRunActorBinding()) return 0;
  const cutoff = new Date(now.getTime() - ORPHAN_HOSTED_RUN_AGE_MS);
  const candidates = await repositoryQueries(db)
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      status: runTable.status,
      failureCode: runTable.failureCode,
      trigger: runTable.trigger,
      cause: runTable.cause,
      actorUserId: runTable.actorUserId,
      ledgerPartyId: runTable.ledgerPartyId,
      input: runTable.input,
      progress: runTable.progress,
      attempt: runTable.attempt,
      commitSeq: runTable.commitSeq,
      agentSessionId: runTable.agentSessionId,
      dispatchEventId: runTable.dispatchEventId,
      coordinatorStartedAt: runTable.coordinatorStartedAt,
    })
    .from(runTable)
    .where(
      and(
        isNotNull(runTable.commitSeq),
        or(
          and(
            eq(runTable.status, runStatus.enum.running),
            lt(runTable.updatedAt, cutoff),
          ),
          and(
            eq(runTable.commitSeq, 0),
            or(
              inArray(runTable.status, [
                runStatus.enum.running,
                runStatus.enum.paused,
              ]),
              and(
                eq(runTable.status, runStatus.enum.paused_auth),
                eq(runTable.failureCode, "execution_limit"),
              ),
            ),
          ),
        ),
        notDeleted(runTable),
        isNull(runTable.retiredAt),
      ),
    )
    .orderBy(asc(runTable.updatedAt))
    .limit(ORPHAN_HOSTED_RUN_LIMIT);

  if (candidates.length === 0) return 0;

  let revived = 0;
  for (const row of candidates) {
    if (!isRunActorHostedPurpose(row.purpose)) continue;
    const stub = getRunStub(row.id);
    if (!stub) continue;
    try {
      const state: RunActorState = await retryDoCall(
        async (): Promise<RunActorState> => stub.state(),
        { maxAttempts: 2 },
      );
      if (state.status !== "empty") continue;

      const generation = Math.max(
        1,
        progressAttemptSchema.safeParse(row.progress).data?.attempt ??
          row.attempt ??
          1,
      );
      const memberRequested =
        runWorkClass(row) === "immediate" ||
        hasMemberRequestProgress(row.progress);
      const scope =
        row.purpose === "mail_discovery"
          ? retainedMailDiscoveryScope(row)
          : undefined;
      const initialEvent =
        (row.purpose === "mail_import" || row.purpose === "photo_inventory") &&
        row.coordinatorStartedAt === null &&
        row.dispatchEventId !== null
          ? purchaseAgentEvent.parse({
              version: 1,
              runId: row.id,
              purpose: row.purpose,
              eventId: row.dispatchEventId,
              generation: row.dispatchEventId,
              type: "start_or_resume",
            })
          : undefined;

      await startOrResumeRunActor({
        runId: row.id,
        purpose: row.purpose,
        generation,
        trigger: toRunActorTrigger(row.trigger),
        memberRequested,
        actorInput: buildRunActorInput(row, scope),
        commitSeqBase: row.commitSeq ?? 0,
        ...(initialEvent ? { event: initialEvent } : {}),
        preferStart: true,
        reason: "orphan_reconcile",
      });
      revived += 1;
    } catch (error) {
      log.warn("orphan_hosted_run_reconcile_failed", {
        runId: row.id,
        purpose: row.purpose,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return revived;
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
  if (!gmailOAuthConfigured()) {
    log.info("Gmail discovery skipped: Google OAuth is not configured");
    return { cursor: raw, done: true };
  }
  const cursor = z
    .object({
      emailAfter: z.uuid().nullable().default(null),
      shipmentAfter: z.uuid().nullable().default(null),
      shopOrderAfter: z.uuid().nullable().default(null),
      shipmentEmailAfter: z.uuid().nullable().default(null),
      productsConverged: z.boolean().default(false),
      retained: retainedAdmissionCursor.nullable().default(null),
    })
    .parse(raw ?? {});
  try {
    if (
      !cursor.emailAfter &&
      !cursor.retained &&
      !cursor.shopOrderAfter &&
      !cursor.shipmentEmailAfter &&
      !cursor.productsConverged
    ) {
      const shipmentAfter = await linkShipmentsByOrderIdPage(
        db,
        cursor.shipmentAfter
          ? parseEntityId("shipment", cursor.shipmentAfter)
          : null,
        claim,
      );
      if (shipmentAfter)
        return {
          cursor: {
            emailAfter: null,
            shipmentAfter,
            shopOrderAfter: null,
            shipmentEmailAfter: null,
            productsConverged: false,
          },
          done: false,
        };
    }
    if (
      !cursor.emailAfter &&
      !cursor.retained &&
      !cursor.shipmentEmailAfter &&
      !cursor.productsConverged
    ) {
      const shopOrderAfter = await relinkUnlinkedShopOrdersPage(
        db,
        cursor.shopOrderAfter
          ? parseEntityId("shopOrder", cursor.shopOrderAfter)
          : null,
        claim,
      );
      if (shopOrderAfter)
        return {
          cursor: {
            emailAfter: null,
            shipmentAfter: null,
            shopOrderAfter,
            shipmentEmailAfter: null,
            productsConverged: false,
          },
          done: false,
        };
    }
    if (!cursor.emailAfter && !cursor.retained && !cursor.productsConverged) {
      const shipmentEmailAfter =
        await dirtyUnsettledEmailsForLinkedShipmentsPage(
          db,
          cursor.shipmentEmailAfter
            ? parseEntityId("email", cursor.shipmentEmailAfter)
            : null,
        );
      if (shipmentEmailAfter)
        return {
          cursor: {
            emailAfter: null,
            shipmentAfter: null,
            shopOrderAfter: null,
            shipmentEmailAfter,
            productsConverged: false,
          },
          done: false,
        };
      const converged = await convergePhotoPurchaseDuplicatesPage(db);
      if (converged.merged > 0 && converged.remaining > 0)
        return {
          cursor: {
            emailAfter: null,
            shipmentAfter: null,
            shopOrderAfter: null,
            shipmentEmailAfter: null,
            productsConverged: false,
          },
          done: false,
        };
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
        shopOrderAfter: null,
        shipmentEmailAfter: null,
        productsConverged: true,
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

/**
 * Bounded stale-Run expiry page for maintenance's `runs` step, preserving
 * live-coordinator exemptions without running Pass reconciliation per page.
 */
export async function expireStaleRunsPageForMaintenance(
  db: Database,
  now = new Date(),
  options: { after?: { updatedAt: string; id: string } | null } = {},
) {
  const hostedLive = await liveHostedCoordinatorRunIds(now);
  return expireStaleRunsPage(db, now, {
    exempt: hostedLive,
    after: options.after,
  });
}
