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
import {
  convergeShipmentDeliveriesPage,
  convergeShipmentsPage,
} from "~/domains/shipment/server/repo/evidence";
import { relinkUnlinkedShopOrdersPage } from "~/domains/shop/server/operations/order-relink";
import {
  getPurchaseImportRunAgentNamespace,
  runCoordinator,
  isCloudflareRuntime,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import type { DatabasePhase } from "~/server/db/db-observability";
import { notDeleted } from "~/server/db/helpers/predicates";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  hostedRunStepPurposeSchema,
  enqueuePurchaseDiscovery,
} from "~/server/worker/background-jobs";
import { observeDatabasePhase } from "~/server/worker/db-operation-metric";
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
/** When mail that found no free slot is looked at again without a settled Run. */
const MAIL_CAPACITY_RETRY_SECONDS = 30 * 60;
/** Minimum remaining budget before starting a heavy finance convergence pass in the same invocation. */
const HEAVY_PHASE_MIN_BUDGET_MS = 10_000;
const DISCOVERY_WATERMARK_KEY = "purchase-discovery-watermark";
/** Longest sibling chain one sweep links; the next sweep continues a longer one. */
const MAX_SHIPMENT_LINK_WALKS = 10;
const FULL_VERIFICATION_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** Covers a write whose transaction began before a sweep and committed after. */
const WATERMARK_OVERLAP_MS = 2 * 60_000;
/** Covers an Email whose transaction began before a pass and committed after. */
const STORED_MAIL_OVERLAP_MS = 2 * 60_000;

/**
 * Phases a sweep may skip when nothing they read changed. Every other phase
 * always runs, because some of its inputs change without touching a table a
 * cheap check could name.
 */
const gatedPhase = z.enum(["p2p_reimbursements", "refunds"]);

type GatedPhase = z.infer<typeof gatedPhase>;

/** Every table both gated phases read before they pick a candidate. */
const GATED_PHASE_TABLES = [
  "FinancialTransaction",
  "FinancialTransactionAllocation",
  "Purchase",
  "Expense",
  "FinancialAccount",
  "Vendor",
] as const;

const discoveryWatermarkSchema = z.object({
  lastSweepAt: z.string(),
  lastFullVerificationAt: z.string(),
  /** Some phase refused or left a candidate. A build without `retry` reads it. */
  incomplete: z.boolean().default(false),
  /** Gated phases that did, so the next sweep runs them without asking. */
  retry: z.array(gatedPhase).optional(),
});

/** Phases to retry; a build without `retry` did not say which, so all of them. */
const phasesToRetry = (state: {
  incomplete: boolean;
  retry?: GatedPhase[] | null | undefined;
}): GatedPhase[] =>
  state.retry ?? (state.incomplete ? [...gatedPhase.options] : []);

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
 * Whether any table feeding a gated phase was written since `since`. A weekly
 * full verification sweep runs every phase without asking.
 *
 * No `updatedAt` is indexed, so an idle check reads each table whole. Every
 * writer sets `updatedAt`, and the one hard delete, of an allocation, touches
 * its Purchase.
 */
async function hasGatedPhaseActivitySince(
  db: Database,
  since: Date,
): Promise<boolean> {
  const checks = GATED_PHASE_TABLES.map(
    (table) =>
      sql`EXISTS (SELECT 1 FROM ${sql.identifier(table)} WHERE "updatedAt" >= ${since.toISOString()}::timestamptz LIMIT 1)`,
  );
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
    (agentId) => runCoordinator(coordinators, agentId),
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
  "shipment_deliveries",
  "shop_orders",
  "shipment_emails",
  "photo_proposals",
  "photo_duplicates",
  "finance_duplicates",
  "p2p_reimbursements",
  "refunds",
  "browser_evidence",
] satisfies Exclude<DatabasePhase, "control">[]);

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
  /** Whether this walk of unlinked Shipments linked one, and the walks before it. */
  shipmentLinked: z.boolean().default(false),
  shipmentWalks: z.number().int().nonnegative().default(0),
  pending: pendingAdmissionCursor.nullable().default(null),
  emailAfter: z.uuid().nullable().default(null),
  retained: retainedAdmissionCursor.nullable().default(null),
  capacityWaits: z.number().int().nonnegative().default(0),
  deferredMail: z.boolean().default(false),
  sweepStartedAt: z.string().nullable().default(null),
  /** When the last newest-first pass over stored mail began. */
  mailPassAt: z.string().nullable().default(null),
  /** Looking for stored mail used up the last page. */
  phaseFirst: z.boolean().default(false),
  watermarkAt: z.string().nullable().default(null),
  fullVerification: z.boolean().default(false),
  /** Some phase refused or left a candidate, or a retry is still owed. */
  incomplete: z.boolean().default(false),
  /** Gated phases to run without asking; what is left goes to the next sweep. */
  retry: z.array(gatedPhase).nullable().default(null),
  /** Run the newest-first mail pass alone, then stop. */
  mailOnly: z.boolean().default(false),
  /** Mail of any age may be ready, such as after a Mail import slot freed up. */
  mailWanted: z.boolean().default(false),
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
  shipmentLinked: false,
  shipmentWalks: 0,
  pending: null,
  emailAfter: null,
  retained: null,
  capacityWaits: 0,
  deferredMail,
  sweepStartedAt: sweep?.sweepStartedAt ?? null,
  mailPassAt: sweep?.mailPassAt ?? null,
  phaseFirst: false,
  watermarkAt: sweep?.watermarkAt ?? null,
  fullVerification: sweep?.fullVerification ?? false,
  incomplete: sweep?.incomplete ?? false,
  retry: sweep?.retry ?? [],
  mailOnly: false,
  mailWanted: sweep?.mailWanted ?? false,
});

