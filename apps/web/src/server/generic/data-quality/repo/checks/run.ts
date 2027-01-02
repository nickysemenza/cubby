import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import { hasText } from "~/lib/text-whitespace";
import type { Database, DrizzleTransaction } from "~/server/db";
import { browserRepairProposal } from "~/server/db/browser-companion-schema";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  decision,
  decisionCurrentState,
  email,
  emailPurchaseLink,
  entityAttachment,
  expense,
  image,
  inventoryEntry,
  photoRunImage,
  product,
  purchase,
  run,
  runOperation,
  sourceOrderObservation,
} from "~/server/db/schema";
import { loadRunQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { filled, not, present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

/** Bump when the rules or their declared scoring metadata change. */
const RUN_QUALITY_RULES_VERSION = 3;

/** Run purposes whose saved results Cubby verifies against live records. */
export const CHECKED_RUN_PURPOSES = [
  "mail_import",
  "file_import",
  "purchase_repair",
  "purchase_validation",
  "product_enrichment",
  "photo_inventory",
] as const;

type CheckedRunPurpose = (typeof CHECKED_RUN_PURPOSES)[number];
const checkedRunPurposeSet = new Set<string>(CHECKED_RUN_PURPOSES);
const isCheckedRunPurpose = (purpose: string): purpose is CheckedRunPurpose =>
  checkedRunPurposeSet.has(purpose);

export type RunVerificationTarget = {
  kind:
    | "target_outcome"
    | "commit_purchase_import"
    | "photo_run_image"
    | "mail_admitted_source"
    | "repair_write"
    | "itemization"
    | "product_research_fact"
    | "repair_proposal";
  verified: boolean;
};

type GenericOutcomeTarget = {
  state: string | null;
  outcome: string | null;
  completedAt: string | null;
  warning: string | null;
};

/** Whether a saved target receipt itself reached a settled terminal outcome. */
export const targetSettled = (target: GenericOutcomeTarget) =>
  (target.state === "completed" ||
    target.state === "skipped" ||
    target.state === "unavailable") &&
  target.outcome !== null &&
  target.completedAt !== null &&
  (target.state === "completed" || hasText(target.warning));

const PURCHASE_DIFF_FIELDS = [
  "orderId",
  "statedTotal",
  "date",
  "vendorId",
] as const;
const PRODUCT_DIFF_FIELDS = [
  "name",
  "model",
  "brandId",
  "categoryId",
  "size",
  "color",
] as const;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function valuesMatch(live: unknown, expected: unknown): boolean {
  if (expected === null) return live === null || live === undefined;
  if (live === null || live === undefined) return false;
  if (live instanceof Date && typeof expected === "string") {
    return (
      live.toISOString() === expected ||
      live.toISOString().slice(0, 10) === expected.slice(0, 10)
    );
  }
  if (typeof live === "number" || typeof expected === "number") {
    return Number(live) === Number(expected);
  }
  return String(live) === String(expected);
}

/**
 * Compares structured `diff` fields on a `target_outcome` receipt against the
 * current live DB record so reverting or clearing a saved field fails verification.
 */
export function diffMatchesLiveRecord(
  diff: unknown,
  liveRow: Record<string, unknown>,
  allowedFields: readonly string[],
): boolean {
  if (!isPlainRecord(diff)) return true;
  const allowed = new Set(allowedFields);
  for (const [key, raw] of Object.entries(diff)) {
    if (!allowed.has(key)) continue;
    let expected: unknown;
    if (isPlainRecord(raw) && "to" in raw) {
      expected = raw.to;
    } else if (
      raw === null ||
      typeof raw === "string" ||
      typeof raw === "number" ||
      typeof raw === "boolean"
    ) {
      expected = raw;
    } else {
      continue;
    }
    if (expected === undefined) continue;
    if (!valuesMatch(liveRow[key], expected)) return false;
  }
  return true;
}

const mailSourceEntrySchema = z.object({
  orderMailId: z.uuid(),
});

const mailInputSourcesSchema = z.object({
  sources: z.array(mailSourceEntrySchema),
});

const mailTransferResultSchema = z.object({
  sources: z.array(mailSourceEntrySchema),
});

const commitItemSchema = z.object({
  outcome: z.string(),
  purchaseId: z.string().nullable().optional(),
});

const commitResultSchema = z.object({
  items: z.array(commitItemSchema),
});

const repairWriteValueSchema = z.object({
  kind: z.enum([
    "fill_from_billing",
    "save_order_page",
    "link_products",
    "save_product_cover",
  ]),
  purchaseId: z.string(),
  undo: z
    .object({
      expenseShortcode: z.string().optional(),
      productShortcode: z.string().optional(),
      after: z
        .object({
          orderId: z.string().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
  line: z
    .object({
      expenseId: z.string(),
    })
    .optional(),
});

const itemizationReceiptSchema = z.object({
  receiptRef: z.string(),
  runId: z.string(),
  createdExpenseIds: z.array(z.string()),
});

const productResearchFactSchema = z.object({
  runId: z.string(),
  productId: z.uuid(),
  fact: z.object({
    field: z.enum([
      "brand",
      "category",
      "model",
      "size",
      "color",
      "identifier",
    ]),
    value: z.unknown(),
  }),
});

const identifierFactValueSchema = z.object({
  source: z.string(),
  kind: z.string(),
  externalId: z.string(),
});

const SETTLED_COMMIT_OUTCOMES = new Set(["created", "updated", "replayed"]);
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: string | null | undefined): value is string =>
  typeof value === "string" && UUID_RE.test(value);
const isNonEmptyText = (value: string | null | undefined): value is string =>
  hasText(value);

// `related.expense` is `detailOnly: true`, so only live detail hydration invokes
// `pairs`, immediately after `prepareRelated` primes this lazy hook.
let acceptedOrderLinesForObservations: ((observations: SQL) => SQL) | undefined;

export const runChecks = defineStoredEntityChecks({
  entity: "run",
  table: run,
  rulesVersion: RUN_QUALITY_RULES_VERSION,
  load: loadRunQualityRecords,
  prepareRelated: async () => {
    if (!acceptedOrderLinesForObservations) {
      const hooks = await loadRunQualityCheckHooks();
      acceptedOrderLinesForObservations =
        hooks.acceptedOrderLinesForObservationsSql;
    }
  },
  related: {
    expense: {
      // Retained observations can outlive import receipts. Only detail pays the
      // single scan for runId until it has a leading index.
      detailOnly: true,
      pairs: (requested) => {
        if (!acceptedOrderLinesForObservations) {
          throw new Error(
            "Run quality hooks were not loaded before resolving related expenses.",
          );
        }
        return sql`WITH lines AS MATERIALIZED (
        SELECT line."runId", line."expenseId", line."purchaseId"
        FROM ${acceptedOrderLinesForObservations(requested(sql`observation."runId"`))} line
      )
      SELECT DISTINCT lines."runId" AS "ownerId", bound.id AS "relatedId"
      FROM lines JOIN "Expense" bound ON bound.id=lines."expenseId"
        AND bound."purchaseId"=lines."purchaseId" AND ${notDeleted("bound")}`;
      },
    },
  },
  facts: {
    actorName: "actor",
    endedAt: "end time",
    retiredAt: "retired",
    outcomes: "verified target results",
  },
  checks: {
    run_attribution: { pass: { actorName: filled } },
    run_timeline: {
      pass: {
        any: [
          {
            endedAt: null,
            status: not("completed", "failed", "dispatch_failed"),
          },
          {
            endedAt: present,
            custom: {
              label: "ended on or after it started",
              test: (r) => r.endedAt !== null && r.endedAt >= r.startedAt,
            },
          },
        ],
      },
    },
    run_target_outcomes: {
      // Only completed, non-retired Runs of a checked purpose that have saved
      // verification targets are scored. Failed, stuck, cancelled, waiting,
      // running, needs-review, unchecked-purpose, and old Runs without saved
      // target receipts stay not_applicable (blank score, never 100).
      when: {
        status: "completed",
        retiredAt: null,
        purpose: CHECKED_RUN_PURPOSES,
        outcomes: filled,
      },
      pass: {
        custom: {
          label: "every saved target is settled and matches its live record",
          test: (r) => r.outcomes.every((target) => target.verified),
        },
      },
    },
  },
});

type EntityIdentityRow = {
  id: string;
  kind: string;
  shortcode: string | null;
  deletedAt: Date | null;
  mergedIntoId: string | null;
};

/** Resolve an entity id to its live canonical id (following merges), or null if deleted/missing. */
function resolveLiveCanonicalId(
  id: string | null | undefined,
  byId: ReadonlyMap<string, EntityIdentityRow>,
  expectedKind?: string,
): string | null {
  if (!id) return null;
  let current = byId.get(id);
  const seen = new Set<string>();
  while (current && current.mergedIntoId && !seen.has(current.id)) {
    seen.add(current.id);
    current = byId.get(current.mergedIntoId);
  }
  if (!current || current.deletedAt !== null) return null;
  if (expectedKind && current.kind !== expectedKind) return null;
  return current.id;
}

async function loadCanonicalEntities(
  database: ReturnType<typeof unwrapDb>,
  ids: readonly string[],
  shortcodes: readonly string[],
) {
  const cleanIds = [...new Set(ids.filter(isUuid))];
  const cleanCodes = [...new Set(shortcodes.filter(hasText))];
  if (!cleanIds.length && !cleanCodes.length) {
    return {
      byId: new Map<string, EntityIdentityRow>(),
      byShortcode: new Map<string, EntityIdentityRow>(),
    };
  }
  const initialRows = await database
    .select({
      id: entityIdentity.id,
      kind: entityIdentity.kind,
      shortcode: entityIdentity.shortcode,
      deletedAt: entityIdentity.deletedAt,
      mergedIntoId: entityIdentity.mergedIntoId,
    })
    .from(entityIdentity)
    .where(
      cleanIds.length && cleanCodes.length
        ? sql`${entityIdentity.id} = ANY(${uuidArrayParam(cleanIds)}) OR ${entityIdentity.shortcode} = ANY(${textArrayParam(cleanCodes)})`
        : cleanIds.length
          ? sql`${entityIdentity.id} = ANY(${uuidArrayParam(cleanIds)})`
          : sql`${entityIdentity.shortcode} = ANY(${textArrayParam(cleanCodes)})`,
    );
  const byId = new Map<string, EntityIdentityRow>();
  const byShortcode = new Map<string, EntityIdentityRow>();
  for (const row of initialRows) {
    byId.set(row.id, row);
    if (row.shortcode) byShortcode.set(row.shortcode, row);
  }
  // Follow merge chains (bounded hops) so merged-into live canonical records stay valid.
  for (let hop = 0; hop < 4; hop++) {
    const missingTargets = [
      ...new Set(
        [...byId.values()]
          .map((row) => row.mergedIntoId)
          .filter(
            (targetId): targetId is string =>
              targetId !== null && !byId.has(targetId),
          ),
      ),
    ];
    if (!missingTargets.length) break;
    const more = await database
      .select({
        id: entityIdentity.id,
        kind: entityIdentity.kind,
        shortcode: entityIdentity.shortcode,
        deletedAt: entityIdentity.deletedAt,
        mergedIntoId: entityIdentity.mergedIntoId,
      })
      .from(entityIdentity)
      .where(
        sql`${entityIdentity.id} = ANY(${uuidArrayParam(missingTargets)})`,
      );
    for (const row of more) {
      byId.set(row.id, row);
      if (row.shortcode) byShortcode.set(row.shortcode, row);
    }
  }
  return { byId, byShortcode };
}

async function loadRunQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const database = unwrapDb(db);
  const runs = await database
    .select({
      id: run.id,
      shortcode: run.shortcode,
      actorName: run.actorName,
      status: run.status,
      purpose: run.purpose,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      retiredAt: run.retiredAt,
      input: run.input,
    })
    .from(run)
    .where(and(notDeleted(run), sql`${run.id} = ANY(${uuidArrayParam(ids)})`));

  const checkedRuns = runs.filter(
    (row) =>
      row.status === "completed" &&
      row.retiredAt === null &&
      isCheckedRunPurpose(row.purpose),
  );
  if (!checkedRuns.length) {
    return runs.map((row) => ({
      ...row,
      outcomes: [] as RunVerificationTarget[],
    }));
  }

  const checkedRunIds = checkedRuns.map((row) => row.id);
  const mailRunIds = checkedRuns
    .filter((row) => row.purpose === "mail_import")
    .map((row) => row.id);
  const photoRunIds = checkedRuns
    .filter((row) => row.purpose === "photo_inventory")
    .map((row) => row.id);
  const commitRunIds = checkedRuns
    .filter(
      (row) => row.purpose === "mail_import" || row.purpose === "file_import",
    )
    .map((row) => row.id);
  const repairRunIds = checkedRuns
    .filter((row) => row.purpose === "purchase_repair")
    .map((row) => row.id);
  const researchFactRunIds = checkedRuns
    .filter(
      (row) =>
        row.purpose === "purchase_repair" ||
        row.purpose === "product_enrichment",
    )
    .map((row) => row.id);
  const genericOutcomeRunIds = checkedRuns
    .filter((row) => row.purpose !== "photo_inventory")
    .map((row) => row.id);

  // Batch-load all saved receipts/operations for the checked runs in parallel.
  const [
    targetOutcomeRows,
    transferRows,
    commitOpRows,
    photoRows,
    repairWriteRows,
    itemizationRows,
    productFactRows,
    repairProposalRows,
    childReceiptRepairRows,
  ] = await Promise.all([
    genericOutcomeRunIds.length
      ? database
          .select({
            id: runOperation.id,
            runId: runOperation.runId,
            completedAt: runOperation.completedAt,
            targetEntityKind: runOperation.targetEntityKind,
            targetEntityId: runOperation.targetEntityId,
            state: sql<
              string | null
            >`${runOperation.result}->${"target"}->>${"state"}`,
            outcome: sql<
              string | null
            >`${runOperation.result}->${"target"}->>${"outcome"}`,
            targetCompletedAt: sql<
              string | null
            >`${runOperation.result}->${"target"}->>${"completedAt"}`,
            warning: sql<
              string | null
            >`${runOperation.result}->${"target"}->>${"warning"}`,
            diff: sql<unknown>`${runOperation.result}->${"target"}->${"diff"}`,
            mailJudgmentKind: sql<
              string | null
            >`${runOperation.result}#>>'{mailOutcome,judgment,kind}'`,
          })
          .from(runOperation)
          .where(
            and(
              sql`${runOperation.runId} = ANY(${uuidArrayParam(genericOutcomeRunIds)})`,
              eq(runOperation.kind, "target_outcome"),
              eq(runOperation.state, "completed"),
            ),
          )
      : Promise.resolve([]),
    mailRunIds.length
      ? database
          .select({
            runId: runOperation.runId,
            result: runOperation.result,
          })
          .from(runOperation)
          .where(
            and(
              sql`${runOperation.runId} = ANY(${uuidArrayParam(mailRunIds)})`,
              eq(runOperation.kind, "mail_source_transfer"),
              eq(runOperation.state, "completed"),
            ),
          )
      : Promise.resolve([]),
    commitRunIds.length
      ? database
          .select({
            runId: runOperation.runId,
            state: runOperation.state,
            result: runOperation.result,
          })
          .from(runOperation)
          .where(
            and(
              sql`${runOperation.runId} = ANY(${uuidArrayParam(commitRunIds)})`,
              eq(runOperation.kind, "commit_purchase_import"),
            ),
          )
      : Promise.resolve([]),
    photoRunIds.length
      ? database
          .select({
            runId: photoRunImage.runId,
            imageId: photoRunImage.imageId,
            state: photoRunImage.state,
            outcome: photoRunImage.outcome,
            completedAt: sql<string | null>`${photoRunImage.completedAt}::text`,
            warning: photoRunImage.skipReason,
            commitReceipt: photoRunImage.commitReceipt,
          })
          .from(photoRunImage)
          .where(
            sql`${photoRunImage.runId} = ANY(${uuidArrayParam(photoRunIds)})`,
          )
      : Promise.resolve([]),
    repairRunIds.length
      ? database
          .select({
            runId: decisionCurrentState.subjectKey,
            kind: decisionCurrentState.kind,
            value: decisionCurrentState.value,
          })
          .from(decisionCurrentState)
          .where(
            and(
              eq(decisionCurrentState.subjectType, "repairWrite"),
              eq(decisionCurrentState.channel, "assignment"),
              eq(decisionCurrentState.field, "repairWrite"),
              eq(decisionCurrentState.kind, "set"),
              sql`${decisionCurrentState.subjectKey} = ANY(${textArrayParam(repairRunIds)})`,
            ),
          )
      : Promise.resolve([]),
    repairRunIds.length
      ? database
          .select({
            subject: decision.subject,
            value: decision.value,
          })
          .from(decision)
          .where(
            and(
              eq(decision.channel, "assignment"),
              eq(decision.slot, "itemization"),
              eq(decision.kind, "set"),
              sql`(${decision.value}->>'runId') = ANY(${textArrayParam(repairRunIds)})`,
              sql`NOT EXISTS (
                SELECT 1 FROM "Decision" undone
                WHERE undone.subject = ${decision.subject}
                  AND undone.channel = ${decision.channel}
                  AND undone.slot = ${decision.slot}
                  AND undone.kind = ${"none"}
                  AND undone.value->>'receiptRef' = ${decision.value}->>'receiptRef'
              )`,
            ),
          )
      : Promise.resolve([]),
    researchFactRunIds.length
      ? database
          .select({
            value: decisionCurrentState.value,
          })
          .from(decisionCurrentState)
          .where(
            and(
              eq(decisionCurrentState.channel, "assignment"),
              eq(decisionCurrentState.field, "productResearchFact"),
              eq(decisionCurrentState.kind, "set"),
              sql`(${decisionCurrentState.value}->>'runId') = ANY(${textArrayParam(researchFactRunIds)})`,
            ),
          )
      : Promise.resolve([]),
    repairRunIds.length
      ? database
          .select({
            runId: browserRepairProposal.runId,
            status: browserRepairProposal.status,
            purchaseId: browserRepairProposal.purchaseId,
            productId: browserRepairProposal.productId,
          })
          .from(browserRepairProposal)
          .where(
            sql`${browserRepairProposal.runId} = ANY(${uuidArrayParam(repairRunIds)})`,
          )
      : Promise.resolve([]),
    repairRunIds.length
      ? database
          .select({
            parentRunId: run.parentRunId,
            state: runOperation.state,
            result: runOperation.result,
          })
          .from(run)
          .innerJoin(runOperation, eq(runOperation.runId, run.id))
          .where(
            and(
              notDeleted(run),
              eq(run.purpose, "mail_import"),
              sql`${run.input} ? 'receiptRepair'`,
              sql`${run.parentRunId} = ANY(${uuidArrayParam(repairRunIds)})`,
              eq(runOperation.kind, "commit_purchase_import"),
            ),
          )
      : Promise.resolve([]),
  ]);

  // Collect all referenced entity IDs and shortcodes across the entire batch so
  // we resolve canonical live entities and live domain tables in one pass.
  const entityIds = new Set<string>();
  const entityShortcodes = new Set<string>();
  const mailOutcomeEmailIds = new Set<string>();
  const expenseIdsToCheck = new Set<string>();
  const expenseShortcodesToCheck = new Set<string>();
  const photoImageIds = new Set<string>();
  const productIdsForAttachments = new Set<string>();
  const productIdsForExternalIds = new Set<string>();
  const inventoryShortcodes = new Set<string>();

  for (const row of targetOutcomeRows) {
    if (row.targetEntityId) {
      entityIds.add(row.targetEntityId);
      if (row.targetEntityKind === "email") {
        mailOutcomeEmailIds.add(row.targetEntityId);
      }
    }
  }
  for (const op of [...commitOpRows, ...childReceiptRepairRows]) {
    const parsed = commitResultSchema.safeParse(op.result);
    if (parsed.success) {
      for (const item of parsed.data.items) {
        if (isNonEmptyText(item.purchaseId)) {
          entityShortcodes.add(item.purchaseId);
        }
      }
    }
  }
  for (const row of photoRows) {
    photoImageIds.add(row.imageId);
    entityIds.add(row.imageId);
    const productCode = row.commitReceipt?.productId;
    if (isNonEmptyText(productCode)) {
      entityShortcodes.add(productCode);
    }
    const inventoryCode = row.commitReceipt?.inventoryId;
    if (isNonEmptyText(inventoryCode)) {
      inventoryShortcodes.add(inventoryCode);
      entityShortcodes.add(inventoryCode);
    }
  }
  const parsedRepairWrites = repairWriteRows.flatMap((row) => {
    const parsed = repairWriteValueSchema.safeParse(row.value);
    if (!parsed.success) return [];
    const write = parsed.data;
    if (isUuid(write.purchaseId)) entityIds.add(write.purchaseId);
    if (isUuid(write.line?.expenseId)) {
      expenseIdsToCheck.add(write.line.expenseId);
    }
    const expenseCode = write.undo?.expenseShortcode;
    if (isNonEmptyText(expenseCode)) {
      expenseShortcodesToCheck.add(expenseCode);
    }
    const productCode = write.undo?.productShortcode;
    if (isNonEmptyText(productCode)) {
      entityShortcodes.add(productCode);
    }
    return [{ runId: row.runId, write }];
  });
  const parsedItemizations = itemizationRows.flatMap((row) => {
    const parsed = itemizationReceiptSchema.safeParse(row.value);
    if (!parsed.success) return [];
    const purchaseIdStr = row.subject.startsWith("purchaseItemization:")
      ? row.subject.slice("purchaseItemization:".length)
      : null;
    if (isUuid(purchaseIdStr)) entityIds.add(purchaseIdStr);
    for (const expId of parsed.data.createdExpenseIds) {
      if (isUuid(expId)) expenseIdsToCheck.add(expId);
    }
    return [{ purchaseId: purchaseIdStr, receipt: parsed.data }];
  });
  const parsedProductFacts = productFactRows.flatMap((row) => {
    const parsed = productResearchFactSchema.safeParse(row.value);
    if (!parsed.success) return [];
    entityIds.add(parsed.data.productId);
    if (parsed.data.fact.field === "identifier") {
      productIdsForExternalIds.add(parsed.data.productId);
    }
    return [parsed.data];
  });
  for (const proposal of repairProposalRows) {
    if (proposal.purchaseId) entityIds.add(proposal.purchaseId);
    if (proposal.productId) entityIds.add(proposal.productId);
  }

  const { byId: identityById, byShortcode: identityByShortcode } =
    await loadCanonicalEntities(
      database,
      [...entityIds],
      [...entityShortcodes],
    );

  // Gather canonical live IDs per domain table to batch-verify live rows.
  const purchaseIdsToLoad = new Set<string>();
  const productIdsToLoad = new Set<string>();
  for (const row of identityById.values()) {
    const canonical = resolveLiveCanonicalId(row.id, identityById);
    if (!canonical) continue;
    const target = identityById.get(canonical);
    if (!target) continue;
    if (target.kind === "purchase") purchaseIdsToLoad.add(target.id);
    if (target.kind === "product") productIdsToLoad.add(target.id);
  }
  for (const row of photoRows) {
    const productCode = row.commitReceipt?.productId;
    if (row.outcome === "attached" && isNonEmptyText(productCode)) {
      const ref = identityByShortcode.get(productCode);
      const canonical = resolveLiveCanonicalId(
        ref?.id,
        identityById,
        "product",
      );
      if (canonical) productIdsForAttachments.add(canonical);
    }
  }
  for (const { write } of parsedRepairWrites) {
    const productCode = write.undo?.productShortcode;
    if (write.kind === "save_product_cover" && isNonEmptyText(productCode)) {
      const ref = identityByShortcode.get(productCode);
      const canonical = resolveLiveCanonicalId(
        ref?.id,
        identityById,
        "product",
      );
      if (canonical) productIdsForAttachments.add(canonical);
    }
  }
  for (const fact of parsedProductFacts) {
    if (fact.fact.field === "identifier") {
      const canonical = resolveLiveCanonicalId(
        fact.productId,
        identityById,
        "product",
      );
      if (canonical) productIdsForExternalIds.add(canonical);
    }
  }

  const [
    livePurchases,
    liveProducts,
    liveEmails,
    liveEmailLinks,
    liveEmailObservations,
    liveImages,
    liveAttachments,
    liveInventories,
    liveExpensesById,
    livePurchaseExpenseCounts,
    liveExternalIds,
  ] = await Promise.all([
    purchaseIdsToLoad.size
      ? database
          .select({
            id: purchase.id,
            shortcode: purchase.shortcode,
            orderId: purchase.orderId,
            statedTotal: purchase.statedTotal,
            date: purchase.date,
            vendorId: purchase.vendorId,
          })
          .from(purchase)
          .where(
            and(
              notDeleted(purchase),
              sql`${purchase.id} = ANY(${uuidArrayParam([...purchaseIdsToLoad])})`,
            ),
          )
      : Promise.resolve([]),
    productIdsToLoad.size
      ? database
          .select({
            id: product.id,
            name: product.name,
            model: product.model,
            brandId: product.brandId,
            categoryId: product.categoryId,
            size: product.size,
            color: product.color,
          })
          .from(product)
          .where(
            and(
              notDeleted(product),
              sql`${product.id} = ANY(${uuidArrayParam([...productIdsToLoad])})`,
            ),
          )
      : Promise.resolve([]),
    mailOutcomeEmailIds.size
      ? database
          .select({
            id: email.id,
            status: email.status,
          })
          .from(email)
          .where(
            and(
              notDeleted(email),
              sql`${email.id} = ANY(${uuidArrayParam([...mailOutcomeEmailIds])})`,
            ),
          )
      : Promise.resolve([]),
    mailOutcomeEmailIds.size
      ? database
          .select({
            emailId: emailPurchaseLink.emailId,
          })
          .from(emailPurchaseLink)
          .innerJoin(
            purchase,
            and(
              eq(purchase.id, emailPurchaseLink.purchaseId),
              notDeleted(purchase),
            ),
          )
          .where(
            sql`${emailPurchaseLink.emailId} = ANY(${uuidArrayParam([...mailOutcomeEmailIds])})`,
          )
      : Promise.resolve([]),
    mailOutcomeEmailIds.size
      ? database
          .select({
            emailId: sourceOrderObservation.emailId,
          })
          .from(sourceOrderObservation)
          .innerJoin(
            purchase,
            and(
              eq(purchase.id, sourceOrderObservation.purchaseId),
              notDeleted(purchase),
            ),
          )
          .where(
            sql`${sourceOrderObservation.emailId} = ANY(${uuidArrayParam([...mailOutcomeEmailIds])})`,
          )
      : Promise.resolve([]),
    photoImageIds.size
      ? database
          .select({ id: image.id })
          .from(image)
          .where(
            and(
              notDeleted(image),
              sql`${image.id} = ANY(${uuidArrayParam([...photoImageIds])})`,
            ),
          )
      : Promise.resolve([]),
    productIdsForAttachments.size
      ? database
          .select({
            entityId: entityAttachment.entityId,
            imageId: entityAttachment.imageId,
          })
          .from(entityAttachment)
          .where(
            and(
              notDeleted(entityAttachment),
              eq(entityAttachment.entityKind, "product"),
              sql`${entityAttachment.entityId} = ANY(${uuidArrayParam([...productIdsForAttachments])})`,
            ),
          )
      : Promise.resolve([]),
    inventoryShortcodes.size
      ? database
          .select({
            id: inventoryEntry.id,
            shortcode: inventoryEntry.shortcode,
            productId: inventoryEntry.productId,
          })
          .from(inventoryEntry)
          .where(
            and(
              notDeleted(inventoryEntry),
              sql`${inventoryEntry.shortcode} = ANY(${textArrayParam([...inventoryShortcodes])})`,
            ),
          )
      : Promise.resolve([]),
    expenseIdsToCheck.size || expenseShortcodesToCheck.size
      ? database
          .select({
            id: expense.id,
            shortcode: expense.shortcode,
            purchaseId: expense.purchaseId,
            productId: expense.productId,
          })
          .from(expense)
          .where(
            and(
              notDeleted(expense),
              expenseIdsToCheck.size && expenseShortcodesToCheck.size
                ? sql`${expense.id} = ANY(${uuidArrayParam([...expenseIdsToCheck])}) OR ${expense.shortcode} = ANY(${textArrayParam([...expenseShortcodesToCheck])})`
                : expenseIdsToCheck.size
                  ? sql`${expense.id} = ANY(${uuidArrayParam([...expenseIdsToCheck])})`
                  : sql`${expense.shortcode} = ANY(${textArrayParam([...expenseShortcodesToCheck])})`,
            ),
          )
      : Promise.resolve([]),
    parsedRepairWrites.some(
      ({ write }) => write.kind === "fill_from_billing",
    ) && purchaseIdsToLoad.size
      ? database
          .selectDistinct({ purchaseId: expense.purchaseId })
          .from(expense)
          .where(
            and(
              notDeleted(expense),
              sql`${expense.purchaseId} = ANY(${uuidArrayParam([...purchaseIdsToLoad])})`,
            ),
          )
      : Promise.resolve([]),
    productIdsForExternalIds.size
      ? database
          .select({
            entityId: entityExternalId.entityId,
            source: entityExternalId.source,
            kind: entityExternalId.kind,
            externalId: entityExternalId.externalId,
          })
          .from(entityExternalId)
          .where(
            and(
              notDeleted(entityExternalId),
              eq(entityExternalId.entityKind, "product"),
              sql`${entityExternalId.entityId} = ANY(${uuidArrayParam([...productIdsForExternalIds])})`,
            ),
          )
      : Promise.resolve([]),
  ]);

  const livePurchaseById = new Map<string, (typeof livePurchases)[number]>(
    livePurchases.map((p) => [p.id, p]),
  );
  const liveProductById = new Map<string, (typeof liveProducts)[number]>(
    liveProducts.map((p) => [p.id, p]),
  );
  const liveEmailById = new Map<string, (typeof liveEmails)[number]>(
    liveEmails.map((e) => [e.id, e]),
  );
  const linkedEmailIds = new Set<string>([
    ...liveEmailLinks.map((row) => row.emailId),
    ...liveEmailObservations.flatMap((row) =>
      row.emailId ? [row.emailId] : [],
    ),
  ]);
  const liveImageIds = new Set<string>(liveImages.map((row) => row.id));
  const productAttachmentImagePairs = new Set<string>(
    liveAttachments.map((row) => `${row.entityId}:${row.imageId}`),
  );
  const productsWithAnyAttachment = new Set<string>(
    liveAttachments.map((row) => row.entityId),
  );
  const liveInventoryByShortcode = new Map<
    string,
    (typeof liveInventories)[number]
  >(liveInventories.map((row) => [row.shortcode, row]));
  const liveExpenseById = new Map<string, (typeof liveExpensesById)[number]>(
    liveExpensesById.map((e) => [e.id, e]),
  );
  const liveExpenseByShortcode = new Map<
    string,
    (typeof liveExpensesById)[number]
  >(liveExpensesById.map((e) => [e.shortcode, e]));
  const purchasesWithExpenses = new Set<string>(
    livePurchaseExpenseCounts.flatMap((row) =>
      row.purchaseId ? [row.purchaseId] : [],
    ),
  );
  const externalIdsByProduct = groupBy(
    liveExternalIds,
    (row): string => row.entityId,
  );

  // Also check that linked Expense.productId points to a live Product.
  const linkedExpenseProductIds = [
    ...new Set(
      liveExpensesById.flatMap((e) =>
        e.productId && !liveProductById.has(e.productId) ? [e.productId] : [],
      ),
    ),
  ];
  if (linkedExpenseProductIds.length) {
    const extraProducts = await database
      .select({
        id: product.id,
        name: product.name,
        model: product.model,
        brandId: product.brandId,
        categoryId: product.categoryId,
        size: product.size,
        color: product.color,
      })
      .from(product)
      .where(
        and(notDeleted(product), inArray(product.id, linkedExpenseProductIds)),
      );
    for (const row of extraProducts) liveProductById.set(row.id, row);
  }

  const targetOutcomesByRun = groupBy(targetOutcomeRows, (row) => row.runId);
  const transfersByRun = groupBy(transferRows, (row) => row.runId);
  const commitsByRun = groupBy(commitOpRows, (row) => row.runId);
  const photosByRun = groupBy(photoRows, (row) => row.runId);
  const repairWritesByRun = groupBy(parsedRepairWrites, (row) => row.runId);
  const itemizationsByRun = groupBy(
    parsedItemizations,
    (row) => row.receipt.runId,
  );
  const productFactsByRun = groupBy(parsedProductFacts, (row) => row.runId);
  const proposalsByRun = groupBy(repairProposalRows, (row) => row.runId);
  const childCommitsByParent = groupBy(
    childReceiptRepairRows.flatMap((row) =>
      row.parentRunId !== null
        ? [
            {
              state: row.state,
              result: row.result,
              parentRunId: row.parentRunId,
            },
          ]
        : [],
    ),
    (row): string => row.parentRunId,
  );

  const verifyCommitOps = (
    ops: readonly { state: string; result: unknown }[],
  ): { targets: RunVerificationTarget[]; verifiedPurchaseCount: number } => {
    const targets: RunVerificationTarget[] = [];
    let verifiedPurchaseCount = 0;
    for (const op of ops) {
      if (op.state !== "completed") {
        targets.push({ kind: "commit_purchase_import", verified: false });
        continue;
      }
      const parsed = commitResultSchema.safeParse(op.result);
      if (!parsed.success || parsed.data.items.length === 0) {
        targets.push({ kind: "commit_purchase_import", verified: false });
        continue;
      }
      for (const item of parsed.data.items) {
        const ref = isNonEmptyText(item.purchaseId)
          ? identityByShortcode.get(item.purchaseId)
          : undefined;
        const canonicalId = resolveLiveCanonicalId(
          ref?.id,
          identityById,
          "purchase",
        );
        const verified =
          SETTLED_COMMIT_OUTCOMES.has(item.outcome) &&
          canonicalId !== null &&
          livePurchaseById.has(canonicalId);
        if (verified) verifiedPurchaseCount++;
        targets.push({ kind: "commit_purchase_import", verified });
      }
    }
    return { targets, verifiedPurchaseCount };
  };

  const verifyGenericOutcome = (
    row: (typeof targetOutcomeRows)[number],
  ): RunVerificationTarget => {
    if (
      !targetSettled({
        state: row.state,
        outcome: row.outcome,
        completedAt: row.targetCompletedAt,
        warning: row.warning,
      })
    ) {
      return { kind: "target_outcome", verified: false };
    }
    if (row.state !== "completed") {
      return { kind: "target_outcome", verified: true };
    }
    const canonicalId = resolveLiveCanonicalId(
      row.targetEntityId,
      identityById,
      row.targetEntityKind ?? undefined,
    );
    if (!canonicalId) {
      return { kind: "target_outcome", verified: false };
    }
    if (row.targetEntityKind === "purchase") {
      const live = livePurchaseById.get(canonicalId);
      return {
        kind: "target_outcome",
        verified:
          !!live && diffMatchesLiveRecord(row.diff, live, PURCHASE_DIFF_FIELDS),
      };
    }
    if (row.targetEntityKind === "product") {
      const live = liveProductById.get(canonicalId);
      return {
        kind: "target_outcome",
        verified:
          !!live && diffMatchesLiveRecord(row.diff, live, PRODUCT_DIFF_FIELDS),
      };
    }
    return { kind: "target_outcome", verified: true };
  };

  const verifyProductFact = (
    entry: z.output<typeof productResearchFactSchema>,
  ): RunVerificationTarget => {
    const canonicalId = resolveLiveCanonicalId(
      entry.productId,
      identityById,
      "product",
    );
    const live = canonicalId ? liveProductById.get(canonicalId) : undefined;
    if (!canonicalId || !live) {
      return { kind: "product_research_fact", verified: false };
    }
    switch (entry.fact.field) {
      case "brand":
        return {
          kind: "product_research_fact",
          verified: live.brandId !== null,
        };
      case "category":
        return {
          kind: "product_research_fact",
          verified: live.categoryId !== null,
        };
      case "model":
        return { kind: "product_research_fact", verified: hasText(live.model) };
      case "size":
        return { kind: "product_research_fact", verified: hasText(live.size) };
      case "color":
        return { kind: "product_research_fact", verified: hasText(live.color) };
      case "identifier": {
        const key = identifierFactValueSchema.safeParse(entry.fact.value);
        if (!key.success) {
          return { kind: "product_research_fact", verified: false };
        }
        const rows = externalIdsByProduct[canonicalId] ?? [];
        const matched = rows.some(
          (item) =>
            item.source === key.data.source &&
            item.kind === key.data.kind &&
            item.externalId === key.data.externalId,
        );
        return { kind: "product_research_fact", verified: matched };
      }
    }
  };

  const checkedSet = new Set(checkedRunIds);
  return runs.map((row) => {
    if (!checkedSet.has(row.id)) {
      return { ...row, outcomes: [] as RunVerificationTarget[] };
    }
    const outcomes: RunVerificationTarget[] = [];

    if (row.purpose === "photo_inventory") {
      for (const photo of photosByRun[row.id] ?? []) {
        if (!targetSettled(photo)) {
          outcomes.push({ kind: "photo_run_image", verified: false });
          continue;
        }
        if (photo.outcome === "skipped") {
          outcomes.push({ kind: "photo_run_image", verified: true });
          continue;
        }
        const imageLive = liveImageIds.has(photo.imageId);
        const productCode = photo.commitReceipt?.productId;
        const productRef = isNonEmptyText(productCode)
          ? identityByShortcode.get(productCode)
          : undefined;
        const canonicalProductId = resolveLiveCanonicalId(
          productRef?.id,
          identityById,
          "product",
        );
        const attached =
          canonicalProductId !== null &&
          productAttachmentImagePairs.has(
            `${canonicalProductId}:${photo.imageId}`,
          );
        let inventoryOk = true;
        const inventoryCode = photo.commitReceipt?.inventoryId;
        if (isNonEmptyText(inventoryCode)) {
          const liveInv = liveInventoryByShortcode.get(inventoryCode);
          const invProductId = resolveLiveCanonicalId(
            liveInv?.productId,
            identityById,
            "product",
          );
          inventoryOk =
            !!liveInv &&
            canonicalProductId !== null &&
            invProductId === canonicalProductId;
        }
        outcomes.push({
          kind: "photo_run_image",
          verified: imageLive && attached && inventoryOk,
        });
      }
    } else if (row.purpose === "mail_import") {
      const commitCheck = verifyCommitOps(commitsByRun[row.id] ?? []);
      outcomes.push(...commitCheck.targets);

      // Deduplicate to newest target_outcome per emailId (matching run-target.ts).
      const newestByEmail = new Map<
        string,
        (typeof targetOutcomeRows)[number]
      >();
      const rawOutcomes = [...(targetOutcomesByRun[row.id] ?? [])].sort(
        (a, b) => {
          const aTime = a.completedAt?.getTime() ?? 0;
          const bTime = b.completedAt?.getTime() ?? 0;
          if (aTime !== bTime) return bTime - aTime;
          return b.id.localeCompare(a.id);
        },
      );
      for (const receipt of rawOutcomes) {
        if (receipt.targetEntityKind !== "email" || !receipt.targetEntityId) {
          outcomes.push(verifyGenericOutcome(receipt));
          continue;
        }
        if (!newestByEmail.has(receipt.targetEntityId)) {
          newestByEmail.set(receipt.targetEntityId, receipt);
        }
      }

      // Check admitted sources from run.input.sources (excluding transferred sources).
      const transferredMailIds = new Set(
        (transfersByRun[row.id] ?? []).flatMap((t) => {
          const parsed = mailTransferResultSchema.safeParse(t.result);
          return parsed.success
            ? parsed.data.sources.map((source) => source.orderMailId)
            : [];
        }),
      );
      const parsedInput = mailInputSourcesSchema.safeParse(row.input);
      if (parsedInput.success) {
        for (const source of parsedInput.data.sources) {
          if (transferredMailIds.has(source.orderMailId)) {
            continue;
          }
          if (!newestByEmail.has(source.orderMailId)) {
            outcomes.push({ kind: "mail_admitted_source", verified: false });
          }
        }
      }

      for (const [emailId, receipt] of newestByEmail) {
        if (
          !targetSettled({
            state: receipt.state,
            outcome: receipt.outcome,
            completedAt: receipt.targetCompletedAt,
            warning: receipt.warning,
          })
        ) {
          outcomes.push({ kind: "target_outcome", verified: false });
          continue;
        }
        const liveMail = liveEmailById.get(emailId);
        if (!liveMail) {
          outcomes.push({ kind: "target_outcome", verified: false });
          continue;
        }
        const judgmentKind = receipt.mailJudgmentKind;
        const verified =
          judgmentKind === "imported" || judgmentKind === "linked"
            ? liveMail.status === "completed" && linkedEmailIds.has(emailId)
            : judgmentKind === "unrelated"
              ? liveMail.status === "excluded" ||
                liveMail.status === "completed"
              : judgmentKind === "unresolved"
                ? false
                : liveMail.status === "completed" ||
                  liveMail.status === "excluded";
        outcomes.push({ kind: "target_outcome", verified });
      }
    } else if (row.purpose === "file_import") {
      const commitCheck = verifyCommitOps(commitsByRun[row.id] ?? []);
      outcomes.push(...commitCheck.targets);
      for (const receipt of targetOutcomesByRun[row.id] ?? []) {
        outcomes.push(verifyGenericOutcome(receipt));
      }
    } else if (row.purpose === "purchase_repair") {
      for (const { write } of repairWritesByRun[row.id] ?? []) {
        const canonicalPurchaseId = resolveLiveCanonicalId(
          write.purchaseId,
          identityById,
          "purchase",
        );
        const livePurchase = canonicalPurchaseId
          ? livePurchaseById.get(canonicalPurchaseId)
          : undefined;
        let verified = false;
        if (write.kind === "fill_from_billing") {
          verified =
            !!livePurchase &&
            canonicalPurchaseId !== null &&
            purchasesWithExpenses.has(canonicalPurchaseId);
        } else if (write.kind === "save_order_page") {
          const expectedOrderId = write.undo?.after?.orderId;
          verified =
            !!livePurchase &&
            (!hasText(expectedOrderId) || hasText(livePurchase.orderId));
        } else if (write.kind === "link_products") {
          const expenseCode = write.undo?.expenseShortcode;
          const liveExp = write.line?.expenseId
            ? liveExpenseById.get(write.line.expenseId)
            : isNonEmptyText(expenseCode)
              ? liveExpenseByShortcode.get(expenseCode)
              : undefined;
          verified =
            !!livePurchase &&
            !!liveExp &&
            liveExp.productId !== null &&
            liveProductById.has(liveExp.productId);
        } else if (write.kind === "save_product_cover") {
          const productCode = write.undo?.productShortcode;
          const prodRef = isNonEmptyText(productCode)
            ? identityByShortcode.get(productCode)
            : undefined;
          const canonicalProdId = resolveLiveCanonicalId(
            prodRef?.id,
            identityById,
            "product",
          );
          verified =
            canonicalProdId !== null &&
            liveProductById.has(canonicalProdId) &&
            productsWithAnyAttachment.has(canonicalProdId);
        }
        outcomes.push({ kind: "repair_write", verified });
      }

      for (const { purchaseId: pId, receipt } of itemizationsByRun[row.id] ??
        []) {
        const canonicalPurchaseId = resolveLiveCanonicalId(
          pId,
          identityById,
          "purchase",
        );
        const allExpensesLive =
          canonicalPurchaseId !== null &&
          livePurchaseById.has(canonicalPurchaseId) &&
          receipt.createdExpenseIds.length > 0 &&
          receipt.createdExpenseIds.every((expId) => {
            const exp = liveExpenseById.get(expId);
            if (!exp) return false;
            const expPurchase = resolveLiveCanonicalId(
              exp.purchaseId,
              identityById,
              "purchase",
            );
            return expPurchase === canonicalPurchaseId;
          });
        outcomes.push({ kind: "itemization", verified: allExpensesLive });
      }

      for (const fact of productFactsByRun[row.id] ?? []) {
        outcomes.push(verifyProductFact(fact));
      }

      const childCommitCheck = verifyCommitOps(
        childCommitsByParent[row.id] ?? [],
      );
      outcomes.push(...childCommitCheck.targets);

      for (const proposal of proposalsByRun[row.id] ?? []) {
        if (proposal.status === "applied") {
          const purchaseOk =
            proposal.purchaseId === null ||
            resolveLiveCanonicalId(
              proposal.purchaseId,
              identityById,
              "purchase",
            ) !== null;
          const productOk =
            proposal.productId === null ||
            resolveLiveCanonicalId(
              proposal.productId,
              identityById,
              "product",
            ) !== null;
          outcomes.push({
            kind: "repair_proposal",
            verified: purchaseOk && productOk,
          });
        }
      }

      for (const receipt of targetOutcomesByRun[row.id] ?? []) {
        outcomes.push(verifyGenericOutcome(receipt));
      }
    } else if (row.purpose === "product_enrichment") {
      for (const receipt of targetOutcomesByRun[row.id] ?? []) {
        outcomes.push(verifyGenericOutcome(receipt));
      }
      for (const fact of productFactsByRun[row.id] ?? []) {
        outcomes.push(verifyProductFact(fact));
      }
    } else {
      // purchase_validation
      for (const receipt of targetOutcomesByRun[row.id] ?? []) {
        outcomes.push(verifyGenericOutcome(receipt));
      }
    }

    return { ...row, outcomes };
  });
}
