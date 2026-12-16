import { parseEntityId } from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { and, asc, eq, isNull, lt } from "drizzle-orm";
import { z } from "zod";

import {
  convergeFinanceDuplicatesPage,
  convergeP2pReimbursementsPage,
  convergeRefundsPage,
} from "~/domains/financial-transaction/server/operations/converge-finance-duplicates";
import { convergeOpenPhotoProposalsPage } from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import { convergePhotoPurchaseDuplicatesPage } from "~/domains/product/server/operations/converge-duplicates";
import { expireStaleRunsPage } from "~/domains/purchase-import/server/operations/run-review";
import { gmailOAuthConfigured } from "~/domains/purchase-import/server/repo/gmail/provider";
import {
  hasEmailReadyForMailImport,
  hasMailImportRunCapacity,
  importPendingEmails,
  pendingAdmissionCursor,
  retainedAdmissionCursor,
} from "~/domains/purchase-import/server/repo/mail-import-run";
import { retireSettledCoordinators } from "~/domains/purchase-import/server/repo/run-retirement";
import { dirtyUnsettledEmailsForLinkedShipmentsPage } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { expireBrowserEvidenceApprovals } from "~/domains/retailer-capture/server/repo/browser-evidence";
import { convergeShipmentsPage } from "~/domains/shipment/server/repo/evidence";
import { relinkUnlinkedShopOrdersPage } from "~/domains/shop/server/operations/order-intake";
import {
  getPurchaseImportRunAgentNamespace,
  isCloudflareRuntime,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";
import { createLogger } from "~/server/observability/log";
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
/** Same ten-minute cap as before, with half the idle gap between waves. */
const MAIL_CAPACITY_BACKOFF_MS = 15_000;
const MAX_MAIL_CAPACITY_WAITS = 40;
/** Minimum remaining budget before starting a heavy finance convergence pass in the same invocation. */
const HEAVY_PHASE_MIN_BUDGET_MS = 10_000;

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
 * `purchase_discovery` phases in order. Mail admission comes first so fresh
 * Email never waits behind the slower historical convergence passes.
 */
const discoveryPhase = z.enum([
  "pending_emails",
  "unsettled_emails",
  "shipments",
  "shop_orders",
  "shipment_emails",
  "photo_proposals",
  "photo_duplicates",
  "finance_duplicates",
  "p2p_reimbursements",
  "refunds",
  "browser_evidence",
]);

/**
 * `phase` names the running pass, `after` is that pass's record cursor, and
 * the mail fields resume Mail import admission. A legacy or empty cursor, or
 * one naming a phase this build does not know (a rolling deploy), starts at
 * mail admission.
 */
const discoveryCursor = z.object({
  phase: discoveryPhase.catch("pending_emails"),
  after: z.uuid().nullable().default(null),
  pending: pendingAdmissionCursor.nullable().default(null),
  emailAfter: z.uuid().nullable().default(null),
  retained: retainedAdmissionCursor.nullable().default(null),
  capacityWaits: z.number().int().nonnegative().default(0),
  deferredMail: z.boolean().default(false),
});

type DiscoveryCursor = z.infer<typeof discoveryCursor>;

const startPhase = (
  phase: DiscoveryCursor["phase"],
  deferredMail = false,
): DiscoveryCursor => ({
  phase,
  after: null,
  pending: null,
  emailAfter: null,
  retained: null,
  capacityWaits: 0,
  deferredMail,
});

/**
 * Mail import admission first (newest `pending` Emails, then the unsettled
 * recheck sweep), then the domain convergence passes. Each pass advances over
 * its records even when a page is ineligible. The domain convergence passes
 * run without Gmail; only mail import needs it.
 */
export async function discoverPurchases(
  db: Database,
  raw: PageJson | null,
  claim: DirectPageClaim,
): Promise<DirectPageResult> {
  let cursor = discoveryCursor.parse(raw ?? {});
  const errors: unknown[] = [];
  const page = (
    next: DiscoveryCursor | null,
    availableAt?: Date,
  ): DirectPageResult => ({
    cursor: next,
    done: next === null,
    ...(availableAt ? { availableAt } : {}),
    ...(errors.length
      ? {
          itemError: new AggregateError(
            errors,
            "Retained Email admission failed.",
          ),
        }
      : {}),
  });
  let pageSteps = 0;
  for (;;) {
    switch (cursor.phase) {
      case "pending_emails":
      case "unsettled_emails": {
        if (!gmailOAuthConfigured()) {
          log.info("Gmail discovery skipped: Google OAuth is not configured");
          cursor = startPhase("shipments");
          break;
        }
        const mail = await importPendingEmails(db, {
          pending: cursor.pending,
          after: cursor.emailAfter,
          resume: cursor.retained,
          learnSenders: true,
          claim,
        });
        errors.push(...mail.errors);
        const mailCursor: DiscoveryCursor = {
          phase: mail.pending.done ? "unsettled_emails" : "pending_emails",
          after: null,
          pending: mail.pending,
          emailAfter: mail.after,
          retained: mail.resume,
          capacityWaits: 0,
          deferredMail: false,
        };
        if (mail.capacityReached) {
          if (cursor.capacityWaits < MAX_MAIL_CAPACITY_WAITS)
            return page(
              { ...mailCursor, capacityWaits: cursor.capacityWaits + 1 },
              new Date(Date.now() + MAIL_CAPACITY_BACKOFF_MS),
            );
          // Convergence runs now; if a slot frees before convergence finishes,
          // the chain loops back to `pending_emails` once instead of stranding
          // a wake that arrived while the singleton sweep slot was busy.
          log.info("Mail import capacity stayed full; continuing convergence", {
            waits: cursor.capacityWaits,
          });
          cursor = startPhase("shipments", true);
          break;
        }
        if (mail.after || mail.resume || !mail.pending.done)
          return page(mailCursor);
        cursor = startPhase("shipments");
        break;
      }
      case "shipments": {
        const after = await convergeShipmentsPage(
          db,
          cursor.after ? parseEntityId("shipment", cursor.after) : null,
        );
        if (after)
          return page({
            ...startPhase("shipments", cursor.deferredMail),
            after,
          });
        cursor = startPhase("shop_orders", cursor.deferredMail);
        break;
      }
      case "shop_orders": {
        const after = await relinkUnlinkedShopOrdersPage(
          db,
          cursor.after ? parseEntityId("shopOrder", cursor.after) : null,
          claim,
        );
        if (after)
          return page({
            ...startPhase("shop_orders", cursor.deferredMail),
            after,
          });
        cursor = startPhase("shipment_emails", cursor.deferredMail);
        break;
      }
      case "shipment_emails": {
        const after = await dirtyUnsettledEmailsForLinkedShipmentsPage(
          db,
          cursor.after ? parseEntityId("email", cursor.after) : null,
        );
        if (after)
          return page({
            ...startPhase("shipment_emails", cursor.deferredMail),
            after,
          });
        cursor = startPhase("photo_proposals", cursor.deferredMail);
        break;
      }
      case "photo_proposals": {
        const after = await convergeOpenPhotoProposalsPage(
          db,
          cursor.after ? parseEntityId("run", cursor.after) : null,
        );
        if (after)
          return page({
            ...startPhase("photo_proposals", cursor.deferredMail),
            after,
          });
        cursor = startPhase("photo_duplicates", cursor.deferredMail);
        break;
      }
      case "photo_duplicates": {
        const converged = await convergePhotoPurchaseDuplicatesPage(db);
        if (
          (converged.merged > 0 || converged.questionsOpened > 0) &&
          converged.remaining > 0
        )
          return page(startPhase("photo_duplicates", cursor.deferredMail));
        cursor = startPhase("finance_duplicates", cursor.deferredMail);
        break;
      }
      case "finance_duplicates": {
        if (
          pageSteps > 0 &&
          claim.deadline.getTime() - Date.now() < HEAVY_PHASE_MIN_BUDGET_MS
        )
          return page(startPhase("finance_duplicates", cursor.deferredMail));
        const finance = await convergeFinanceDuplicatesPage(db, { claim });
        if (finance.merged > 0 && finance.remaining > 0)
          return page(startPhase("finance_duplicates", cursor.deferredMail));
        cursor = startPhase("p2p_reimbursements", cursor.deferredMail);
        break;
      }
      case "p2p_reimbursements": {
        if (
          pageSteps > 0 &&
          claim.deadline.getTime() - Date.now() < HEAVY_PHASE_MIN_BUDGET_MS
        )
          return page(startPhase("p2p_reimbursements", cursor.deferredMail));
        const p2p = await convergeP2pReimbursementsPage(db, { claim });
        if (p2p.booked > 0 && p2p.remaining > 0)
          return page(startPhase("p2p_reimbursements", cursor.deferredMail));
        cursor = startPhase("refunds", cursor.deferredMail);
        break;
      }
      case "refunds": {
        if (
          pageSteps > 0 &&
          claim.deadline.getTime() - Date.now() < HEAVY_PHASE_MIN_BUDGET_MS
        )
          return page(startPhase("refunds", cursor.deferredMail));
        const refunds = await convergeRefundsPage(db, { claim });
        if (refunds.booked > 0 && refunds.remaining > 0)
          return page(startPhase("refunds", cursor.deferredMail));
        cursor = startPhase("browser_evidence", cursor.deferredMail);
        break;
      }
      case "browser_evidence": {
        await expireBrowserEvidenceApprovals(db);
        if (
          cursor.deferredMail &&
          gmailOAuthConfigured() &&
          (await hasEmailReadyForMailImport(db)) &&
          (await hasMailImportRunCapacity(db))
        )
          return page(startPhase("pending_emails", false));
        return page(null);
      }
      default: {
        const unreachable: never = cursor.phase;
        throw new Error(`Unhandled discovery phase: ${String(unreachable)}`);
      }
    }
    pageSteps += 1;
    // A finished pass hands the rest of the chain to the next page once
    // this page's budget is spent.
    if (Date.now() >= claim.deadline.getTime()) return page(cursor);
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
  return expireStaleRunsPage(db, now, {
    exempt: [],
    after: options.after,
  });
}
