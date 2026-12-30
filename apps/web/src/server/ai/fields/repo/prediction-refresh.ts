import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { answerProducer } from "@cubby/schemas/field-provenance";
import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sql } from "drizzle-orm";

import { refreshPaymentEvidence } from "~/domains/financial-transaction/server/repo/spending-predictions";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { getBackgroundQueue } from "~/server/cf-env";
import type { Database, DrizzleTransaction } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { AuditEntryInput } from "~/server/generic/audit-log/repo/audit-log";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  enqueueBackgroundJobs,
} from "~/server/worker/background-jobs";

import { categoryPrecedentPeers, type PrecedentChange } from "./precedents";

const log = createLogger("taxonomy-refresh");
const paymentFacts = [
  "merchant",
  "rawDescription",
  "sourceCategory",
  "notes",
  "kind",
  "status",
  "postedDate",
  "transactionDate",
  "accountId",
  "sourceRefs",
];
const statementFacts = [
  "currentObservationId",
  "reviewState",
  "disposition",
  "supersededByEventId",
  "replacementObservationId",
  "withdrawnAt",
  "retiredAt",
  "accountId",
  "identityProof",
];

const inputs = {
  productCategory: [
    "name",
    "parentId",
    "groupOnly",
    "aliases",
    "description",
    "sortOrder",
  ],
  spendingCategory: ["name", "parentId", "groupOnly"],
  linkedSpending: [
    "name",
    "parentId",
    "feature",
    "emoji",
    "spendingCategoryMode",
    "spendingCategoryId",
  ],
} as const;

type Catalog = keyof typeof inputs;

/** A category a person set is evidence for the brand's other Products. Ask
 * again only where Cubby already answered; the answers wait for review and
 * never reach this writer path, so one refresh cannot start another. */
export async function refreshCategoryPrecedents(
  db: Database | DrizzleTransaction,
  items: PrecedentChange[],
) {
  if (!items.length || !getBackgroundQueue()) return;
  await runAfterCommit(db, {
    key: "product:category-precedents",
    items,
    flush: async (committed, changes) => {
      try {
        const rows = await categoryPrecedentPeers(committed, changes);
        const sent = await enqueueBackgroundJobs(
          rows.map(({ id }) => ({
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "field_fill",
            entity: "product",
            recordId: id,
            fields: ["categoryId"],
          })),
        );
        if (sent && rows.length >= 10)
          log.info("field_fill_batch_enqueued", {
            producer: "category_precedents",
            queued: rows.length,
            sources: { product: new Set(changes.map((c) => c.productId)).size },
            targets: { product: rows.length },
          });
      } catch (error) {
        log.error("category_precedent_refresh_failed", {
          error: getErrorMessage(error),
        });
      }
    },
  });
}

/** Moves, renames and removals change which precedents a brand's Products
 * read. Category edits arrive with their Decision instead, because confirming
 * the current value changes no audited column. */
function precedentChange({
  entityId: productId,
  action,
  changes,
}: AuditEntryInput): PrecedentChange[] {
  if (action === "delete") return [{ productId }];
  if (action !== "update" || !changes) return [];
  const prior = "brandId" in changes ? changes.brandId.from : null;
  if (typeof prior === "string") return [{ productId, priorBrandId: prior }];
  return ["brandId", "name", "carriedOver"].some((key) =>
    Object.hasOwn(changes, key),
  )
    ? [{ productId }]
    : [];
}

const groupInputs = ["name", "brandId", "categoryId", "size", "color"];

/** A new Product, or one whose identity words changed, is grouped again. */
async function refreshProductGroups(
  db: Database | DrizzleTransaction,
  items: ProductId[],
) {
  if (!items.length) return;
  await runAfterCommit(db, {
    key: "product:groups",
    items,
    flush: async (_db, ids) => {
      try {
        await enqueueBackgroundJobs(
          [...new Set(ids)].map((productId) => ({
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "product_group",
            productId,
          })),
        );
      } catch (error) {
        log.error("product_group_refresh_failed", {
          error: getErrorMessage(error),
        });
      }
    },
  });
}

/** Payment, Product and category writes, including merges and removals, report their actual
 * changed columns here. Do no roster reads inside the writer transaction. */
