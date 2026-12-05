import { entityRefKey, entitySchema } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import { parseEntityRef, type LedgerPartyId } from "@cubby/schemas/identifiers";
import { recordTrace, type RecordTrace } from "@cubby/schemas/observability";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  purchaseAssociatedEmailsSql,
  emailPurchaseAssociationsSql,
} from "~/server/domains/email/repo/email-sql";
import { reportRows } from "~/server/domains/observability/repo/query";
import { createAppError } from "~/server/errors/app-error";
import { lookupEntityLabels } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { isoText } from "~/server/kernel/sql-time";

const traceStages = recordTrace.shape.steps.element.shape.stage.enum;
const kind = entitySchema.enum;
const vocabulary = [
  [kind.transactionImport, traceStages.import, "Import batch"],
  [
    kind.sourceTransactionRecord,
    traceStages.evidence,
    "Statement row in import",
  ],
  [
    kind.sourceOccurrence,
    traceStages.evidence,
    "Transaction observed on statement",
  ],
  [kind.email, traceStages.evidence, "Order email"],
  [kind.shopOrder, traceStages.evidence, "Shop order"],
  [kind.run, traceStages.run, "Processing run"],
  [kind.financialTransaction, traceStages.settlement, "Bank transaction"],
  [kind.purchase, traceStages.booking, "Booked purchase"],
  [kind.expense, traceStages.booking, "Expense line"],
  [kind.product, traceStages.catalog, "Product on expense"],
  [kind.shipment, traceStages.fulfillment, "Shipment for purchase"],
] as const;
const values = sql.join(
  vocabulary.map(
    ([entity, stage, relation], index) =>
      sql`(${entity}::text,${stage}::text,${relation}::text,${index}::int)`,
  ),
  sql`,`,
);
export async function readRecordTrace(
  db: Database,
  reference: string,
  member: LedgerPartyId | null,
): Promise<RecordTrace> {
  const rows = await reportRows(
    db,
    recordTrace.shape.steps.element.extend({
      id: z.guid(),
      entity: z.enum(shortcodeEntities),
    }),
    sql`WITH
    visible AS NOT MATERIALIZED (SELECT e.* FROM "Entity" e WHERE ${notDeleted("e")}
      AND (e.kind<>${kind.email} OR EXISTS(SELECT FROM "Email" m WHERE ${notDeleted("m")} AND m.id=e.id AND m."ledgerPartyId"=${member}::uuid))
      AND (e.kind<>${kind.shopOrder} OR EXISTS(SELECT FROM "ShopOrder" o WHERE ${notDeleted("o")} AND o.id=e.id AND o."ledgerPartyId"=${member}::uuid))
      AND (e.kind<>${kind.run} OR EXISTS(SELECT FROM "Run" r WHERE ${notDeleted("r")} AND r.id=e.id AND (r."ledgerPartyId" IS NULL OR r."ledgerPartyId"=${member}::uuid)))),
    root AS (SELECT e.id FROM visible e WHERE e.shortcode=upper(${reference}) OR e.id=${z.guid().safeParse(reference).success ? reference : null}::uuid
      OR (e.kind=${kind.email} AND EXISTS(SELECT FROM "Email" m WHERE ${notDeleted("m")} AND m.id=e.id AND m."messageId"=${reference} AND m."ledgerPartyId"=${member}::uuid))),
    seed_mail AS (SELECT m.id FROM "Email" m WHERE ${notDeleted("m")} AND m."ledgerPartyId"=${member}::uuid
      AND (m.id IN (SELECT id FROM root) OR m."runId" IN (SELECT id FROM root))),
    seed_rows AS (SELECT r.* FROM "SourceTransactionRecord" r WHERE ${notDeleted("r")} AND
      (r.id IN (SELECT id FROM root) OR r."batchId" IN (SELECT id FROM root) OR r.id IN (SELECT "statementRowId" FROM "TransactionImportRecord" WHERE "importId" IN (SELECT id FROM root)))),
    seed_occ AS (SELECT o.* FROM "SourceOccurrence" o WHERE ${notDeleted("o")} AND (o.id IN (SELECT id FROM root) OR o.id IN (SELECT "occurrenceId" FROM seed_rows))),
    seed_tx AS (SELECT t.id FROM "FinancialTransaction" t WHERE ${notDeleted("t")} AND (t.id IN (SELECT id FROM root) OR t.id IN (SELECT "acceptedTransactionId" FROM seed_occ))),
    capture_edges AS NOT MATERIALIZED (
      SELECT o."shipmentId",c."emailId",c."shopOrderId" FROM "ShipmentObservation" o
      JOIN "ShipmentSourceCapture" c ON c.id=o."sourceCaptureId" WHERE o."supersededById" IS NULL
    ), seed_ship AS (SELECT id FROM root UNION SELECT "shipmentId" FROM capture_edges
      WHERE "emailId" IN (SELECT id FROM seed_mail) OR "shopOrderId" IN (SELECT id FROM root)),
    run_lines AS (SELECT a."entityId" AS id FROM "AuditLog" a WHERE a."runId" IN (SELECT id FROM root) AND a."entityKind"=${kind.expense}),
    orders AS (SELECT p.* FROM "Purchase" p WHERE ${notDeleted("p")} AND (
      p.id IN (SELECT id FROM root) OR p."runId" IN (SELECT id FROM root)
      OR p.id IN (SELECT "purchaseId" FROM "Expense" e WHERE ${notDeleted("e")} AND (e.id IN (SELECT id FROM root) OR e."productId" IN (SELECT id FROM root) OR e.id IN (SELECT id FROM run_lines)))
      OR p.id IN (SELECT "purchaseId" FROM "Shipment" s WHERE ${notDeleted("s")} AND s.id IN (SELECT id FROM seed_ship))
      OR p.id IN (SELECT "linkedPurchaseId" FROM "ShopOrder" o WHERE o.id IN (SELECT id FROM root))
      OR p.id IN (SELECT assoc."purchaseId" FROM "Email" CROSS JOIN LATERAL (${emailPurchaseAssociationsSql()}) assoc WHERE "Email".id IN (SELECT id FROM seed_mail))
      OR p.id IN (SELECT "purchaseId" FROM "FinancialTransactionAllocation" a WHERE ${notDeleted("a")} AND a."transactionId" IN (SELECT id FROM seed_tx)))),
    charges AS (SELECT id FROM seed_tx UNION SELECT "transactionId" FROM "FinancialTransactionAllocation" a WHERE ${notDeleted("a")} AND a."purchaseId" IN (SELECT id FROM orders)
      UNION SELECT t.id FROM "FinancialTransaction" t JOIN "Expense" e ON e."bookingTransactionCode"=t.shortcode WHERE ${notDeleted("t")} AND ${notDeleted("e")} AND e.id IN (SELECT id FROM root)),
    occ AS (SELECT id FROM seed_occ UNION SELECT id FROM "SourceOccurrence" o WHERE ${notDeleted("o")} AND o."acceptedTransactionId" IN (SELECT id FROM charges)),
    observations AS (SELECT r.id,r."batchId" FROM "SourceTransactionRecord" r WHERE ${notDeleted("r")} AND (r.id IN (SELECT id FROM seed_rows) OR r."occurrenceId" IN (SELECT id FROM occ))),
    lines AS (SELECT e.id,e."productId" FROM "Expense" e WHERE ${notDeleted("e")} AND (e."purchaseId" IN (SELECT id FROM orders) OR e.id IN (SELECT id FROM root)
      OR e."productId" IN (SELECT id FROM root) OR e.id IN (SELECT id FROM run_lines) OR e."bookingTransactionCode" IN (SELECT shortcode FROM "FinancialTransaction" WHERE id IN (SELECT id FROM charges)))),
    shipments AS (SELECT s.id FROM "Shipment" s WHERE ${notDeleted("s")} AND (s.id IN (SELECT id FROM seed_ship) OR s."purchaseId" IN (SELECT id FROM orders))),
    captures AS (SELECT c.* FROM capture_edges c JOIN shipments s ON s.id=c."shipmentId"),
    mail AS (SELECT m.id,m."runId" FROM orders p CROSS JOIN LATERAL (${purchaseAssociatedEmailsSql(sql`p.id`)}) m WHERE m."ledgerPartyId"=${member}::uuid
      UNION SELECT id,"runId" FROM "Email" WHERE ${notDeleted("Email")} AND "ledgerPartyId"=${member}::uuid AND (id IN (SELECT id FROM root) OR id IN (SELECT "emailId" FROM captures) OR "runId" IN (SELECT id FROM root))),
    linked AS (SELECT id FROM root UNION SELECT id FROM orders UNION SELECT id FROM charges UNION SELECT id FROM occ UNION SELECT id FROM observations
      UNION SELECT "batchId" FROM observations UNION SELECT "importId" FROM "TransactionImportRecord" WHERE "statementRowId" IN (SELECT id FROM observations)
      UNION SELECT id FROM lines UNION SELECT "productId" FROM lines UNION SELECT id FROM mail UNION SELECT "runId" FROM mail UNION SELECT "runId" FROM orders
      UNION SELECT id FROM "ShopOrder" WHERE "linkedPurchaseId" IN (SELECT id FROM orders) UNION SELECT id FROM shipments UNION SELECT "shopOrderId" FROM captures
      UNION SELECT a."runId" FROM "AuditLog" a JOIN lines l ON l.id=a."entityId" WHERE a."entityKind"=${kind.expense}),
    words(kind,stage,relation,position) AS (VALUES ${values})
    SELECT e.id,e.kind AS entity,e.shortcode,e.shortcode AS label,coalesce(w.stage,${traceStages.catalog}) AS stage,${isoText(sql`e."createdAt"`)} AS at,
      CASE WHEN e.id IN (SELECT id FROM root) THEN ${"Selected record"} ELSE w.relation END AS relation,e.id IN (SELECT id FROM root) AS "isRoot"
    FROM linked l JOIN visible e ON e.id=l.id LEFT JOIN words w ON w.kind=e.kind ORDER BY w.position,e."createdAt",e.shortcode`,
  );
  if (rows.filter((row) => row.isRoot).length !== 1)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "No unique visible record matches this reference.",
    );
  const labels = await lookupEntityLabels(
    db,
    rows.map((row) => parseEntityRef(row.entity, row.id)),
  );
  const steps = rows.map(({ id, ...step }) => ({
    ...step,
    label: labels.get(entityRefKey(step.entity, id)) ?? step.shortcode,
  }));
  const root = steps.find((step) => step.isRoot)!;
  return {
    root: { entity: root.entity, shortcode: root.shortcode, label: root.label },
    steps,
  };
}
