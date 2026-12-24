import { parseEntityId } from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { and, asc, eq, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";

import { reconcileEmails } from "~/domains/email/server/repo/reconcile-email";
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
import {
  retireSettledCoordinatorsPage,
  type RetireSettledCoordinatorsOptions,
} from "~/domains/purchase-import/server/repo/run-retirement";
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
import { observabilitySnapshot } from "~/server/db/observability-schema";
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
const DISCOVERY_WATERMARK_KEY = "purchase-discovery-watermark";
const FULL_VERIFICATION_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const WATERMARK_OVERLAP_MS = 1_000;
/** Covers an Email whose transaction began before a pass and committed after. */
const STORED_MAIL_OVERLAP_MS = 2 * 60_000;
const storedMailOverlap = (passAt: number) =>
  new Date(passAt - STORED_MAIL_OVERLAP_MS).toISOString();

const discoveryWatermarkSchema = z.object({
  lastSweepAt: z.string(),
  lastFullVerificationAt: z.string(),
});

type DiscoveryWatermark = z.infer<typeof discoveryWatermarkSchema>;

async function readDiscoveryWatermark(
  db: Database,
): Promise<DiscoveryWatermark | null> {
  try {
    const [row] = await repositoryQueries(db)
      .select({ payload: observabilitySnapshot.payload })
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, DISCOVERY_WATERMARK_KEY))
      .limit(1);
    if (!row) return null;
    const parsed = discoveryWatermarkSchema.safeParse(row.payload);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function writeDiscoveryWatermark(
  db: Database,
  watermark: DiscoveryWatermark,
  now: Date,
): Promise<void> {
  try {
    await repositoryQueries(db)
      .insert(observabilitySnapshot)
      .values({
        key: DISCOVERY_WATERMARK_KEY,
        version: 1,
        payload: watermark,
        computedAt: now,
        dirty: false,
      })
      .onConflictDoUpdate({
        target: observabilitySnapshot.key,
        set: {
          version: 1,
          payload: watermark,
          computedAt: now,
          dirty: false,
        },
      });
  } catch (error) {
    log.warn("purchase_discovery_watermark_write_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Check whether any table feeding a historical convergence phase has been
 * written since `since`. Unchanged phases short-circuit in O(1) instead of
 * re-scanning historical rows every sweep; a weekly full verification sweep
 * runs all phases unconditionally.
 */
async function hasPhaseActivitySince(
  db: Database,
  phase:
    | "shipments"
    | "shop_orders"
    | "shipment_emails"
    | "photo_proposals"
    | "photo_duplicates"
    | "finance_duplicates"
    | "p2p_reimbursements"
    | "refunds",
  since: Date,
): Promise<boolean> {
  // Subtract a 2-minute overlap window so writes from long transactions that
  // started before the previous watermark and committed later are never skipped.
  const WATERMARK_OVERLAP_MS = 2 * 60 * 1000;
  const sinceIso = new Date(
    Math.max(0, since.getTime() - WATERMARK_OVERLAP_MS),
  ).toISOString();
  const tables: readonly string[] = (() => {
    switch (phase) {
      case "shipments":
        return ["Shipment", "Purchase", "Vendor"];
      case "shop_orders":
        // An order can also link through a Shipment that names it.
        return [
          "ShopOrder",
          "Purchase",
          "Email",
          "Shipment",
          "ShipmentSourceCapture",
        ];
      case "shipment_emails":
        return ["Shipment", "Email"];
      case "photo_proposals":
        return ["Run", "Product"];
      case "photo_duplicates":
        return ["Purchase", "Product", "Expense"];
      case "finance_duplicates":
        return [
          "FinancialTransaction",
          "FinancialTransactionAllocation",
          "Purchase",
          "Expense",
        ];
      case "p2p_reimbursements":
        return [
          "FinancialTransaction",
          "FinancialTransactionAllocation",
          "Expense",
          "LedgerTransfer",
          "Purchase",
        ];
      case "refunds":
        return [
          "FinancialTransaction",
          "FinancialTransactionAllocation",
          "Purchase",
          "Expense",
        ];
    }
  })();

  const checks = tables.map((table) => {
    const quoted = sql.raw(`"${table}"`);
    if (table === "ShipmentSourceCapture") {
      return sql`EXISTS (SELECT 1 FROM ${quoted} WHERE "createdAt" >= ${sinceIso}::timestamptz LIMIT 1)`;
    }
    if (table === "Email") {
      return sql`EXISTS (SELECT 1 FROM ${quoted} WHERE "updatedAt" >= ${sinceIso}::timestamptz OR "projectionComputedAt" >= ${sinceIso}::timestamptz LIMIT 1)`;
    }
    return sql`EXISTS (SELECT 1 FROM ${quoted} WHERE "updatedAt" >= ${sinceIso}::timestamptz LIMIT 1)`;
  });
  const res = await repositoryQueries(db).execute<{ active: boolean }>(
    sql`SELECT (${sql.join(checks, sql` OR `)}) AS active`,
  );
  return Boolean(res.rows[0]?.active);
}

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
export async function retireCoordinators(
  db: Database,
  before: Date,
  options?: RetireSettledCoordinatorsOptions,
) {
  const coordinators = getPurchaseImportRunAgentNamespace();
  if (!coordinators) {
    if (isCloudflareRuntime())
      throw new Error("PURCHASE_IMPORT_RUN binding is unavailable");
    return null;
  }
  return retireSettledCoordinatorsPage(
    db,
    (agentId) => coordinators.getByName(agentId),
    before,
    options,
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
  financeAfter: z.string().max(256).nullable().default(null),
  pending: pendingAdmissionCursor.nullable().default(null),
  emailAfter: z.uuid().nullable().default(null),
  retained: retainedAdmissionCursor.nullable().default(null),
  capacityWaits: z.number().int().nonnegative().default(0),
  deferredMail: z.boolean().default(false),
  sweepStartedAt: z.string().nullable().default(null),
  /** Mail stored from here on has not had a newest-first pass. */
  mailSince: z.string().nullable().default(null),
  watermarkAt: z.string().nullable().default(null),
  fullVerification: z.boolean().default(false),
});

type DiscoveryCursor = z.infer<typeof discoveryCursor>;

const startPhase = (
  phase: DiscoveryCursor["phase"],
  deferredMail = false,
  sweep?: SweepMetadata,
): DiscoveryCursor => ({
  phase,
  after: null,
  financeAfter: null,
  pending: null,
  emailAfter: null,
  retained: null,
  capacityWaits: 0,
  deferredMail,
  sweepStartedAt: sweep?.sweepStartedAt ?? null,
  mailSince: sweep?.mailSince ?? null,
  watermarkAt: sweep?.watermarkAt ?? null,
  fullVerification: sweep?.fullVerification ?? false,
});

type SweepMetadata = Pick<
  DiscoveryCursor,
  "sweepStartedAt" | "mailSince" | "watermarkAt" | "fullVerification"
>;

type WatermarkedPhase =
  | "shipments"
  | "shop_orders"
  | "shipment_emails"
  | "photo_proposals"
  | "photo_duplicates"
  | "finance_duplicates"
  | "p2p_reimbursements"
  | "refunds";

type StepOutcome =
  | { kind: "continue"; next: DiscoveryCursor }
  | { kind: "return"; next: DiscoveryCursor | null; availableAt?: Date };

async function runWatermarkedPhase(
  db: Database,
  phase: WatermarkedPhase,
  cursor: DiscoveryCursor,
  sweep: SweepMetadata,
  claim: DirectPageClaim,
  pageSteps: number,
): Promise<StepOutcome> {
  const nextPhaseMap: Record<WatermarkedPhase, DiscoveryCursor["phase"]> = {
    shipments: "shop_orders",
    shop_orders: "shipment_emails",
    shipment_emails: "photo_proposals",
    photo_proposals: "photo_duplicates",
    photo_duplicates: "finance_duplicates",
    finance_duplicates: "p2p_reimbursements",
    p2p_reimbursements: "refunds",
    refunds: "browser_evidence",
  };
  const nextPhase = nextPhaseMap[phase];
  if (
    cursor.after === null &&
    cursor.financeAfter === null &&
    cursor.watermarkAt !== null
  ) {
    const since = new Date(
      Date.parse(cursor.watermarkAt) - WATERMARK_OVERLAP_MS,
    );
    if (!(await hasPhaseActivitySince(db, phase, since))) {
      return {
        kind: "continue",
        next: startPhase(nextPhase, cursor.deferredMail, sweep),
      };
    }
  }

  switch (phase) {
    case "shipments": {
      const after = await convergeShipmentsPage(
        db,
        cursor.after ? parseEntityId("shipment", cursor.after) : null,
      );
      return after
        ? {
            kind: "return",
            next: {
              ...startPhase("shipments", cursor.deferredMail, sweep),
              after,
            },
          }
        : {
            kind: "continue",
            next: startPhase(nextPhase, cursor.deferredMail, sweep),
          };
    }
    case "shop_orders": {
      const after = await relinkUnlinkedShopOrdersPage(
        db,
        cursor.after ? parseEntityId("shopOrder", cursor.after) : null,
        claim,
      );
      return after
        ? {
            kind: "return",
            next: {
              ...startPhase("shop_orders", cursor.deferredMail, sweep),
              after,
            },
          }
        : {
            kind: "continue",
            next: startPhase(nextPhase, cursor.deferredMail, sweep),
          };
    }
    case "shipment_emails": {
      const page = await dirtyUnsettledEmailsForLinkedShipmentsPage(
        db,
        cursor.after ? parseEntityId("email", cursor.after) : null,
      );
      if (page.emailIds.length > 0) {
        await reconcileEmails(db, page.emailIds);
      }
      const after = page.nextAfter;
      return after
        ? {
            kind: "return",
            next: {
              ...startPhase("shipment_emails", cursor.deferredMail, sweep),
              after,
            },
          }
        : {
            kind: "continue",
            next: startPhase(nextPhase, cursor.deferredMail, sweep),
          };
    }
    case "photo_proposals": {
      const after = await convergeOpenPhotoProposalsPage(
        db,
        cursor.after ? parseEntityId("run", cursor.after) : null,
      );
      return after
        ? {
            kind: "return",
            next: {
              ...startPhase("photo_proposals", cursor.deferredMail, sweep),
              after,
            },
          }
        : {
            kind: "continue",
            next: startPhase(nextPhase, cursor.deferredMail, sweep),
          };
    }
    case "photo_duplicates": {
      const converged = await convergePhotoPurchaseDuplicatesPage(db);
      return (converged.merged > 0 || converged.questionsOpened > 0) &&
        converged.remaining > 0
        ? {
            kind: "return",
            next: startPhase("photo_duplicates", cursor.deferredMail, sweep),
          }
        : {
            kind: "continue",
            next: startPhase(nextPhase, cursor.deferredMail, sweep),
          };
    }
    case "finance_duplicates":
    case "p2p_reimbursements":
    case "refunds": {
      if (
        pageSteps > 0 &&
        claim.deadline.getTime() - Date.now() < HEAVY_PHASE_MIN_BUDGET_MS
      ) {
        return {
          kind: "return",
          next: cursor,
        };
      }
      const options = { claim, after: cursor.financeAfter };
      const { next } =
        phase === "finance_duplicates"
          ? await convergeFinanceDuplicatesPage(db, options)
          : phase === "p2p_reimbursements"
            ? await convergeP2pReimbursementsPage(db, options)
            : await convergeRefundsPage(db, options);
      return next
        ? { kind: "return", next: { ...cursor, financeAfter: next } }
        : {
            kind: "continue",
            next: startPhase(nextPhase, cursor.deferredMail, sweep),
          };
    }
  }
}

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
  if (raw === null && cursor.sweepStartedAt === null) {
    const now = new Date();
    const existing = await readDiscoveryWatermark(db);
    const fullVerification =
      !existing ||
      now.getTime() - Date.parse(existing.lastFullVerificationAt) >=
        FULL_VERIFICATION_INTERVAL_MS;
    cursor = {
      ...cursor,
      sweepStartedAt: now.toISOString(),
      watermarkAt: fullVerification ? null : existing.lastSweepAt,
      fullVerification,
    };
  }
  const sweep: SweepMetadata = {
    sweepStartedAt: cursor.sweepStartedAt,
    mailSince:
      cursor.mailSince ??
      (cursor.sweepStartedAt &&
        storedMailOverlap(Date.parse(cursor.sweepStartedAt))),
    watermarkAt: cursor.watermarkAt,
    fullVerification: cursor.fullVerification,
  };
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
  // The wake an Email sends while this chain runs is dropped, so each page
  // admits what was stored since the last newest-first pass. It is an extra:
  // its errors never end the sweep, and it leaves the phase half the page.
  // Mail deferred for an order a live Run holds waits for the next sweep once
  // the overlap has passed.
  const admitStoredMail = async () => {
    if (!sweep.mailSince || !gmailOAuthConfigured()) return;
    const startedAt = Date.now();
    const failuresBefore = errors.length;
    try {
      if (!(await hasEmailReadyForMailImport(db, new Date(sweep.mailSince))))
        return;
      const mail = await importPendingEmails(db, {
        newestOnly: true,
        claim: { deadline: (startedAt + claim.deadline.getTime()) / 2 },
      });
      errors.push(...mail.errors);
      // Without a free slot or enough time, the next page tries again.
      if (!mail.pending.done) return;
    } catch (error) {
      errors.push(error);
    }
    // No overlap after a failure, or the same Email would fail on every page.
    sweep.mailSince =
      errors.length > failuresBefore
        ? new Date(startedAt).toISOString()
        : storedMailOverlap(startedAt);
  };
  let pageSteps = 0;
  for (;;) {
    if (cursor.phase !== "pending_emails") {
      await admitStoredMail();
      cursor = { ...cursor, mailSince: sweep.mailSince };
      if (Date.now() >= claim.deadline.getTime()) return page(cursor);
    }
    switch (cursor.phase) {
      case "pending_emails":
      case "unsettled_emails": {
        if (!gmailOAuthConfigured()) {
          log.info("Gmail discovery skipped: Google OAuth is not configured");
          cursor = startPhase("shipments", false, sweep);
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
          financeAfter: null,
          pending: mail.pending,
          emailAfter: mail.after,
          retained: mail.resume,
          capacityWaits: 0,
          deferredMail: false,
          ...sweep,
        };
        if (mail.capacityReached) {
          if (cursor.capacityWaits < MAX_MAIL_CAPACITY_WAITS)
            return page(
              { ...mailCursor, capacityWaits: cursor.capacityWaits + 1 },
              new Date(Date.now() + MAIL_CAPACITY_BACKOFF_MS),
            );
          log.info("Mail import capacity stayed full; continuing convergence", {
            waits: cursor.capacityWaits,
          });
          cursor = startPhase("shipments", true, sweep);
          break;
        }
        if (mail.after || mail.resume || !mail.pending.done)
          return page(mailCursor);
        cursor = startPhase("shipments", false, sweep);
        break;
      }
      case "shipments":
      case "shop_orders":
      case "shipment_emails":
      case "photo_proposals":
      case "photo_duplicates":
      case "finance_duplicates":
      case "p2p_reimbursements":
      case "refunds": {
        const outcome = await runWatermarkedPhase(
          db,
          cursor.phase,
          cursor,
          sweep,
          claim,
          pageSteps,
        );
        if (outcome.kind === "return") {
          return page(outcome.next, outcome.availableAt);
        }
        cursor = outcome.next;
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
          return page(startPhase("pending_emails", false, sweep));
        if (cursor.sweepStartedAt) {
          const now = new Date();
          const prev = await readDiscoveryWatermark(db);
          await writeDiscoveryWatermark(
            db,
            {
              lastSweepAt: cursor.sweepStartedAt,
              lastFullVerificationAt: cursor.fullVerification
                ? cursor.sweepStartedAt
                : (prev?.lastFullVerificationAt ?? cursor.sweepStartedAt),
            },
            now,
          );
        }
        // Last, so only the slot's release can still drop a wake.
        await admitStoredMail();
        return page(null);
      }
      default: {
        const unreachable: never = cursor.phase;
        throw new Error(`Unhandled discovery phase: ${String(unreachable)}`);
      }
    }
    pageSteps += 1;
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