export async function refreshPredictionInputs(
  db: Database | DrizzleTransaction,
  actor: ActorContext,
  entries: readonly AuditEntryInput[],
) {
  if (!getBackgroundQueue()) return;
  const payments: {
    entity: "sourceTransactionRecord" | "financialTransaction";
    id: string;
  }[] = [];
  const items: (Catalog | { vendorId: string })[] = [];
  const precedents: PrecedentChange[] = [];
  const grouped: ProductId[] = [];
  for (const entry of entries) {
    const { entityKind, entityId, action, changes } = entry;
    if (entityKind === "product") {
      precedents.push(...precedentChange(entry));
      if (
        action === "create" ||
        (action === "update" &&
          changes &&
          groupInputs.some((key) => Object.hasOwn(changes, key)))
      )
        grouped.push(parseEntityId("product", entityId));
      continue;
    }
    if (
      (entityKind === "financialTransaction" ||
        entityKind === "sourceTransactionRecord") &&
      action === "update" &&
      changes
    ) {
      if (
        entityKind === "financialTransaction" &&
        paymentFacts.some((key) => Object.hasOwn(changes, key))
      )
        payments.push({ entity: entityKind, id: entityId });
      if (entityKind !== "sourceTransactionRecord") continue;
      if ("acceptedTransactionId" in changes) {
        for (const id of [
          changes.acceptedTransactionId.from,
          changes.acceptedTransactionId.to,
        ])
          if (typeof id === "string")
            payments.push({ entity: "financialTransaction", id });
      } else if (statementFacts.some((key) => Object.hasOwn(changes, key)))
        payments.push({ entity: entityKind, id: entityId });

      continue;
    }
    if (
      entityKind === "vendor" &&
      action === "update" &&
      changes &&
      (Object.hasOwn(changes, "spendingProfile") ||
        Object.hasOwn(changes, "defaultSpendingCategoryId"))
    ) {
      items.push({ vendorId: entityId });
      continue;
    }
    if (entityKind !== "productCategory" && entityKind !== "spendingCategory")
      continue;
    const affects = (catalog: Catalog) =>
      action !== "update" ||
      !changes ||
      inputs[catalog].some((key) => Object.hasOwn(changes, key));
    if (affects(entityKind)) items.push(entityKind);
    if (
      entityKind === "productCategory" &&
      action !== "create" &&
      affects("linkedSpending")
    )
      items.push("linkedSpending");
  }
  if (payments.length) await refreshPaymentEvidence(db, payments);
  await refreshCategoryPrecedents(db, precedents);
  await refreshProductGroups(db, grouped);
  if (!items.length) return;
  await runAfterCommit(db, {
    key: "taxonomy:predictions",
    items,
    flush: async (_db, changes) => {
      const catalogs = new Set<Catalog>();
      const vendorIds = new Set<string>();
      for (const change of changes) {
        if (typeof change === "string") catalogs.add(change);
        else vendorIds.add(change.vendorId);
      }
      try {
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "taxonomy_refresh",
          catalogs: [...catalogs],
          ...(vendorIds.size && !catalogs.has("spendingCategory")
            ? { vendorIds: [...vendorIds] }
            : {}),
          userId: actor.userId,
          channel: actor.channel,
          parentRunId: actor.runId,
        });
      } catch (error) {
        log.error("taxonomy_refresh_failed", { error: getErrorMessage(error) });
      }
    },
  });
}

export async function previousCategoryAnswers(
  db: Database,
  slots: readonly { entity: string; field: string; linkedOnly: boolean }[],
  linkedProducts: boolean,
  vendorIds: readonly string[],
) {
  if (!slots.length) return [];
  const { rows } = await repositoryQueries(db).execute<{
    entity: string;
    field: string;
    ids: string[];
  }>(sql`
    SELECT e.kind AS entity, a.field, array_agg(DISTINCT e.shortcode ORDER BY e.shortcode) AS ids
    FROM jsonb_to_recordset(${JSON.stringify(slots)}::jsonb) AS slot(entity text, field text, "linkedOnly" boolean)
    JOIN "Entity" e ON e.kind=slot.entity
    JOIN "Answer" a ON a.field=slot.field AND a."recordKey" = e.kind || ':' || e.id
    WHERE ${notDeleted("e")}
      AND a.feature = ${FIELD_SUGGESTION_FEATURE.feature} AND a.producer = ${answerProducer.enum.model}
      AND (NOT slot."linkedOnly" OR (e.kind,e.id) IN (
        SELECT subject.kind,subject.id
        FROM "Expense" line
        LEFT JOIN "Product" g ON g.id=line."productId" AND ${notDeleted("g")}
        LEFT JOIN "Purchase" p ON p.id=line."purchaseId" AND ${notDeleted("p")}
        CROSS JOIN LATERAL (VALUES (${entitySchema.enum.expense}::text,line.id),(${entitySchema.enum.purchase}::text,p.id),(${entitySchema.enum.vendor}::text,p."vendorId")) subject(kind,id)
        WHERE ${notDeleted("line")} AND (
          (${linkedProducts} AND g."categoryId" IS NOT NULL)
          OR (p."vendorId" = ANY(${uuidArrayParam([...vendorIds])}) AND subject.kind <> ${entitySchema.enum.vendor})
        )
      ))
    GROUP BY e.kind, a.field ORDER BY e.kind, a.field`);
  return rows;
}