type SweepMetadata = Pick<
  DiscoveryCursor,
  | "sweepStartedAt"
  | "mailPassAt"
  | "watermarkAt"
  | "fullVerification"
  | "incomplete"
  | "mailWanted"
> & { retry: GatedPhase[] };

type ConvergencePhase =
  | "shipments"
  | "shipment_deliveries"
  | "shop_orders"
  | "shipment_emails"
  | "photo_proposals"
  | "photo_duplicates"
  | "finance_duplicates"
  | GatedPhase;

type StepOutcome =
  | { kind: "continue"; next: DiscoveryCursor }
  | { kind: "return"; next: DiscoveryCursor | null; availableAt?: Date };

async function runConvergencePhase(
  db: Database,
  phase: ConvergencePhase,
  cursor: DiscoveryCursor,
  sweep: SweepMetadata,
  claim: DirectPageClaim,
  pageSteps: number,
): Promise<StepOutcome> {
  return observeDatabasePhase("purchase_discovery", phase, async (report) => {
    const nextPhaseMap: Record<ConvergencePhase, DiscoveryCursor["phase"]> = {
      shipments: "shipment_deliveries",
      shipment_deliveries: "shop_orders",
      shop_orders: "shipment_emails",
      shipment_emails: "photo_proposals",
      photo_proposals: "photo_duplicates",
      photo_duplicates: "finance_duplicates",
      finance_duplicates: "p2p_reimbursements",
      p2p_reimbursements: "refunds",
      refunds: "browser_evidence",
    };
    const nextPhase = nextPhaseMap[phase];
    const gated = gatedPhase.safeParse(phase);
    if (
      gated.success &&
      cursor.financeAfter === null &&
      cursor.watermarkAt !== null &&
      !sweep.retry.includes(gated.data)
    ) {
      const since = new Date(
        Date.parse(cursor.watermarkAt) - WATERMARK_OVERLAP_MS,
      );
      if (!(await hasGatedPhaseActivitySince(db, since))) {
        report({ outcome: "skipped" });
        return {
          kind: "continue",
          next: startPhase(nextPhase, cursor.deferredMail, sweep),
        };
      }
    }

    if (
      (phase === "finance_duplicates" || gated.success) &&
      pageSteps > 0 &&
      claim.deadline.getTime() - Date.now() < HEAVY_PHASE_MIN_BUDGET_MS
    ) {
      report({ outcome: "deferred" });
      return { kind: "return", next: cursor };
    }
    report({ counts: { pages: 1 } });
    const continueAfter = (after: string | null): StepOutcome =>
      after
        ? {
            kind: "return",
            next: { ...startPhase(phase, cursor.deferredMail, sweep), after },
          }
        : {
            kind: "continue",
            next: startPhase(nextPhase, cursor.deferredMail, sweep),
          };
    switch (phase) {
      case "shipments": {
        const page = await convergeShipmentsPage(
          db,
          cursor.after ? parseEntityId("shipment", cursor.after) : null,
        );
        const linked = cursor.shipmentLinked || page.linked;
        const walks = cursor.shipmentWalks + (page.after ? 0 : 1);
        // A package can resolve only through a sibling linked after its turn, and
        // a delivery must not settle on that sibling first: walk again.
        return page.after || (linked && walks < MAX_SHIPMENT_LINK_WALKS)
          ? {
              kind: "return",
              next: {
                ...startPhase("shipments", cursor.deferredMail, sweep),
                after: page.after,
                shipmentLinked: page.after ? linked : false,
                shipmentWalks: walks,
              },
            }
          : {
              kind: "continue",
              next: startPhase(nextPhase, cursor.deferredMail, sweep),
            };
      }
      case "shipment_deliveries": {
        const after = await convergeShipmentDeliveriesPage(
          db,
          cursor.after ? parseEntityId("shipment", cursor.after) : null,
        );
        return continueAfter(after);
      }
      case "shop_orders": {
        const after = await relinkUnlinkedShopOrdersPage(
          db,
          cursor.after ? parseEntityId("shopOrder", cursor.after) : null,
          claim,
        );
        return continueAfter(after);
      }
      case "shipment_emails": {
        const page = await dirtyUnsettledEmailsForLinkedShipmentsPage(
          db,
          cursor.after ? parseEntityId("email", cursor.after) : null,
          { trackingRefsOnly: !sweep.fullVerification },
        );
        report({ counts: { candidates: page.emailIds.length } });
        if (page.emailIds.length > 0) {
          await reconcileEmails(db, page.emailIds);
        }
        return continueAfter(page.nextAfter);
      }
      case "photo_proposals": {
        const after = await convergeOpenPhotoProposalsPage(
          db,
          cursor.after ? parseEntityId("run", cursor.after) : null,
        );
        return continueAfter(after);
      }
      case "photo_duplicates": {
        const converged = await convergePhotoPurchaseDuplicatesPage(db);
        const more =
          (converged.merged > 0 || converged.questionsOpened > 0) &&
          converged.remaining > 0;
        report({
          counts: {
            candidates: converged.scanned,
            changed: converged.merged + converged.questionsOpened,
            skipped: converged.skippedBlocked + converged.skippedDistinct,
          },
        });
        if (
          converged.skippedBlocked > 0 ||
          (converged.remaining > 0 && !more)
        ) {
          report({ outcome: "deferred" });
          sweep.incomplete = true;
        }
        return more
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
        if (cursor.financeAfter === null) {
          if (gated.success && sweep.retry.includes(gated.data))
            report({ counts: { retries: 1 } });
          sweep.retry = sweep.retry.filter((owed) => owed !== phase);
        }
        const options = { claim, after: cursor.financeAfter };
        const converged =
          phase === "finance_duplicates"
            ? await convergeFinanceDuplicatesPage(db, options)
            : phase === "p2p_reimbursements"
              ? await convergeP2pReimbursementsPage(db, options)
              : await convergeRefundsPage(db, options);
        report({
          counts: {
            changed:
              "booked" in converged
                ? converged.booked
                : converged.merged + converged.questionsOpened,
            skipped: converged.skipped,
          },
        });
        if (
          converged.skipped > 0 ||
          ("questionsLeft" in converged && converged.questionsLeft)
        ) {
          report({ outcome: "deferred" });
          sweep.incomplete = true;
          if (gated.success && !sweep.retry.includes(gated.data))
            sweep.retry = [...sweep.retry, gated.data];
        }
        const { next } = converged;
        return next
          ? {
              kind: "return",
              next: {
                ...cursor,
                financeAfter: next,
                incomplete: sweep.incomplete,
                retry: sweep.retry,
              },
            }
          : {
              kind: "continue",
              next: startPhase(nextPhase, cursor.deferredMail, sweep),
            };
      }
    }
  });
}

