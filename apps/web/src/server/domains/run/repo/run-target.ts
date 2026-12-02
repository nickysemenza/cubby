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
  runTargetOutcomeReceipt,
  type RunTargetOutcomeReceipt,
} from "@cubby/schemas/run-fields";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { aiCostSummarySql } from "~/server/ai/repo/ai-usage";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import { getDb, withTransaction, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  aiUsage,
  auditLog,
  run as runTable,
  photoRunImage,
  runFinding,
  runOperation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import type { RunTargetPage } from "~/server/domains/run/repo/purpose-lifecycle";
import {
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Resolve the public Purchase id a Run's AuditLog rows name. */
export async function resolvePurchaseImportTarget(
  db: Database | DrizzleTransaction,
  purchaseShortcode: string,
) {
  return resolveLiveShortcode(db, purchaseShortcode, "purchase");
}

/** Resolve the public Product id used by a targeted enrichment run. */
export async function resolveProductImportTarget(
  db: Database | DrizzleTransaction,
  productShortcode: string,
) {
  return resolveLiveShortcode(db, productShortcode, "product");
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
  page?: { size: number; after?: { at: string; id: string } },
) {
  const eligible = and(
    eq(runTable.ledgerPartyId, ledgerPartyId),
    notDeleted(runTable),
    where,
    page?.after
      ? sql`(${runTable.startedAt},${runTable.id}) < (${page.after.at}::timestamp,${page.after.id}::uuid)`
      : undefined,
  );
  const order = [desc(runTable.startedAt), desc(runTable.id)];
  const selected = getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eligible)
    .orderBy(...order)
    .limit(page?.size ?? 20);
  const bounded = page || !where;
  const query = getDb(db)
    .select({
      id: runTable.id,
      publicId: runTable.shortcode,
      seekAt: sql<string>`${runTable.startedAt}::text`,
      vendorAccountLabel: sql<string | null>`${vendorAccountLabelSql}`,
      vendorName: vendor.name,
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
      ...aiCostSummarySql(),
    })
    .from(runTable)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, runTable.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .leftJoin(
      vendor,
      and(eq(vendor.id, vendorAccount.vendorId), notDeleted(vendor)),
    )
    .leftJoin(aiUsage, and(eq(aiUsage.runId, runTable.id)))
    .where(bounded ? inArray(runTable.id, selected) : eligible)
    .groupBy(runTable.id, vendorAccount.id, vendor.name)
    .orderBy(...order);

  return query;
}

export type RunTargetOutcome = Pick<
  typeof runOperation.$inferSelect,
  "id" | "runId" | "operationId"
> &
  RunTargetOutcomeReceipt["target"] & { seek?: [string, string] };

/** Immutable migrated outcomes retain no-op attribution after targets retire. */
export async function listRunTargetOutcomes(
  db: Database | DrizzleClient | DrizzleTransaction,
  runIds: readonly RunId[],
  subject?: EntityRef,
  page?: RunTargetPage,
): Promise<RunTargetOutcome[]> {
  if (!runIds.length) return [];
  const client = "select" in db ? db : unwrapDb(db);
  const query = client
    .select({
      id: runOperation.id,
      runId: runOperation.runId,
      operationId: runOperation.operationId,
      result: runOperation.result,
      ...(page && {
        seek: sql<
          [string, string]
        >`jsonb_build_array(${runOperation.startedAt}::text,${runOperation.id}::text)`,
      }),
    })
    .from(runOperation)
    .where(
      and(
        inArray(runOperation.runId, [...runIds]),
        eq(runOperation.kind, "target_outcome"),
        eq(runOperation.state, "completed"),
        page?.after
          ? sql`(${runOperation.startedAt},${runOperation.id}) > (${page.after[0]}::timestamp,${page.after[1]}::uuid)`
          : undefined,
        subject
          ? sql`${runOperation.result}->${"target"}->>'entityKind' = ${subject.entity} AND ${runOperation.result}->${"target"}->>'entityId' = ${subject.id}`
          : undefined,
      ),
    )
    .orderBy(asc(runOperation.startedAt), asc(runOperation.id));
  const receipts = await (page ? query.limit(page.size) : query);
  return receipts.map(({ result, ...receipt }) => ({
    ...receipt,
    ...runTargetOutcomeReceipt.parse(result).target,
  }));
}

/**
 * The Runs that wrote, found or recorded a completed target outcome for one
 * subject. Each source is read by its subject index first; correlating the
 * sources per Run walked every Run of the party. The target-outcome branch
 * repeats `RunOperation_completed_target_idx`'s expressions and predicate.
 */
const runSubjectHistory = (subject: EntityRef<"purchase" | "product">) =>
  sql`${runTable.id} IN (
    SELECT ${auditLog.runId} FROM ${auditLog}
    WHERE ${auditLog.entityKind} = ${subject.entity} AND ${auditLog.entityId} = ${subject.id}
    UNION
    SELECT ${runFinding.runId} FROM ${runFinding}
    WHERE ${runFinding.entityKind} = ${subject.entity} AND ${runFinding.entityId} = ${subject.id}
    UNION
    SELECT ${runOperation.runId} FROM ${runOperation}
    WHERE ${runOperation.kind} = ${"target_outcome"} AND ${runOperation.state} = ${"completed"}
      AND left(${runOperation.result} #>> '{target,entityId}', 64) = ${subject.id}
      AND left(${runOperation.result} #>> '{target,entityKind}', 64) = ${subject.entity}
      AND (${runOperation.result} #>> '{target,entityId}') = ${subject.id}
      AND (${runOperation.result} #>> '{target,entityKind}') = ${subject.entity}
  )`;

export function pagedRunHistory(
  db: Database,
  party: EntityId<"ledgerParty">,
  subject: Parameters<typeof runSubjectHistory>[0] | undefined,
  page: NonNullable<Parameters<typeof runSummaryQuery>[3]>,
) {
  return runSummaryQuery(
    db,
    party,
    subject && runSubjectHistory(subject),
    page,
  );
}

/** List write provenance and targeted no-op validation runs for a Purchase. */
export function listRuns(
  db: Database,
  ledgerPartyId: EntityId<"ledgerParty">,
  purchaseId?: EntityId<"purchase">,
) {
  return runSummaryQuery(
    db,
    ledgerPartyId,
    purchaseId
      ? runSubjectHistory({ entity: "purchase", id: purchaseId })
      : undefined,
  );
}

/** List write provenance and targeted enrichment runs for a Product. */
export function listProductRuns(
  db: Database,
  ledgerPartyId: EntityId<"ledgerParty">,
  productId?: EntityId<"product">,
) {
  return runSummaryQuery(
    db,
    ledgerPartyId,
    productId
      ? runSubjectHistory({ entity: "product", id: productId })
      : undefined,
  );
}

/**
 * Idempotent device-side status for one photo-run image target
 * (`run.reportDeviceWork`). Repeating the same {run, image, state} is a
 * no-op: the report only updates the row when the state actually changes,
 * so a retried or duplicated device message never double-counts an attempt.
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
    const [target] = await tx
      .select({
        id: photoRunImage.id,
        deviceWorkState: photoRunImage.deviceWorkState,
        deviceWorkAttempts: photoRunImage.deviceWorkAttempts,
      })
      .from(photoRunImage)
      .where(
        and(eq(photoRunImage.runId, runId), eq(photoRunImage.imageId, imageId)),
      )
      .for("update");
    if (!target)
      throw new Error("This run has no photo target for that image.");
    if (target.deviceWorkState === input.state) return { recorded: true };
    await tx
      .update(photoRunImage)
      .set({
        deviceWorkState: input.state,
        deviceWorkError:
          input.state === "failed" ? (input.error ?? null) : null,
        deviceWorkAttempts:
          input.state === "failed"
            ? target.deviceWorkAttempts + 1
            : target.deviceWorkAttempts,
        deviceWorkUpdatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(photoRunImage.id, target.id));
    return { recorded: true };
  });
}

type OutcomeDb = Database | DrizzleClient | DrizzleTransaction;
const outcomeClient = (db: OutcomeDb) => ("select" in db ? db : unwrapDb(db));

function newestMailOutcomes(
  db: OutcomeDb,
  runIds: readonly string[],
  emails?: readonly string[],
) {
  const target = sql<string>`${runOperation.result}#>>'{target,entityId}'`;
  return outcomeClient(db)
    .selectDistinctOn([runOperation.runId, target], {
      runId: runOperation.runId,
      emailId: target.as("email_id"),
      kind: sql<string>`${runOperation.result}#>>'{mailOutcome,judgment,kind}'`.as(
        "kind",
      ),
      category: sql<
        string | null
      >`${runOperation.result}#>>'{mailOutcome,judgment,category}'`.as(
        "category",
      ),
    })
    .from(runOperation)
    .where(
      and(
        inArray(
          runOperation.runId,
          runIds.map((id) => runEntityId.parse(id)),
        ),
        emails ? inArray(target, [...emails]) : undefined,
        eq(runOperation.kind, "target_outcome"),
        eq(runOperation.state, "completed"),
        sql`(${runOperation.result}->'mailOutcome') IS NOT NULL`,
      ),
    )
    .orderBy(
      runOperation.runId,
      target,
      desc(runOperation.completedAt),
      desc(runOperation.id),
    )
    .as("outcomes");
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
  if (!runIds.length) return counts;
  const outcomes = newestMailOutcomes(db, runIds);
  const rows = await outcomeClient(db)
    .select({
      runId: outcomes.runId,
      kind: outcomes.kind,
      category: outcomes.category,
      count: sql<number>`count(*)::int`,
    })
    .from(outcomes)
    .groupBy(outcomes.runId, outcomes.kind, outcomes.category);
  const kinds = z.enum(
    mailImportOutcome.options.map((option) => option.shape.kind.value),
  );
  for (const { runId, kind, category, count } of rows) {
    const current = counts.get(runId) ?? emptyMailRunOutcomeCounts();
    const outcome = kinds.parse(kind);
    const key =
      outcome === "unresolved"
        ? UNRESOLVED_COUNT[
            MAIL_IMPORT_GAP_OUTCOME[
              MAIL_IMPORT_GAP_EXECUTOR[mailImportGapCategory.parse(category)]
            ]
          ]
        : outcome;
    current[key] += count;
    counts.set(runId, current);
  }
  return counts;
}

/** The gap category of each Email a Mail import Run left unresolved, by Email id. */
export async function readMailRunGapCategories(
  db: OutcomeDb,
  runId: string,
  emails?: readonly string[],
): Promise<Map<string, z.infer<typeof mailImportGapCategory>>> {
  const outcomes = newestMailOutcomes(db, [runId], emails);
  const rows = await outcomeClient(db)
    .select({ emailId: outcomes.emailId, category: outcomes.category })
    .from(outcomes)
    .where(eq(outcomes.kind, "unresolved"));
  return new Map(
    rows.map((row) => [row.emailId, mailImportGapCategory.parse(row.category)]),
  );
}
