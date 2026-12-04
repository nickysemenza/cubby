import type { ActorContext } from "@cubby/schemas/context";
import { dataCheck } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import { costTypeSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { externalIdKind } from "@cubby/schemas/external-id";
import {
  parseShortcodeFor,
  productId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/kernel/stage";
import {
  extractedPurchaseLine,
  type preparedProductResolution,
} from "@cubby/schemas/purchase-import";
import { createLogger } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database, DrizzleTransaction } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requestedRows } from "~/server/db/helpers/requested";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  externalIdKey,
  findProductsByExternalIds,
} from "~/server/domains/product/repo/find-by-external-ids";
import {
  acceptedOrderLinesForObservationsSql,
  orderScopeFactSql,
} from "~/server/domains/purchase-import/repo/accepted-order-read";
import { commitAcceptedSourceOrderReconciliation } from "~/server/domains/purchase-import/repo/reconciliation";
import { lineIdentifierRequests } from "~/server/domains/purchase-import/repo/writer-decisions";
import { expenseProductExpectedSql } from "~/server/domains/purchase/repo/purchase-evidence-policy";
import { householdWrite } from "~/server/kernel/api";

const log = createLogger("retained-product-reconsideration");
const affectedLine = z.object({
  sourceOrderId: z.uuid(),
  lineIndex: z.number().int().nonnegative(),
  productCode: z.string(),
  productId,
  expenseCode: z.string(),
  source: z.string(),
  retainedLine: extractedPurchaseLine,
});
type LearnedSku = { productId: ProductId; source: string; externalId: string };
type ReconsiderationTarget = ProductId | LearnedSku;

