import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import { runStatus } from "@cubby/schemas/run-fields";
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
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
  hasPrioritySenderRecheckCandidates,
  importPendingEmails,
  pendingAdmissionCursor,
  prioritySenderCursor,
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
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";
import { loadDuplicateTypeRegistry } from "~/server/entity-kernel/plugins";
import { sweepRegisteredDuplicatesPage } from "~/server/generic/duplicates/runner";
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
import {
  clearTargetedRepairHintsBefore,
  recordMorningSweepCatches,
} from "~/server/workflows/targeted-repair";

const log = createLogger("catch-up");
const ORPHAN_HOSTED_RUN_AGE_MS = 2 * 60_000;
const ORPHAN_HOSTED_RUN_LIMIT = 50;
/** Bounded grace window protecting a newly reconciled stranded Run from the 6h reaper. */
export const ORPHAN_RECOVERY_GRACE_MS = 30 * 60_000;
/** Lookback window for unfinished terminal mail_discovery handoffs. */
const UNFINISHED_DISCOVERY_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** Same ten-minute cap as before, with half the idle gap between waves. */
const MAIL_CAPACITY_BACKOFF_MS = 15_000;
const MAX_MAIL_CAPACITY_WAITS = 40;
/** When mail that found no free slot is looked at again without a settled Run. */
const MAIL_CAPACITY_RETRY_SECONDS = 30 * 60;
/** Minimum remaining budget before starting a heavy finance convergence pass in the same invocation. */
const HEAVY_PHASE_MIN_BUDGET_MS = 10_000;
/** Longest sibling chain one sweep links; the next sweep continues a longer one. */
const MAX_SHIPMENT_LINK_WALKS = 10;
/** Covers an Email whose transaction began before a pass and committed after. */
const STORED_MAIL_OVERLAP_MS = 2 * 60_000;

const futureProgressTimestampSql = (expr: SQL, nowIso: string): SQL => sql`(
  ${expr} IS NOT NULL
  AND pg_input_is_valid(${expr}, 'timestamp with time zone')
  AND (${expr})::timestamptz > ${nowIso}::timestamptz
)`;

const intentionallyWaitingRunSql = (nowIso: string): SQL => sql`(
  ${futureProgressTimestampSql(sql`${runTable.progress}->>'waitingUntil'`, nowIso)}
  OR ${futureProgressTimestampSql(sql`${runTable.progress}->'databaseRetry'->>'until'`, nowIso)}
  OR ${futureProgressTimestampSql(sql`${runTable.progress}->>'fundingWaitUntil'`, nowIso)}
  OR ${futureProgressTimestampSql(sql`${runTable.progress}->>'deferredUntil'`, nowIso)}
)`;