/**
 * Ask again once Mail import slots may have freed. The page fails, and so runs
 * again, when the queue does not take it: nothing else records what is owed.
 */
async function retryWhenSlotsFree(wake: "mail" | "repair"): Promise<void> {
  const queued = await enqueuePurchaseDiscovery(wake, {
    delaySeconds: MAIL_CAPACITY_RETRY_SECONDS,
  });
  if (!queued)
    throw new Error("Could not queue the Mail import capacity retry.");
}

/**
 * One page of a fresh mail wake: the newest-first pass alone, waiting a while
 * for a free Mail import slot. Every other phase is left to a full sweep.
 */
async function admitFreshMail(
  db: Database,
  cursor: DiscoveryCursor,
  claim: DirectPageClaim,
): Promise<
  Pick<DirectPageResult, "availableAt"> & {
    next: DiscoveryCursor | null;
    errors: readonly unknown[];
  }
> {
  const mail = await observeDatabasePhase(
    "purchase_discovery",
    "pending_emails",
    async (report) => {
      if (!gmailOAuthConfigured() || !(await hasEmailReadyForMailImport(db))) {
        report({ outcome: "skipped" });
        return null;
      }
      report({
        counts: { pages: 1, retries: cursor.capacityWaits > 0 ? 1 : 0 },
      });
      const mail = await importPendingEmails(db, {
        pending: cursor.pending,
        newestOnly: true,
        claim,
      });
      if (mail.errors.length) report({ outcome: "error" });
      else if (!mail.pending.done)
        report({ outcome: mail.capacityReached ? "waiting" : "deferred" });
      return mail;
    },
  );
  if (!mail) return { next: null, errors: [] };
  const { errors, pending } = mail;
  if (pending.done) return { next: null, errors };
  if (!mail.capacityReached)
    return { next: { ...cursor, pending, capacityWaits: 0 }, errors };
  if (cursor.capacityWaits >= MAX_MAIL_CAPACITY_WAITS) {
    await retryWhenSlotsFree("mail");
    return { next: null, errors };
  }
  return {
    next: { ...cursor, pending, capacityWaits: cursor.capacityWaits + 1 },
    availableAt: new Date(Date.now() + MAIL_CAPACITY_BACKOFF_MS),
    errors,
  };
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
): Promise<
  DirectPageResult & {
    /** The walk is over, but ready mail still waits for its own pass. */
    mailWaits?: boolean;
  }
