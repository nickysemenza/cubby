import { suggestionStatus } from "@cubby/schemas/ai";
import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { costTypeSchema } from "@cubby/schemas/expense-fields";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import { externalIdKind } from "@cubby/schemas/external-id";
import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/kernel/stage";
import {
  type RunFindingRoutingKind,
  type preparedProductResolution,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/shared/sha256";
import { createLogger } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database, DrizzleTransaction } from "~/server/db";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { runFinding } from "~/server/db/retained-tables";
import { acceptedOrderLinesBoundToSql } from "~/server/domains/purchase-import/repo/accepted-order-read";
import { commitAcceptedSourceOrderReconciliation } from "~/server/domains/purchase-import/repo/reconciliation-accepted";
import { resolveRunFindingRow } from "~/server/domains/run/repo/run-finding";
import { householdWrite } from "~/server/kernel/api";

const log = createLogger("retained-product-reconsideration");
const affectedLine = z.object({
  sourceOrderId: z.uuid(),
  lineIndex: z.number().int().nonnegative(),
  productCode: z.string(),
  expenseCode: z.string(),
  findingId: z.uuid(),
  evidenceFingerprint: z.string(),
  reason: z.string(),
});

/** One authoritative new issuer SKU can revisit an older automatic abstention. */
async function affectedLines(
  db: Database,
  actor: ActorContext,
  productIds: readonly ProductId[],
) {
  const purchases = acceptedOrderLinesBoundToSql(
    (id) => sql`${id} IN (SELECT "entityId" FROM open_findings)`,
  );
  const { rows } = await repositoryQueries(db).execute<
    z.infer<typeof affectedLine>
  >(sql`
    WITH identifiers AS MATERIALIZED (
      SELECT issuer."vendorId", identifier."externalId", item.shortcode, item.name
      FROM "EntityExternalId" identifier
      JOIN "ExternalSource" issuer ON issuer.slug=identifier.source AND issuer.issuer
      JOIN "Product" item ON item.id=identifier."entityId" AND ${notDeleted("item")}
      WHERE identifier."entityId"=ANY(${columnArrayParam(productIds)})
        AND identifier."entityKind"=${entitySchema.enum.product} AND identifier.kind=${externalIdKind.enum.retailer_sku}
        AND ${notDeleted("identifier")}
        AND NOT EXISTS (
          SELECT 1 FROM "EntityExternalId" conflict
          WHERE conflict.source=identifier.source AND conflict."externalId"=identifier."externalId"
            AND conflict.kind IN (${externalIdKind.enum.retailer_sku},${externalIdKind.enum.asin}) AND conflict."entityId"<>identifier."entityId"
            AND ${notDeleted("conflict")}
        )
    ), open_findings AS MATERIALIZED (
      SELECT finding.* FROM ${runFinding} finding
      JOIN "LedgerParty" party ON party.id=finding."ledgerPartyId"
      JOIN "Purchase" target ON target.id=finding."entityId" AND ${notDeleted("target")}
      WHERE target."vendorId" IN (SELECT "vendorId" FROM identifiers)
        AND party."userId"=${actor.userId} AND ${notDeleted("party")}
        AND finding.active AND finding.status=${suggestionStatus.enum.pending}
        AND finding."entityKind"=${entitySchema.enum.purchase} AND finding.kind=${"product_unresolved" satisfies RunFindingRoutingKind}
        AND finding."proposedFix" IS NULL
    )
    SELECT DISTINCT line."sourceOrderId", line."lineIndex", item.shortcode AS "productCode",
      expense.shortcode AS "expenseCode", finding.id AS "findingId",
      finding."evidenceFingerprint", choice.value->>'reason' AS reason
    FROM ${purchases} line
    JOIN open_findings finding ON finding."entityId"=line."purchaseId"
    JOIN "SourceOrderObservation" observation ON observation.id=line."sourceOrderId"
      AND observation."ledgerPartyId"=finding."ledgerPartyId"
    JOIN "Expense" expense ON expense.id=line."expenseId" AND expense."purchaseId"=line."purchaseId"
      AND expense."lineKind"=${expenseLineKindSchema.enum.principal} AND expense."lineBasis"=${expenseLineBasisSchema.enum.item_line}
      AND expense."productId" IS NULL AND ${notDeleted("expense")}
    JOIN "RecordKey" purchase_owner ON purchase_owner."entityId"=line."purchaseId"
      AND purchase_owner.entity=${entitySchema.enum.purchase} AND purchase_owner."scopeKind"='purchaseEvent'
      AND purchase_owner."mergedAt" IS NULL AND purchase_owner."rejectedAt" IS NULL
    JOIN identifiers item ON item."vendorId"=observation."vendorId"
      AND item."externalId"=line.extraction->'candidate'->'lines'->line."lineIndex"->>'sku'
    JOIN LATERAL (
      SELECT d."actorKind",d.kind,d.value FROM "Decision" d
      WHERE d.channel=${decisionChannel.enum.assignment}
        AND d.subject IN ('purchaseEvent:'||purchase_owner."scopeKey",
          (SELECT 'purchaseEvent:'||f.key FROM "FactKey" f WHERE f."factKind"='orderObservation'
            AND f."factId"=observation.id::text
            AND f.key LIKE 'order:'||observation."ledgerPartyId"::text||':%' LIMIT 1))
        AND d.field='line:'||coalesce(observation."productBindings"->line."lineIndex"->>'stableLineId',line."lineIndex"::text)
      ORDER BY d.at DESC,d.id DESC LIMIT 1
    ) choice ON choice."actorKind"=${decisionActorKind.enum.system} AND choice.kind=${decisionKind.enum.set} AND choice.value->>'kind'=${"unresolved" satisfies z.infer<typeof preparedProductResolution>["kind"]}
    WHERE line."productId" IS NULL
      AND line.extraction->'candidate'->'lines'->line."lineIndex"->>'lineKind'=${expenseLineKindSchema.enum.principal}
      AND line.extraction->'candidate'->'lines'->line."lineIndex"->>'costType' IN (${costTypeSchema.enum.tools},${costTypeSchema.enum.materials})
      AND coalesce((line.extraction->'candidate'->'lines'->line."lineIndex"->>'amount')::numeric,0) >= 0
      AND lower(trim(item.name))=lower(trim(line.extraction->'candidate'->'lines'->line."lineIndex"->>'title'))
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" held
        WHERE held.subject='expense:'||expense.id::text AND held.channel=${decisionChannel.enum.assignment}
          AND held.field='productId' AND held."actorKind"=${decisionActorKind.enum.member}
      )
  `);
  return z.array(affectedLine).parse(rows);
}

