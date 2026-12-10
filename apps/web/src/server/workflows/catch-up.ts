import { parseEntityId } from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { and, asc, eq, isNull, lt } from "drizzle-orm";
import { z } from "zod";

import {
  getPurchaseImportRunAgentNamespace,
  isCloudflareRuntime,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";
import { convergeFinanceDuplicatesPage } from "~/server/domains/financial-transaction/operations/converge-finance-duplicates";
import { convergePhotoPurchaseDuplicatesPage } from "~/server/domains/product/operations/converge-duplicates";
import { expireStaleRunsPage } from "~/server/domains/purchase-import/operations/run-review";
import { gmailOAuthConfigured } from "~/server/domains/purchase-import/repo/gmail/provider";
import {
  importPendingEmails,
  retainedAdmissionCursor,
} from "~/server/domains/purchase-import/repo/mail-import-run";
import { retireSettledCoordinators } from "~/server/domains/purchase-import/repo/run-retirement";
import { dirtyUnsettledEmailsForLinkedShipmentsPage } from "~/server/domains/purchase-money/repo/fulfillment-graph";
import { convergeShipmentsPage } from "~/server/domains/shipment/repo/evidence";
import { relinkUnlinkedShopOrdersPage } from "~/server/domains/shop/operations/order-intake";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  hostedRunStepPurposeSchema,
} from "~/server/worker/background-jobs";
import type {
  DirectPageClaim,
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

const log = createLogger("catch-up");
const ORPHAN_HOSTED_RUN_AGE_MS = 2 * 60_000;
const ORPHAN_HOSTED_RUN_LIMIT = 50;
const MAIL_CAPACITY_BACKOFF_MS = 30_000;
const MAX_MAIL_CAPACITY_WAITS = 20;

/**
 * Revive hosted `running` Runs whose post-commit `run_step` queue message was
 * lost (leaving Neon `running` with no recent heartbeat). Bounded and best-effort.
 */
export async function reconcileOrphanedHostedRuns(
  db: Database,
  now = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - ORPHAN_HOSTED_RUN_AGE_MS);
  const candidates = await repositoryQueries(db)
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
    })
    .from(runTable)
    .where(
      and(
        eq(runTable.status, runStatus.enum.running),
        lt(runTable.updatedAt, cutoff),
        notDeleted(runTable),
        isNull(runTable.retiredAt),
      ),
    )
    .orderBy(asc(runTable.updatedAt))
    .limit(ORPHAN_HOSTED_RUN_LIMIT);

  if (candidates.length === 0) return 0;

  let revived = 0;
  for (const row of candidates) {
    const purpose = hostedRunStepPurposeSchema.safeParse(row.purpose);
    if (!purpose.success) continue;
    try {
      const enqueued = await enqueueBackgroundJob({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "run_step",
        runId: row.id,
        purpose: purpose.data,
        reason: "orphan_reconcile",
        routine: true,
      });
      if (enqueued) revived += 1;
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

/**
 * Advance over Shipment and Email UUIDs even when a page is ineligible. The
 * domain convergence passes run without Gmail; only mail import needs it.
 */
export async function discoverPurchases(
  db: Database,
  raw: PageJson | null,
  claim: DirectPageClaim,
): Promise<DirectPageResult> {
  const cursor = z
    .object({
      emailAfter: z.uuid().nullable().default(null),
      shipmentAfter: z.uuid().nullable().default(null),
      shopOrderAfter: z.uuid().nullable().default(null),
      shipmentEmailAfter: z.uuid().nullable().default(null),
      productsConverged: z.boolean().default(false),
      financeConverged: z.boolean().default(false),
      capacityWaits: z.number().int().nonnegative().default(0),
      retained: retainedAdmissionCursor.nullable().default(null),
    })
    .parse(raw ?? {});
  if (
    !cursor.emailAfter &&
    !cursor.retained &&
    !cursor.shopOrderAfter &&
    !cursor.shipmentEmailAfter &&
    !cursor.productsConverged
  ) {
    const shipmentAfter = await convergeShipmentsPage(
      db,
      cursor.shipmentAfter
        ? parseEntityId("shipment", cursor.shipmentAfter)
        : null,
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
    const shipmentEmailAfter = await dirtyUnsettledEmailsForLinkedShipmentsPage(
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
  if (!cursor.emailAfter && !cursor.retained && !cursor.financeConverged) {
    const finance = await convergeFinanceDuplicatesPage(db);
    if (finance.merged > 0 && finance.remaining > 0)
      return {
        cursor: {
          emailAfter: null,
          shipmentAfter: null,
          shopOrderAfter: null,
          shipmentEmailAfter: null,
          productsConverged: true,
          financeConverged: false,
        },
        done: false,
      };
  }
  if (!gmailOAuthConfigured()) {
    log.info("Gmail discovery skipped: Google OAuth is not configured");
    return { cursor: null, done: true };
  }
  const pending = await importPendingEmails(db, {
    after: cursor.emailAfter,
    learnSenders: true,
    resume: cursor.retained,
    claim,
  });
  if (pending.capacityReached) {
    if (cursor.capacityWaits >= MAX_MAIL_CAPACITY_WAITS)
      return { cursor: null, done: true };
    return {
      cursor: {
        emailAfter: pending.after,
        shipmentAfter: null,
        shopOrderAfter: null,
        shipmentEmailAfter: null,
        productsConverged: true,
        financeConverged: true,
        capacityWaits: cursor.capacityWaits + 1,
        ...(pending.resume ? { retained: pending.resume } : {}),
      },
      done: false,
      availableAt: new Date(Date.now() + MAIL_CAPACITY_BACKOFF_MS),
      ...(pending.errors.length
        ? {
            itemError: new AggregateError(
              pending.errors,
              "Retained Email admission failed.",
            ),
          }
        : {}),
    };
  }
  return {
    cursor: {
      emailAfter: pending.after,
      shipmentAfter: null,
      shopOrderAfter: null,
      shipmentEmailAfter: null,
      productsConverged: true,
      financeConverged: true,
      capacityWaits: 0,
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
  return expireStaleRunsPage(db, now, {
    exempt: [],
    after: options.after,
  });
}