> {
  let cursor = discoveryCursor.parse(raw ?? {});
  if (raw === null && cursor.sweepStartedAt === null) {
    const now = new Date();
    const existing = await readDiscoveryWatermark(db);
    const fullVerification =
      !existing ||
      now.getTime() - Date.parse(existing.lastFullVerificationAt) >=
        FULL_VERIFICATION_INTERVAL_MS;
    const retry = existing ? phasesToRetry(existing) : [];
    cursor = {
      ...cursor,
      sweepStartedAt: now.toISOString(),
      watermarkAt: fullVerification ? null : existing.lastSweepAt,
      fullVerification,
      // A build without `retry` that takes over this sweep keeps it owed.
      incomplete: retry.length > 0,
      retry,
    };
  }
  const sweep: SweepMetadata = {
    sweepStartedAt: cursor.sweepStartedAt,
    mailPassAt: cursor.mailPassAt ?? cursor.sweepStartedAt,
    watermarkAt: cursor.watermarkAt,
    fullVerification: cursor.fullVerification,
    incomplete: cursor.incomplete,
    retry: phasesToRetry(cursor),
    mailWanted: cursor.mailWanted,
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
  if (cursor.mailOnly) {
    const mail = await admitFreshMail(db, cursor, claim);
    errors.push(...mail.errors);
    return page(mail.next, mail.availableAt ?? undefined);
  }
  // Each page admits what was stored since the last newest-first pass, so
  // fresh mail never waits for the walk to end. A wake asks about older mail
  // too. Mail deferred for an order a live Run holds waits for the wake that
  // Run's end sends.
  const admitStoredMail = () =>
    observeDatabasePhase(
      "purchase_discovery",
      "admit_stored_mail",
      async (report) => {
        if (!gmailOAuthConfigured()) {
          sweep.mailWanted = false;
          report({ outcome: "skipped" });
          return;
        }
        if (!sweep.mailWanted && !sweep.mailPassAt) return;
        const since =
          sweep.mailWanted || !sweep.mailPassAt
            ? undefined
            : new Date(Date.parse(sweep.mailPassAt) - STORED_MAIL_OVERLAP_MS);
        try {
          if (!(await hasEmailReadyForMailImport(db, since))) {
            sweep.mailWanted = false;
            report({ outcome: "skipped" });
            return;
          }
          const startedAt = new Date().toISOString();
          report({ counts: { pages: 1 } });
          const mail = await importPendingEmails(db, {
            newestOnly: true,
            claim,
          });
          errors.push(...mail.errors);
          if (mail.errors.length) report({ outcome: "error" });
          else if (!mail.pending.done)
            report({ outcome: mail.capacityReached ? "waiting" : "deferred" });
          // Without a free slot or enough time, a later page tries again.
          sweep.mailWanted = !mail.pending.done;
          if (mail.pending.done) sweep.mailPassAt = startedAt;
          return mail;
        } catch (error) {
          // An extra pass never ends the sweep.
          errors.push(error);
          report({ outcome: "error" });
        }
      },
    );
  const waitForMailCapacity = (
    next: DiscoveryCursor,
    waits: number,
  ): StepOutcome => {
    if (waits < MAX_MAIL_CAPACITY_WAITS)
      return {
        kind: "return",
        next: { ...next, capacityWaits: waits + 1 },
        availableAt: new Date(Date.now() + MAIL_CAPACITY_BACKOFF_MS),
      };
    log.info("Mail import capacity stayed full; continuing convergence", {
      waits,
    });
    return { kind: "continue", next: startPhase("shipments", true, sweep) };
  };
  const admitSweepMail = async (
    position: DiscoveryCursor,
  ): Promise<StepOutcome> => {
    // A joined wake may point to mail ahead of the pending keyset. Serve it
    // before using that checkpoint, even on a phase-first continuation.
    if (
      position.phase === "pending_emails" &&
      position.pending?.afterId &&
      sweep.mailWanted
    ) {
      const fresh = await admitStoredMail();
      position = {
        ...position,
        mailWanted: sweep.mailWanted,
        mailPassAt: sweep.mailPassAt,
      };
      if (fresh?.capacityReached)
        return waitForMailCapacity(position, position.capacityWaits);
      if (
        (fresh && !fresh.pending.done) ||
        Date.now() >= claim.deadline.getTime()
      )
        return { kind: "return", next: position };
    }
    const mail = await observeDatabasePhase(
      "purchase_discovery",
      position.phase,
      async (report) => {
        if (!gmailOAuthConfigured()) {
          report({ outcome: "skipped" });
          return null;
        }
        report({
          counts: {
            pages: 1,
            retries: position.capacityWaits > 0 || position.retained ? 1 : 0,
          },
        });
        // A page draining pending mail can also start the retained scan.
        // Keep the combined repository call under its entry phase.
        const mail = await importPendingEmails(db, {
          pending: position.pending,
          after: position.emailAfter,
          resume: position.retained,
          learnSenders: true,
          claim,
        });
        if (mail.errors.length) report({ outcome: "error" });
        else if (mail.capacityReached) report({ outcome: "waiting" });
        else if (mail.resume || !mail.pending.done)
          report({ outcome: "deferred" });
        return mail;
      },
    );
    if (!mail) {
      log.info("Gmail discovery skipped: Google OAuth is not configured");
      return { kind: "continue", next: startPhase("shipments", false, sweep) };
    }
    errors.push(...mail.errors);
    const next: DiscoveryCursor = {
      ...startPhase(
        mail.pending.done ? "unsettled_emails" : "pending_emails",
        false,
        sweep,
      ),
      pending: mail.pending,
      emailAfter: mail.after,
      retained: mail.resume,
    };
    if (mail.capacityReached)
      return waitForMailCapacity(next, position.capacityWaits);
    if (mail.after || mail.resume || !mail.pending.done)
      return { kind: "return", next };
    return { kind: "continue", next: startPhase("shipments", false, sweep) };
  };
  let pageSteps = 0;
  for (;;) {
    await claim.renew();
    if (cursor.phase !== "pending_emails" && !cursor.phaseFirst) {
      await admitStoredMail();
      cursor = {
        ...cursor,
        mailPassAt: sweep.mailPassAt,
        mailWanted: sweep.mailWanted,
      };
      if (Date.now() >= claim.deadline.getTime())
        return page({ ...cursor, phaseFirst: true });
    }
    cursor = { ...cursor, phaseFirst: false };
    switch (cursor.phase) {
      case "pending_emails":
      case "unsettled_emails": {
        const outcome = await admitSweepMail(cursor);
        if (outcome.kind === "return")
          return page(outcome.next, outcome.availableAt);
        cursor = outcome.next;
        break;
      }
      case "shipments":
      case "shipment_deliveries":
      case "shop_orders":
      case "shipment_emails":
      case "photo_proposals":
      case "photo_duplicates":
      case "finance_duplicates":
      case "p2p_reimbursements":
      case "refunds": {
        const outcome = await runConvergencePhase(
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
        await observeDatabasePhase(
          "purchase_discovery",
          "browser_evidence",
          async (report) => {
            report({ counts: { pages: 1 } });
            await expireBrowserEvidenceApprovals(db);
          },
        );
        // The recheck stopped for want of a slot. It also covers mail tried
        // before, which no fresh mail wake looks at.
        if (cursor.deferredMail && gmailOAuthConfigured())
          await retryWhenSlotsFree("repair");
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
              incomplete: cursor.incomplete,
              retry: sweep.retry,
            },
            now,
          );
        }
        // Mail stored after this look sends its own wake, which the gate keeps.
        sweep.mailWanted ||= cursor.deferredMail;
        await admitStoredMail();
        return {
          ...page(null),
          ...(sweep.mailWanted ? { mailWaits: true } : {}),
        };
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