export async function reconsiderRetainedImportProducts(
  db: Database,
  actor: ActorContext,
  productIds: readonly ProductId[],
) {
  if (!productIds.length) return;
  await householdWrite(db, async (database) => {
    for (const line of await affectedLines(database, actor, productIds)) {
      if (
        line.evidenceFingerprint !==
        (await sha256Hex(
          JSON.stringify({
            observationId: line.sourceOrderId,
            lineIndex: line.lineIndex,
            reason: line.reason,
          }),
        ))
      )
        continue;
      try {
        await withTransaction(database, async (tx) => {
          const applied = await commitAcceptedSourceOrderReconciliation(
            databaseForTransaction(tx),
            {
              sourceOrderId: line.sourceOrderId,
              resolution: {
                kind: "attach_only",
                lines: [
                  {
                    lineIndex: line.lineIndex,
                    expenseId: parseShortcodeFor("expense", line.expenseCode),
                    productId: parseShortcodeFor("product", line.productCode),
                  },
                ],
              },
            },
            { ...actor, channel: "system" },
          );
          if (applied.alreadyApplied) return;
          await resolveRunFindingRow(tx, line.findingId, {
            verdict: "correct",
            intent: "apply",
            authority: "automatic",
            actorUserId: null,
            status: "applied",
            metadata: {
              kind: "retained_product_identity",
              sourceOrderId: line.sourceOrderId,
              lineIndex: line.lineIndex,
            },
          });
        });
      } catch (error) {
        log.warn("Accepted source refused automatic Product binding", {
          sourceOrderId: line.sourceOrderId,
          findingId: line.findingId,
          error: scrubErrorMessage(String(error)),
        });
      }
    }
  });
}

/** Reconsideration takes the money gate only after the catalog transaction commits. */
export async function reconsiderRetainedImportProductsAfterCommit(
  tx: DrizzleTransaction,
  actor: ActorContext,
  productIds: ProductId[],
) {
  await runAfterCommit(tx, {
    key: `retained-import-products:${actor.userId}`,
    items: productIds,
    flush: (db, ids) =>
      reconsiderRetainedImportProducts(db, actor, [...new Set(ids)]).catch(
        (error) =>
          log.warn("Retained Product reconsideration failed", { error }),
      ),
  });
}