/** `updatedAt` at full precision: the staleness one recovery wake answers for. */
const updatedAtKeySql = sql<string>`to_char(${runTable.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A recovery wake was already sent for this exact stale `updatedAt`. */
const orphanRecoverySentSql = sql<boolean>`coalesce(
  ${runTable.progress}->>'orphanRecoveryForUpdatedAt' = ${updatedAtKeySql}
  AND ${runTable.progress}->>'orphanRecoveryGraceUntil' IS NOT NULL, false)`;

/** A successor Run took over this one's work. */
const supersededRunSql = sql<boolean>`EXISTS (
  SELECT 1 FROM "Run" later
  WHERE later."predecessorRunId" = ${runTable.id}
    AND ${notDeleted("later")}
)`;

/**
 * Whether the reaper may end this stale Run. A hosted Run orphan recovery can
 * revive must first have been sent a wake for this staleness and used up its
 * grace window: a failed or partial reconciliation leaves it for a later pass.
 * Recovery never wakes a retired or superseded Run, so none is owed one.
 */
export const orphanRecoverySpentSql = (nowIso: string): SQL => sql`(
  NOT ${futureProgressTimestampSql(sql`${runTable.progress}->>'deferredUntil'`, nowIso)}
  AND NOT ${futureProgressTimestampSql(sql`${runTable.progress}->>'orphanRecoveryGraceUntil'`, nowIso)}
  AND (
    ${notInArray(runTable.purpose, [...hostedRunStepPurposeSchema.options])}
    OR ${runTable.retiredAt} IS NOT NULL
    OR ${supersededRunSql}
    OR ${orphanRecoverySentSql}
  )
)`;

/**
 * Revive stranded hosted `running` Runs, eligible lost `mail_discovery_queued`
 * wakes, and unfinished terminal `mail_discovery` handoffs whose post-commit
 * `run_step` queue message was lost. Strictly excludes retired, deleted,
 * superseded, deliberately paused, recently active, and intentionally waiting
 * Runs. Records a bounded recovery grace window on each Run it wakes (rechecked
 * under lock, never faking `heartbeatAt` or `updatedAt`) so legacy stranded
 * Runs older than 6 hours get a real recovery attempt before maintenance
 * reaping.
 */
export async function reconcileOrphanedHostedRuns(
  db: Database,
  now = new Date(),
): Promise<number> {
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - ORPHAN_HOSTED_RUN_AGE_MS);
  const lookbackCutoff = new Date(
    now.getTime() - UNFINISHED_DISCOVERY_LOOKBACK_MS,
  );
  const inactive = and(
    lt(runTable.updatedAt, cutoff),
    or(isNull(runTable.heartbeatAt), lt(runTable.heartbeatAt, cutoff)),
  );
  const strandedRunning = and(
    eq(runTable.status, runStatus.enum.running),
    inArray(runTable.purpose, hostedRunStepPurposeSchema.options),
    inactive,
  );
  const lostQueuedDiscovery = and(
    eq(runTable.purpose, "mail_discovery"),
    eq(runTable.status, runStatus.enum.paused),
    eq(runTable.failureCode, MAIL_DISCOVERY_ADMISSION_WAIT),
    inactive,
  );
  const unfinishedDiscoveryHandoff = and(
    eq(runTable.purpose, "mail_discovery"),
    eq(runTable.status, runStatus.enum.completed),
    sql`${runTable.progress}->>'phase' = ${mailboxDiscoveryProgress.shape.phase.enum.completed}`,
    sql`coalesce((${runTable.progress}->>'hostedDiscoveryFinalizedAttempt')::int, 0) <> coalesce((${runTable.progress}->>'attempt')::int, 1)`,
    lt(runTable.updatedAt, cutoff),
    or(isNull(runTable.endedAt), lt(runTable.endedAt, cutoff)),
    gte(
      sql`coalesce(${runTable.endedAt}, ${runTable.updatedAt})`,
      lookbackCutoff,
    ),
  );

  // A `running` Run gets one wake per staleness; if that fails it is left for
  // the reaper. Other handoffs are never reaped, so they are retried once per
  // grace window. Both are filtered here, before the limit, so Runs already
  // sent a wake never crowd out newer orphans.
  const awaitingRecovery = sql`(${orphanRecoverySentSql} AND (
    ${eq(runTable.status, runStatus.enum.running)}
    OR ${futureProgressTimestampSql(sql`${runTable.progress}->>'orphanRecoveryGraceUntil'`, nowIso)}
  ))`;

  // Revive live stranded `running` Runs and queued discoveries before catching
  // up historical `completed` handoffs so completed backlogs never starve
  // active orphans.
  const recoveryPrioritySql = sql<number>`CASE
    WHEN ${runTable.status} = ${runStatus.enum.running} THEN 0
    WHEN ${runTable.status} = ${runStatus.enum.paused} THEN 1
    ELSE 2
  END`;

  const candidates = await repositoryQueries(db)
    .select({
      id: runTable.id,
      purpose: runTable.purpose,
      status: runTable.status,
      updatedAtKey: updatedAtKeySql,
    })
    .from(runTable)
    .where(
      and(
        notDeleted(runTable),
        isNull(runTable.retiredAt),
        sql`NOT ${supersededRunSql}`,
        sql`NOT ${awaitingRecovery}`,
        sql`NOT ${intentionallyWaitingRunSql(nowIso)}`,
        or(strandedRunning, lostQueuedDiscovery, unfinishedDiscoveryHandoff),
      ),
    )
    .orderBy(asc(recoveryPrioritySql), asc(runTable.updatedAt))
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
      if (!enqueued) continue;
      revived += 1;

      const graceUntilIso = new Date(
        now.getTime() + ORPHAN_RECOVERY_GRACE_MS,
      ).toISOString();
      await withTransactionDatabase(db, async (tx) => {
        const [locked] = await getDb(tx)
          .select({
            id: runTable.id,
            status: runTable.status,
            deletedAt: runTable.deletedAt,
            retiredAt: runTable.retiredAt,
            heartbeatAt: runTable.heartbeatAt,
            updatedAtKey: updatedAtKeySql,
          })
          .from(runTable)
          .where(eq(runTable.id, row.id))
          .for("no key update");
        if (
          !locked ||
          locked.deletedAt ||
          locked.retiredAt ||
          locked.status !== row.status ||
          locked.updatedAtKey !== row.updatedAtKey ||
          (locked.heartbeatAt !== null &&
            row.status !== runStatus.enum.completed &&
            locked.heartbeatAt >= cutoff)
        ) {
          return;
        }
        // Raw SQL update preserves `updatedAt` and `heartbeatAt` verbatim so
        // orphan recovery never fakes a successful heartbeat.
        await getDb(tx).execute(sql`
          UPDATE "Run"
          SET progress = coalesce(progress, '{}'::jsonb) || ${JSON.stringify({
            orphanRecoveryAttemptedAt: nowIso,
            orphanRecoveryForUpdatedAt: row.updatedAtKey,
            orphanRecoveryGraceUntil: graceUntilIso,
          })}::jsonb
          WHERE id = ${row.id}::uuid
        `);
      });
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
  "likely_duplicates",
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
  photoAfter: z.string().max(256).nullable().default(null),
  deliveredMailAfter: z
    .object({
      emailId: z.uuid(),
      purchaseId: z.uuid(),
    })
    .nullable()
    .default(null),
  financeAfter: z.string().max(256).nullable().default(null),
  likelyDuplicatesAfter: z
    .object({
      entity: z.string().min(1),
      afterId: z.uuid().nullable(),
      budgetWarned: z.boolean().default(false),
    })
    .nullable()
    .default(null),
  /** Whether this walk of unlinked Shipments linked one, and the walks before it. */
  shipmentLinked: z.boolean().default(false),
  shipmentWalks: z.number().int().nonnegative().default(0),
  pending: pendingAdmissionCursor.nullable().default(null),
  /** One confirmed-sender pass, whichever mail pass runs it, in any phase. */
  prioritySenders: prioritySenderCursor.nullable().default(null),
  emailAfter: z.uuid().nullable().default(null),
  retained: retainedAdmissionCursor.nullable().default(null),
  capacityWaits: z.number().int().nonnegative().default(0),
  deferredMail: z.boolean().default(false),
  sweepStartedAt: z.string().nullable().default(null),
  /** When the last newest-first pass over stored mail began. */
  mailPassAt: z.string().nullable().default(null),
  /** Looking for stored mail used up the last page. */
  phaseFirst: z.boolean().default(false),
  /** Run the newest-first mail pass alone, then stop. */
  mailOnly: z.boolean().default(false),
  /** Mail of any age may be ready, such as after a Mail import slot freed up. */
  mailWanted: z.boolean().default(false),
  /** Whether this full walk is the scheduled daily morning pass (records morning misses). */
  scheduledMorning: z.boolean().default(false),
  /** Actionable changes found during this full pass, by phase (for morning-miss tracking). */
  morningCatches: z
    .record(z.string(), z.number().int().nonnegative())
    .default({}),
});

type DiscoveryCursor = z.infer<typeof discoveryCursor>;

const startPhase = (
  phase: DiscoveryCursor["phase"],
  deferredMail = false,
  sweep?: SweepMetadata,
): DiscoveryCursor => ({
  phase,
  after: null,
  photoAfter: null,
  deliveredMailAfter: null,
  financeAfter: null,
  likelyDuplicatesAfter: null,
  shipmentLinked: false,
  shipmentWalks: 0,
  pending: null,
  prioritySenders: sweep?.prioritySenders ?? null,
  emailAfter: null,
  retained: null,
  capacityWaits: 0,
  deferredMail,
  sweepStartedAt: sweep?.sweepStartedAt ?? null,
  mailPassAt: sweep?.mailPassAt ?? null,
  phaseFirst: false,
  mailOnly: false,
  mailWanted: sweep?.mailWanted ?? false,
  scheduledMorning: sweep?.scheduledMorning ?? false,
  morningCatches: sweep?.morningCatches ?? {},
});

type SweepMetadata = Pick<
  DiscoveryCursor,
  | "sweepStartedAt"
  | "mailPassAt"
  | "mailWanted"
  | "prioritySenders"
  | "scheduledMorning"
  | "morningCatches"
>;

type ConvergencePhase =
  | "shipments"
  | "shipment_deliveries"
  | "shop_orders"
  | "shipment_emails"
  | "photo_proposals"
  | "photo_duplicates"
  | "finance_duplicates"
  | "p2p_reimbursements"
  | "refunds"
  | "likely_duplicates";

type StepOutcome =
  | { kind: "continue"; next: DiscoveryCursor }
  | { kind: "return"; next: DiscoveryCursor | null; availableAt?: Date };

type ConvergenceOutcome = {
  kind: "continue" | "return";
  next: DiscoveryCursor;
};

async function runConvergencePhase(
  db: Database,
  phase: ConvergencePhase,
  cursor: DiscoveryCursor,
  sweep: SweepMetadata,
  claim: DirectPageClaim,
  pageSteps: number,
): Promise<ConvergenceOutcome> {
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
      refunds: "likely_duplicates",
      likely_duplicates: "browser_evidence",
    };
    const nextPhase = nextPhaseMap[phase];
    if (
      (phase === "finance_duplicates" ||
        phase === "p2p_reimbursements" ||
        phase === "refunds") &&
      pageSteps > 0 &&
      claim.deadline.getTime() - Date.now() < HEAVY_PHASE_MIN_BUDGET_MS
    ) {
      report({ outcome: "deferred" });
      return { kind: "return", next: cursor };
    }
    report({ counts: { pages: 1 } });
    const continueAfter = (after: string | null): ConvergenceOutcome =>
      after
        ? {
            kind: "return",
            next: { ...startPhase(phase, cursor.deferredMail, sweep), after },
          }
        : {
            kind: "continue",
            next: startPhase(nextPhase, cursor.deferredMail, sweep),
          };
    const recordCatch = (count: number) => {
      if (count > 0) {
        sweep.morningCatches = {
          ...sweep.morningCatches,
          [phase]: (sweep.morningCatches[phase] ?? 0) + count,
        };
      }
    };
    switch (phase) {
      case "shipments": {
        const page = await convergeShipmentsPage(
          db,
          cursor.after ? parseEntityId("shipment", cursor.after) : null,
        );
        if (page.linked) recordCatch(1);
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
        const afterShipment = cursor.after
          ? parseEntityId("shipment", cursor.after)
          : null;
        const after = await convergeShipmentDeliveriesPage(
          db,
          cursor.deliveredMailAfter
            ? {
                afterShipment,
                afterMail: {
                  emailId: parseEntityId(
                    "email",
                    cursor.deliveredMailAfter.emailId,
                  ),
                  purchaseId: parseEntityId(
                    "purchase",
                    cursor.deliveredMailAfter.purchaseId,
                  ),
                },
              }
            : afterShipment,
        );
        if (after && typeof after === "object") {
          return {
            kind: "return",
            next: {
              ...cursor,
              morningCatches: sweep.morningCatches,
              after: after.afterShipment,
              deliveredMailAfter: after.afterMail,
            },
          };
        }
        return continueAfter(after);
      }
      case "shop_orders": {
        const after = await relinkUnlinkedShopOrdersPage(
          db,
          cursor.after ? parseEntityId("shopOrder", cursor.after) : null,
          claim,
          { onLinked: recordCatch },
        );
        return continueAfter(after);
      }
      case "shipment_emails": {
        const page = await dirtyUnsettledEmailsForLinkedShipmentsPage(
          db,
          cursor.after ? parseEntityId("email", cursor.after) : null,
        );
        report({ counts: { candidates: page.emailIds.length } });
        if (page.emailIds.length > 0) {
          recordCatch(page.emailIds.length);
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
        const converged = await convergePhotoPurchaseDuplicatesPage(db, {
          after: cursor.photoAfter,
        });
        const photoChanged = converged.merged + converged.questionsOpened;
        recordCatch(photoChanged);
        report({
          counts: {
            candidates: converged.scanned,
            changed: photoChanged,
            skipped: converged.skippedBlocked + converged.skippedDistinct,
          },
        });
        if (converged.skippedBlocked > 0) report({ outcome: "deferred" });
        return converged.nextAfter
          ? {
              kind: "return",
              next: {
                ...cursor,
                morningCatches: sweep.morningCatches,
                photoAfter: converged.nextAfter,
              },
            }
          : continueAfter(null);
      }
      case "finance_duplicates":
      case "p2p_reimbursements":
      case "refunds": {
        const options = { claim, after: cursor.financeAfter };
        const converged =
          phase === "finance_duplicates"
            ? await convergeFinanceDuplicatesPage(db, options)
            : phase === "p2p_reimbursements"
              ? await convergeP2pReimbursementsPage(db, options)
              : await convergeRefundsPage(db, options);
        const financeChanged =
          "booked" in converged
            ? converged.booked
            : converged.merged + converged.questionsOpened;
        recordCatch(financeChanged);
        report({
          counts: {
            changed: financeChanged,
            skipped: converged.skipped,
          },
        });
        if (
          converged.skipped > 0 ||
          ("questionsLeft" in converged && converged.questionsLeft)
        )
          report({ outcome: "deferred" });
        const { next } = converged;
        return next
          ? {
              kind: "return",
              next: {
                ...cursor,
                morningCatches: sweep.morningCatches,
                financeAfter: next,
              },
            }
          : {
              kind: "continue",
              next: startPhase(nextPhase, cursor.deferredMail, sweep),
            };
      }
      case "likely_duplicates": {
        const registry = await loadDuplicateTypeRegistry();
        const swept = await sweepRegisteredDuplicatesPage(db, registry, {
          cursor: cursor.likelyDuplicatesAfter,
        });
        if (swept.page) {
          const dupChanged =
            swept.page.opened +
            swept.page.reopened +
            swept.page.updated +
            swept.page.closed;
          recordCatch(dupChanged);
          report({
            counts: {
              candidates: swept.page.scannedCandidates,
              changed: dupChanged,
              unchanged: swept.page.unchanged,
              skipped: swept.page.suppressedByBudget,
            },
          });
          if (swept.page.budgetHit) report({ outcome: "deferred" });
        } else {
          report({ outcome: "skipped" });
        }
        return swept.nextCursor
          ? {
              kind: "return",
              next: {
                ...cursor,
                morningCatches: sweep.morningCatches,
                likelyDuplicatesAfter: swept.nextCursor,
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

/** Whether the front of the Mail import queue has an Email to admit. */
const hasFrontOfQueueMail = async (db: Database, since?: Date) =>
  (await hasEmailReadyForMailImport(db, since)) ||
  (await hasPrioritySenderRecheckCandidates(db, since));

/** Whether a page emptied the front of the Mail import queue. */
const frontOfQueueDone = (
  mail: Awaited<ReturnType<typeof importPendingEmails>>,
) => mail.pending.done && mail.prioritySenders.done;

/**
 * One page of a fresh mail wake: the front of the queue alone (newest Emails,
 * then those a confirmed sender unblocks), waiting a while for a free Mail
 * import slot. Every other phase is left to a full sweep.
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
      if (!gmailOAuthConfigured() || !(await hasFrontOfQueueMail(db))) {
        report({ outcome: "skipped" });
        return null;
      }
      report({
        counts: { pages: 1, retries: cursor.capacityWaits > 0 ? 1 : 0 },
      });
      const mail = await importPendingEmails(db, {
        pending: cursor.pending,
        prioritySenders: cursor.prioritySenders,
        newestOnly: true,
        claim,
      });
      if (mail.errors.length) report({ outcome: "error" });
      else if (!frontOfQueueDone(mail))
        report({ outcome: mail.capacityReached ? "waiting" : "deferred" });
      return mail;
    },
  );
  if (!mail) return { next: null, errors: [] };
  const { errors, pending, prioritySenders } = mail;
  if (frontOfQueueDone(mail)) return { next: null, errors };
  if (!mail.capacityReached)
    return {
      next: { ...cursor, pending, prioritySenders, capacityWaits: 0 },
      errors,
    };
  if (cursor.capacityWaits >= MAX_MAIL_CAPACITY_WAITS) {
    await retryWhenSlotsFree("mail");
    return { next: null, errors };
  }
  return {
    next: {
      ...cursor,
      pending,
      prioritySenders,
      capacityWaits: cursor.capacityWaits + 1,
    },
    availableAt: new Date(Date.now() + MAIL_CAPACITY_BACKOFF_MS),
    errors,
  };
}

/**
 * Mail import admission first (newest `pending` Emails, then the unsettled
 * recheck sweep), then every domain convergence pass. Each pass advances
 * over its records even when a page is ineligible. The domain convergence
 * passes run without Gmail; only mail import needs it.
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
  if (raw === null)
    cursor = { ...cursor, sweepStartedAt: new Date().toISOString() };
  const sweep: SweepMetadata = {
    sweepStartedAt: cursor.sweepStartedAt,
    mailPassAt: cursor.mailPassAt ?? cursor.sweepStartedAt,
    mailWanted: cursor.mailWanted,
    prioritySenders: cursor.prioritySenders,
    scheduledMorning: cursor.scheduledMorning,
    morningCatches: { ...cursor.morningCatches },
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
          if (!(await hasFrontOfQueueMail(db, since))) {
            sweep.mailWanted = false;
            report({ outcome: "skipped" });
            return;
          }
          const startedAt = new Date().toISOString();
          report({ counts: { pages: 1 } });
          const mail = await importPendingEmails(db, {
            // New mail starts a finished pass over; an unfinished one goes on.
            prioritySenders: sweep.prioritySenders?.done
              ? null
              : sweep.prioritySenders,
            newestOnly: true,
            claim,
          });
          sweep.prioritySenders = mail.prioritySenders;
          errors.push(...mail.errors);
          if (mail.errors.length) report({ outcome: "error" });
          else if (!frontOfQueueDone(mail))
            report({ outcome: mail.capacityReached ? "waiting" : "deferred" });
          // Without a free slot or enough time, a later page tries again.
          sweep.mailWanted = !frontOfQueueDone(mail);
          if (!sweep.mailWanted) sweep.mailPassAt = startedAt;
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
      position = { ...position, ...sweep };
      if (fresh?.capacityReached)
        return waitForMailCapacity(position, position.capacityWaits);
      if (
        (fresh && !frontOfQueueDone(fresh)) ||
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
          prioritySenders: position.prioritySenders,
          after: position.emailAfter,
          resume: position.retained,
          learnSenders: true,
          claim,
        });
        if (mail.errors.length) report({ outcome: "error" });
        else if (mail.capacityReached) report({ outcome: "waiting" });
        else if (mail.resume || !frontOfQueueDone(mail))
          report({ outcome: "deferred" });
        return mail;
      },
    );
    if (!mail) {
      log.info("Gmail discovery skipped: Google OAuth is not configured");
      return { kind: "continue", next: startPhase("shipments", false, sweep) };
    }
    errors.push(...mail.errors);
    sweep.prioritySenders = mail.prioritySenders;
    const unsettledAdmitted = mail.unsettledAdmitted ?? 0;
    if (unsettledAdmitted > 0) {
      sweep.morningCatches = {
        ...sweep.morningCatches,
        unsettled_emails:
          (sweep.morningCatches.unsettled_emails ?? 0) + unsettledAdmitted,
      };
    }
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
    if (!mail.sweepDone) return { kind: "return", next };
    // Confirmed senders the sweep's last page had no time for stay owed to the
    // mail pass each later page starts with, so they never restart the walk.
    if (!mail.prioritySenders.done) sweep.mailWanted = true;
    return { kind: "continue", next: startPhase("shipments", false, sweep) };
  };
  let pageSteps = 0;
  for (;;) {
    await claim.renew();
    if (cursor.phase !== "pending_emails" && !cursor.phaseFirst) {
      await admitStoredMail();
      cursor = { ...cursor, ...sweep };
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
      case "refunds":
      case "likely_duplicates": {
        const outcome = await runConvergencePhase(
          db,
          cursor.phase,
          cursor,
          sweep,
          claim,
          pageSteps,
        );
        if (outcome.kind === "return") return page(outcome.next);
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
            if (sweep.scheduledMorning) {
              await recordMorningSweepCatches(db, sweep.morningCatches).catch(
                (error: unknown) => {
                  log.warn("morning_sweep_catches_record_failed", { error });
                },
              );
            }
            await clearTargetedRepairHintsBefore(
              db,
              sweep.sweepStartedAt,
            ).catch((error: unknown) => {
              log.warn("targeted_repair_clear_after_sweep_failed", { error });
            });
          },
        );
        // The recheck stopped for want of a slot. It also covers mail tried
        // before, which no fresh mail wake looks at.
        if (cursor.deferredMail && gmailOAuthConfigured())
          await retryWhenSlotsFree("repair");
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
 * Bounded stale-Run expiry page for maintenance's `runs` step.
 * Exempts Runs currently inside an active orphan recovery grace window.
 */
export async function expireStaleRunsPageForMaintenance(
  db: Database,
  now = new Date(),
  options: { after?: { updatedAt: string; id: string } | null } = {},
) {
  const nowIso = now.toISOString();
  const graced = await repositoryQueries(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(
      and(
        eq(runTable.status, runStatus.enum.running),
        notDeleted(runTable),
        isNull(runTable.retiredAt),
        futureProgressTimestampSql(
          sql`${runTable.progress}->>'orphanRecoveryGraceUntil'`,
          nowIso,
        ),
      ),
    );
  return expireStaleRunsPage(db, now, {
    exempt: graced.map((row) => row.id),
    after: options.after,
  });
}