/** One authoritative new issuer SKU can revisit an older automatic abstention. */
async function affectedLines(
  db: Database,
  actor: ActorContext,
  targets: readonly ReconsiderationTarget[],
) {
  const requested = requestedRows(
    targets.map((target) =>
      typeof target === "string"
        ? { productId: target, source: null, externalId: null }
        : target,
    ),
    { productId: "uuid", source: "text", externalId: "text" },
    "requested_products",
  );
  const acceptedLines = acceptedOrderLinesForObservationsSql(sql`
    observation."ledgerPartyId" IN (SELECT id FROM "LedgerParty" party
      WHERE party."userId"=${actor.userId} AND ${notDeleted("party")})
    AND EXISTS (SELECT 1 FROM identifiers item WHERE item."vendorId"=observation."vendorId"
      AND observation.extraction#>'{candidate,lines}' @> jsonb_build_array(jsonb_build_object('sku', item."externalId")))
  `);
  const { rows } = await repositoryQueries(db).execute<
    z.infer<typeof affectedLine>
  >(sql`
    WITH identifiers AS MATERIALIZED (
      SELECT DISTINCT issuer."vendorId", identifier."externalId", identifier.source, item.id, item.shortcode, item.name
      FROM "EntityExternalId" identifier
      JOIN ${requested.from} ON ${requested.col("productId")}=identifier."entityId"
        AND (${requested.col("source")} IS NULL OR (
          ${requested.col("source")}=identifier.source AND ${requested.col("externalId")}=identifier."externalId"
        ))
      JOIN "ExternalSource" issuer ON issuer.slug=identifier.source AND issuer.issuer
      JOIN "Product" item ON item.id=identifier."entityId" AND ${notDeleted("item")}
      WHERE identifier."entityKind"=${entitySchema.enum.product} AND identifier.kind=${externalIdKind.enum.retailer_sku}
        AND ${notDeleted("identifier")}
        AND NOT EXISTS (
          SELECT 1 FROM "EntityExternalId" conflict
          WHERE conflict.source=identifier.source AND conflict."externalId"=identifier."externalId"
            AND conflict.kind IN (${externalIdKind.enum.retailer_sku},${externalIdKind.enum.asin}) AND conflict."entityId"<>identifier."entityId"
            AND ${notDeleted("conflict")}
        )
    )
    SELECT DISTINCT line."sourceOrderId", line."lineIndex", item.shortcode AS "productCode",
      item.id AS "productId", item.source, expense.shortcode AS "expenseCode",
      line.extraction->'candidate'->'lines'->line."lineIndex" AS "retainedLine"
    FROM ${acceptedLines} line
    JOIN "SourceOrderObservation" observation ON observation.id=line."sourceOrderId"
    JOIN "Purchase" target ON target.id=line."purchaseId" AND target."vendorId"=observation."vendorId" AND ${notDeleted("target")}
    JOIN "Expense" expense ON expense.id=line."expenseId" AND expense."purchaseId"=line."purchaseId"
      AND expense."productId" IS NULL AND ${notDeleted("expense")}
      AND ${expenseProductExpectedSql("expense")}
    JOIN "RecordKey" purchase_owner ON purchase_owner."entityId"=line."purchaseId"
      AND purchase_owner.entity=${entitySchema.enum.purchase} AND purchase_owner."scopeKind"='purchaseEvent'
      AND purchase_owner."mergedAt" IS NULL AND purchase_owner."rejectedAt" IS NULL
    JOIN identifiers item ON item."vendorId"=observation."vendorId"
      AND item."externalId"=line.extraction->'candidate'->'lines'->line."lineIndex"->>'sku'
    JOIN LATERAL (
      SELECT d."actorKind",d.kind,d.value FROM "Decision" d
      WHERE d.channel=${decisionChannel.enum.assignment}
        AND (d.subject='purchaseEvent:'||purchase_owner."scopeKey" OR d.subject IN (
          SELECT 'purchaseEvent:'||f.key FROM "FactKey" f WHERE f."factKind"='orderObservation'
            AND f."factId"=observation.id::text
            AND ${orderScopeFactSql}
        ))
        AND d.field='line:'||line."lineKey"
      ORDER BY d.at DESC,d.id DESC LIMIT 1
    ) choice ON choice."actorKind"=${decisionActorKind.enum.system} AND choice.kind=${decisionKind.enum.set} AND choice.value->>'kind'=${"unresolved" satisfies z.infer<typeof preparedProductResolution>["kind"]}
    WHERE line."productId" IS NULL
      AND line.extraction->'candidate'->'lines'->line."lineIndex"->>'lineKind'=${expenseLineKindSchema.enum.principal}
      AND line.extraction->'candidate'->'lines'->line."lineIndex"->>'costType' IN (${costTypeSchema.enum.tools},${costTypeSchema.enum.materials})
      AND coalesce((line.extraction->'candidate'->'lines'->line."lineIndex"->>'amount')::numeric,0) >= 0
      AND lower(trim(item.name))=lower(trim(line.extraction->'candidate'->'lines'->line."lineIndex"->>'title'))
      AND NOT EXISTS (
        SELECT 1 FROM "DataException" waiver WHERE waiver."entityId"=expense.id
          AND waiver."check"=${dataCheck.enum.expense_product_resolution}
      )
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" held
        WHERE held.subject='expense:'||expense.id::text AND held.channel=${decisionChannel.enum.assignment}
          AND held.field='productId' AND held."actorKind"=${decisionActorKind.enum.member}
      )
  `);
  return z.array(affectedLine).parse(rows);
}

async function reconsiderRetainedImportProducts(
  db: Database,
  actor: ActorContext,
  targets: readonly ReconsiderationTarget[],
) {
  await householdWrite(db, async (database) => {
    const candidates = (await affectedLines(database, actor, targets)).map(
      (line) => ({
        line,
        requests: lineIdentifierRequests(line.source, line.retainedLine),
      }),
    );
    const owners = await findProductsByExternalIds(
      database,
      candidates.flatMap(({ requests }) => requests),
    );
    for (const { line, requests } of candidates) {
      if (
        requests.some((request) =>
          owners
            .get(externalIdKey(request))
            ?.some((owner) => owner.id !== line.productId),
        )
      )
        continue;
      try {
        await commitAcceptedSourceOrderReconciliation(
          database,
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
      } catch (error) {
        log.warn("Accepted source refused automatic Product binding", {
          sourceOrderId: line.sourceOrderId,
          lineIndex: line.lineIndex,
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
  targets: ReconsiderationTarget[],
) {
  await runAfterCommit(tx, {
    key: `retained-import-products:${actor.userId}`,
    items: targets,
    flush: (db, targets) =>
      reconsiderRetainedImportProducts(db, actor, targets).catch((error) =>
        log.warn("Retained Product reconsideration failed", { error }),
      ),
  });
}
