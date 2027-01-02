import {
  MAIL_IMPORT_GAP_EXECUTOR,
  MAIL_IMPORT_GAP_OUTCOME,
  mailImportGapCategory,
  type MailRunOutcomeCounts,
} from "@cubby/schemas/email-fields";
import {
  runEntityId,
  type EntityId,
  type EntityRef,
  type RunId,
} from "@cubby/schemas/identifiers";
import type { RunTargetDeviceWorkState } from "@cubby/schemas/photo-import-run";
import {
  runPurpose,
  runTargetOutcomeReceipt,
  type RunTargetOutcomeReceipt,
} from "@cubby/schemas/run-fields";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { currentRepairTarget } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { importReviewHistory as runFinding } from "~/domains/run/server/repo/import-review-read";
import { aiCostSummarySql } from "~/server/ai/repo/ai-usage";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import { getDb, withTransaction, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  aiUsage,
  auditLog,
  browserRepairProposal,
  run as runTable,
  photoRunImage,
  runOperation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/**
 * Bounded Run summary query joined with vendor labels and `AiUsage` aggregates.
 * Selects and bounds target Run rows in a CTE before aggregating `AiUsage` so
 * `AiUsage_run_idx` only reads rows for the returned runs.
 */
export function selectRunSummariesWithUsage<TExtra extends Record<string, SQL>>(
  db: Database,
  options: {
    cteName: string;
    where: SQL | undefined;
    limit?: number;
    tieBreakById?: boolean;
    extraSelect: TExtra;
  },
) {
  const client = getDb(db);
  const innerOrder = options.tieBreakById
    ? [desc(runTable.startedAt), desc(runTable.id)]
    : [desc(runTable.startedAt)];
  const base = client
    .select({
      id: runTable.id,
      shortcode: runTable.shortcode,
      vendorAccountId: runTable.vendorAccountId,
      trigger: runTable.trigger,
      purpose: runTable.purpose,
      status: runTable.status,
      startedAt: runTable.startedAt,
      endedAt: runTable.endedAt,
      ordersSeen: runTable.ordersSeen,
      imported: runTable.imported,
      updated: runTable.updated,
      skipped: runTable.skipped,
      failureCode: runTable.failureCode,
    })
    .from(runTable)
    .where(options.where)
    .orderBy(...innerOrder);
  const targetRuns = client
    .$with(options.cteName)
    .as(options.limit !== undefined ? base.limit(options.limit) : base);
  const outerOrder = options.tieBreakById
    ? [desc(targetRuns.startedAt), desc(targetRuns.id)]
    : [desc(targetRuns.startedAt)];

  return client
    .with(targetRuns)
    .select({
      id: targetRuns.id,
      publicId: targetRuns.shortcode,
      vendorAccountLabel: sql<string | null>`${vendorAccountLabelSql}`,
      vendorName: vendor.name,
      trigger: targetRuns.trigger,
      purpose: targetRuns.purpose,
      status: targetRuns.status,
      startedAt: targetRuns.startedAt,
      endedAt: targetRuns.endedAt,
      ordersSeen: targetRuns.ordersSeen,
      imported: targetRuns.imported,
      updated: targetRuns.updated,
      skipped: targetRuns.skipped,
      failureCode: targetRuns.failureCode,
      ...options.extraSelect,
    })
    .from(targetRuns)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, targetRuns.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .leftJoin(
      vendor,
      and(eq(vendor.id, vendorAccount.vendorId), notDeleted(vendor)),
    )
    .leftJoin(aiUsage, eq(aiUsage.runId, targetRuns.id))
    .groupBy(
      targetRuns.id,
      targetRuns.shortcode,
      targetRuns.vendorAccountId,
      targetRuns.trigger,
      targetRuns.purpose,
      targetRuns.status,
      targetRuns.startedAt,
      targetRuns.endedAt,
      targetRuns.ordersSeen,
      targetRuns.imported,
      targetRuns.updated,
      targetRuns.skipped,
      targetRuns.failureCode,
      vendorAccount.id,
      vendor.name,
    )
    .orderBy(...outerOrder);
}

/**
 * Run summaries for one household party, newest first, with their AI spend.
 * `where` narrows to the runs that concern one target; `undefined` lists the
 * party's 20 most recent runs.
 */
function runSummaryQuery(
  db: Database,
  ledgerPartyId: EntityId<"ledgerParty">,
  where: SQL | undefined,
) {
  return selectRunSummariesWithUsage(db, {
    cteName: "target_runs",
    where: and(eq(runTable.ledgerPartyId, ledgerPartyId), where),
    limit: where ? undefined : 20,
    extraSelect: aiCostSummarySql(),
  });
}

type RunTargetOutcome = Pick<
  typeof runOperation.$inferSelect,
  "id" | "runId" | "operationId"
> &
  RunTargetOutcomeReceipt["target"];

/** Immutable migrated outcomes retain no-op attribution after targets retire. */
export async function listRunTargetOutcomes(
  db: Database | DrizzleClient | DrizzleTransaction,
  runIds: readonly RunId[],
  subject?: EntityRef,
): Promise<RunTargetOutcome[]> {
  if (!runIds.length) return [];
  const client = "select" in db ? db : unwrapDb(db);
  const receipts = await client
    .select({
      id: runOperation.id,
      runId: runOperation.runId,
      operationId: runOperation.operationId,
      result: runOperation.result,
    })
    .from(runOperation)
    .where(
      and(
        inArray(runOperation.runId, [...runIds]),
        eq(runOperation.kind, "target_outcome"),
        eq(runOperation.state, "completed"),
        subject
          ? sql`${runOperation.targetEntityKind} = ${subject.entity} AND ${runOperation.targetEntityId} = ${subject.id}::uuid`
          : undefined,
      ),
    )
    .orderBy(asc(runOperation.startedAt), asc(runOperation.id));
  return receipts.map(({ result, ...receipt }) => ({
    ...receipt,
    ...runTargetOutcomeReceipt.parse(result).target,
  }));
}

/**
 * Look up each source by subject before filtering Runs by party. A browser
 * investigation can leave only a proposal, even when it found no changes.
 */
const runSubjectHistory = (subject: EntityRef<"purchase" | "product">) =>
  sql`${runTable.id} IN (
    SELECT ${auditLog.runId} FROM ${auditLog}
    WHERE ${auditLog.entityKind} = ${subject.entity} AND ${auditLog.entityId} = ${subject.id}
    UNION
    SELECT ${runFinding.runId} FROM ${runFinding}
    WHERE ${runFinding.entityKind} = ${subject.entity} AND ${runFinding.entityId} = ${subject.id}
    UNION
    SELECT ${browserRepairProposal.runId} FROM ${browserRepairProposal}
    JOIN ${runTable} ON ${runTable.id} = ${browserRepairProposal.runId}
    WHERE ${subject.entity === "purchase" ? browserRepairProposal.purchaseId : browserRepairProposal.productId} = ${subject.id}::uuid
      AND ${runTable.purpose} = ${runPurpose.enum.purchase_repair}
      AND ${runTable.input}->>${subject.entity === "purchase" ? "purchaseId" : "productId"} = ${subject.id}
      AND ${runTable.ledgerPartyId} = ${browserRepairProposal.ledgerPartyId}
      AND ${runTable.actorUserId} = ${browserRepairProposal.userId}
      AND ${runTable.dispatchEventId} = ${browserRepairProposal.generation}
      AND ${runTable.retiredAt} IS NULL AND ${runTable.deletedAt} IS NULL
      AND ${currentRepairTarget()}
    UNION
    SELECT ${runOperation.runId} FROM ${runOperation}
    WHERE ${runOperation.kind} = ${"target_outcome"} AND ${runOperation.state} = ${"completed"}
      AND ${runOperation.targetEntityKind} = ${subject.entity}
      AND ${runOperation.targetEntityId} = ${subject.id}::uuid
  )`;

export function listRuns(
  db: Database,
  ledgerPartyId: EntityId<"ledgerParty">,
  subject?: EntityRef<"purchase" | "product">,
) {
  return runSummaryQuery(
    db,
    ledgerPartyId,
    subject ? runSubjectHistory(subject) : undefined,
  );
}

/**
 * Device work is reported per image. A merged image may have multiple
 * memberships in one Run, each retaining its own attempt history.
 */
export async function reportRunTargetDeviceWork(
  db: Database,
  input: {
    run: string;
    image: string;
    state: RunTargetDeviceWorkState;
    error?: string;
  },
): Promise<{ recorded: boolean }> {
  const runId = await resolveOrThrow(db, "run", input.run);
  const imageId = await resolveOrThrow(db, "image", input.image);
  return withTransaction(db, async (tx) => {
    const [run] = await tx
      .select({
        status: runTable.status,
        retiredAt: runTable.retiredAt,
      })
      .from(runTable)
      .where(and(eq(runTable.id, runId), notDeleted(runTable)))
      .for("no key update");
    if (
      !run ||
      run.retiredAt ||
      (run.status !== "needs_review" && runStatusEnded(run.status))
    )
      return { recorded: false };
    const targets = await tx
      .select({
        id: photoRunImage.id,
        deviceWorkState: photoRunImage.deviceWorkState,
      })
      .from(photoRunImage)
      .where(
        and(eq(photoRunImage.runId, runId), eq(photoRunImage.imageId, imageId)),
      )
      .orderBy(asc(photoRunImage.id))
      .for("update");
    if (!targets.length)
      throw new Error("This run has no photo target for that image.");
    const changedIds = targets
      .filter(
        (target) =>
          target.deviceWorkState !== "completed" &&
          target.deviceWorkState !== input.state,
      )
      .map((target) => target.id);
    if (!changedIds.length) return { recorded: true };
    const now = new Date();
    await tx
      .update(photoRunImage)
      .set({
        deviceWorkState: input.state,
        deviceWorkError:
          input.state === "failed" ? (input.error ?? null) : null,
        deviceWorkAttempts:
          input.state === "failed"
            ? sql`${photoRunImage.deviceWorkAttempts} + 1`
            : undefined,
        deviceWorkUpdatedAt: now,
        updatedAt: now,
      })
      .where(inArray(photoRunImage.id, changedIds));
    return { recorded: true };
  });
}

const mailOutcomeRow = z.object({
  runId: z.string(),
  emailId: z.string(),
  judgment: mailImportOutcome,
});

/** Each admitted Email's newest outcome in each of these Mail import Runs. */
async function readNewestMailOutcomes(
  db: Database | DrizzleClient | DrizzleTransaction,
  runIds: readonly string[],
) {
  if (!runIds.length) return [];
  const client = "select" in db ? db : unwrapDb(db);
  const rows = await client
    .selectDistinctOn([runOperation.runId, runOperation.targetEntityId], {
      runId: runOperation.runId,
      emailId: sql<string>`${runOperation.targetEntityId}::text`,
      judgment: sql<unknown>`${runOperation.result} #> '{mailOutcome,judgment}'`,
    })
    .from(runOperation)
    .where(
      and(
        inArray(
          runOperation.runId,
          runIds.map((id) => runEntityId.parse(id)),
        ),
        eq(runOperation.kind, "target_outcome"),
        eq(runOperation.state, "completed"),
        eq(runOperation.hasMailOutcome, true),
        sql`${runOperation.targetEntityId} IS NOT NULL`,
      ),
    )
    .orderBy(
      runOperation.runId,
      runOperation.targetEntityId,
      desc(runOperation.completedAt),
      desc(runOperation.id),
    );
  return z.array(mailOutcomeRow).parse(rows);
}

export const emptyMailRunOutcomeCounts = (): MailRunOutcomeCounts => ({
  imported: 0,
  linked: 0,
  unrelated: 0,
  waiting: 0,
  needsResearch: 0,
  needsMember: 0,
});

const UNRESOLVED_COUNT = {
  waiting: "waiting",
  needs_research: "needsResearch",
  needs_member: "needsMember",
} as const satisfies Record<
  (typeof MAIL_IMPORT_GAP_OUTCOME)[keyof typeof MAIL_IMPORT_GAP_OUTCOME],
  keyof MailRunOutcomeCounts
>;

/** Per-outcome Email counts of Mail import Runs, from their target outcomes. */
export async function readMailRunOutcomeCounts(
  db: Database | DrizzleClient | DrizzleTransaction,
  runIds: readonly string[],
): Promise<Map<string, MailRunOutcomeCounts>> {
  const counts = new Map<string, MailRunOutcomeCounts>();
  for (const { runId, judgment } of await readNewestMailOutcomes(db, runIds)) {
    const current = counts.get(runId) ?? emptyMailRunOutcomeCounts();
    const key =
      judgment.kind === "unresolved"
        ? UNRESOLVED_COUNT[
            MAIL_IMPORT_GAP_OUTCOME[MAIL_IMPORT_GAP_EXECUTOR[judgment.category]]
          ]
        : judgment.kind;
    current[key] += 1;
    counts.set(runId, current);
  }
  return counts;
}

/** The gap category of each Email a Mail import Run left unresolved, by Email id. */
export async function readMailRunGapCategories(
  db: Database | DrizzleClient | DrizzleTransaction,
  runId: RunId,
): Promise<Map<string, z.infer<typeof mailImportGapCategory>>> {
  return new Map(
    (await readNewestMailOutcomes(db, [runId])).flatMap(
      ({ emailId, judgment }) =>
        judgment.kind === "unresolved"
          ? [[emailId, judgment.category] as const]
          : [],
    ),
  );
}
