import { entityRefKey, entitySchema } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import { parseEntityRef, type LedgerPartyId } from "@cubby/schemas/identifiers";
import { recordTrace, type RecordTrace } from "@cubby/schemas/observability";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  purchaseAssociatedEmailsSql,
  emailPurchaseAssociationsSql,
} from "~/domains/email/server/repo/email-sql";
import { reportRows } from "~/domains/observability/server/repo/query";
import { readRecordHops } from "~/domains/observability/server/repo/record-trace-hops";
import { buildRecordTracePresentation } from "~/domains/observability/server/repo/record-trace-presentation";
import {
  buildPurchaseTraceEvidence,
  readPurchaseTraceCatalog,
} from "~/domains/observability/server/repo/record-trace-purchase";
import { readPurchaseTraceImport } from "~/domains/observability/server/repo/record-trace-purchase-import";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { memberVisibleEntitySql } from "~/server/entity-kernel/repo/member-visible-entity";
import { createAppError } from "~/server/errors/app-error";
import { lookupEntityLabels } from "~/server/generic/shortcode/repo/shortcode-resolver";

const traceStages = recordTrace.shape.steps.element.shape.stage.enum;
const kind = entitySchema.enum;
const vocabulary = [
  [kind.transactionImport, traceStages.import, "Import batch"],
  [
    kind.sourceTransactionRecord,
    traceStages.evidence,
    "Statement row in import",
  ],
  [kind.email, traceStages.evidence, "Order email"],
  [kind.shopOrder, traceStages.evidence, "Shop order"],
  [kind.run, traceStages.run, "Processing run"],
  [kind.financialTransaction, traceStages.settlement, "Bank transaction"],
  [kind.purchase, traceStages.booking, "Booked purchase"],
  [kind.expense, traceStages.booking, "Expense line"],
  [kind.product, traceStages.catalog, "Product on expense"],
  [kind.vendor, traceStages.catalog, "Order vendor"],
  [kind.vendorAccount, traceStages.evidence, "Member vendor account"],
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
  referencesOnly = false,
): Promise<RecordTrace> {
  const isUuid = z.guid().safeParse(reference).success;
  const isShortcode = !isUuid && parseShortcode(reference) !== null;
  const rootQuery = isUuid
    ? sql`SELECT e.id FROM visible e WHERE e.id=${reference}::uuid`
    : isShortcode
      ? sql`SELECT e.id FROM visible e WHERE e.shortcode=upper(${reference})`
      : sql`
      SELECT e.id FROM visible e WHERE e.shortcode=upper(${reference})
      UNION
      SELECT e.id FROM visible e JOIN "Email" m ON m.id=e.id
      WHERE e.kind=${kind.email} AND ${notDeleted("m")} AND m."messageId"=${reference} AND m."ledgerPartyId"=${member}::uuid`;
  const rows = await reportRows(
    db,
    recordTrace.shape.steps.element.extend({
      id: z.guid(),
      entity: z.enum(shortcodeEntities),
      receiptEmail: z.boolean(),
      receiptEmailReceivedAt: z.iso.datetime().nullable(),
      receiptRun: z.boolean(),
    }),
    sql`WITH
    visible AS NOT MATERIALIZED (SELECT e.* FROM "Entity" e WHERE ${notDeleted("e")} AND ${memberVisibleEntitySql(member)}),
    root AS (${rootQuery}),
    seed_mail AS (
      SELECT m.id FROM "Email" m JOIN root r ON r.id=m.id WHERE ${notDeleted("m")} AND m."ledgerPartyId"=${member}::uuid
      UNION
      SELECT m.id FROM "Email" m JOIN root r ON r.id=m."runId" WHERE ${notDeleted("m")} AND m."ledgerPartyId"=${member}::uuid
    ),
    seed_rows AS (
      SELECT r.id, r."eventId" FROM "SourceTransactionRecord" r JOIN root rt ON rt.id=r.id WHERE ${notDeleted("r")}
      UNION
      SELECT r.id, r."eventId" FROM "SourceTransactionRecord" r JOIN root rt ON rt.id=r."batchId" WHERE ${notDeleted("r")}
      UNION
      SELECT r.id, r."eventId" FROM "SourceTransactionRecord" r
      JOIN "TransactionImportRecord" tir ON tir."statementRowId"=r.id
      JOIN root rt ON rt.id=tir."importId" WHERE ${notDeleted("r")}
    ),
    seed_occ AS (
      SELECT o.id, o."acceptedTransactionId" FROM "SourceTransactionRecord" o JOIN root r ON r.id=o.id WHERE o.id=o."eventId" AND o."retiredAt" IS NULL
      UNION
      SELECT o.id, o."acceptedTransactionId" FROM "SourceTransactionRecord" o JOIN seed_rows sr ON sr."eventId"=o.id WHERE o.id=o."eventId" AND o."retiredAt" IS NULL
    ),
    seed_tx AS (
      SELECT t.id FROM "FinancialTransaction" t JOIN root r ON r.id=t.id WHERE ${notDeleted("t")}
      UNION
      SELECT t.id FROM "FinancialTransaction" t JOIN seed_occ o ON o."acceptedTransactionId"=t.id WHERE ${notDeleted("t")}
    ),
    capture_edges AS NOT MATERIALIZED (
      SELECT o."shipmentId",c."emailId",c."shopOrderId" FROM "ShipmentObservation" o
      JOIN "ShipmentSourceCapture" c ON c.id=o."sourceCaptureId" WHERE o."supersededById" IS NULL
    ), seed_ship AS (
      SELECT id FROM root
      UNION
      SELECT c."shipmentId" FROM capture_edges c JOIN seed_mail m ON m.id=c."emailId"
      UNION
      SELECT c."shipmentId" FROM capture_edges c JOIN root r ON r.id=c."shopOrderId"
    ),
    run_lines AS (SELECT a."entityId" AS id FROM "AuditLog" a WHERE a."runId" IN (SELECT id FROM root) AND a."entityKind"=${kind.expense}),
    orders AS (
      SELECT p.id, p."runId" FROM "Purchase" p JOIN root r ON r.id=p.id WHERE ${notDeleted("p")}
      UNION
      SELECT p.id, p."runId" FROM "Purchase" p JOIN root r ON r.id=p."runId" WHERE ${notDeleted("p")}
      UNION
      SELECT p.id, p."runId" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId"=p.id JOIN root r ON r.id=e.id WHERE ${notDeleted("p")} AND ${notDeleted("e")}
      UNION
      SELECT p.id, p."runId" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId"=p.id JOIN root r ON r.id=e."productId" WHERE ${notDeleted("p")} AND ${notDeleted("e")}
      UNION
      SELECT p.id, p."runId" FROM "Purchase" p JOIN "Expense" e ON e."purchaseId"=p.id JOIN run_lines rl ON rl.id=e.id WHERE ${notDeleted("p")} AND ${notDeleted("e")}
      UNION
      SELECT p.id, p."runId" FROM "Purchase" p JOIN "Shipment" s ON s."purchaseId"=p.id JOIN seed_ship ss ON ss.id=s.id WHERE ${notDeleted("p")} AND ${notDeleted("s")}
      UNION
      SELECT p.id, p."runId" FROM "Purchase" p JOIN "ShopOrder" o ON o."linkedPurchaseId"=p.id JOIN root r ON r.id=o.id WHERE ${notDeleted("p")}
      UNION
      SELECT p.id, p."runId" FROM "Purchase" p
      JOIN (SELECT assoc."purchaseId" FROM "Email" JOIN seed_mail sm ON sm.id="Email".id CROSS JOIN LATERAL (${emailPurchaseAssociationsSql()}) assoc) a ON a."purchaseId"=p.id
      WHERE ${notDeleted("p")}
      UNION
      SELECT p.id, p."runId" FROM "Purchase" p JOIN "FinancialTransactionAllocation" a ON a."purchaseId"=p.id JOIN seed_tx st ON st.id=a."transactionId" WHERE ${notDeleted("p")} AND ${notDeleted("a")}
    ),
    charges AS (SELECT id FROM seed_tx UNION SELECT "transactionId" FROM "FinancialTransactionAllocation" a WHERE ${notDeleted("a")} AND a."purchaseId" IN (SELECT id FROM orders)
      UNION SELECT t.id FROM "FinancialTransaction" t JOIN "Expense" e ON e."bookingTransactionCode"=t.shortcode WHERE ${notDeleted("t")} AND ${notDeleted("e")} AND e.id IN (SELECT id FROM root)),
    occ AS (SELECT id FROM seed_occ UNION SELECT id FROM "SourceTransactionRecord" o WHERE o.id=o."eventId" AND o."retiredAt" IS NULL AND o."acceptedTransactionId" IN (SELECT id FROM charges)),
    observations AS (
      SELECT r.id, r."batchId" FROM "SourceTransactionRecord" r JOIN seed_rows sr ON sr.id=r.id WHERE ${notDeleted("r")}
      UNION
      SELECT r.id, r."batchId" FROM "SourceTransactionRecord" r JOIN occ o ON o.id=r."eventId" WHERE ${notDeleted("r")}
    ),
    lines AS (
      SELECT e.id, e."productId" FROM "Expense" e JOIN orders o ON o.id=e."purchaseId" WHERE ${notDeleted("e")}
      UNION
      SELECT e.id, e."productId" FROM "Expense" e JOIN root r ON r.id=e.id WHERE ${notDeleted("e")}
      UNION
      SELECT e.id, e."productId" FROM "Expense" e JOIN root r ON r.id=e."productId" WHERE ${notDeleted("e")}
      UNION
      SELECT e.id, e."productId" FROM "Expense" e JOIN run_lines rl ON rl.id=e.id WHERE ${notDeleted("e")}
      UNION
      SELECT e.id, e."productId" FROM "Expense" e JOIN "FinancialTransaction" t ON t.shortcode=e."bookingTransactionCode" JOIN charges c ON c.id=t.id WHERE ${notDeleted("e")}
    ),
    shipments AS (
      SELECT s.id FROM "Shipment" s JOIN seed_ship ss ON ss.id=s.id WHERE ${notDeleted("s")}
      UNION
      SELECT s.id FROM "Shipment" s JOIN orders o ON o.id=s."purchaseId" WHERE ${notDeleted("s")}
    ),
    captures AS (SELECT c.* FROM capture_edges c JOIN shipments s ON s.id=c."shipmentId"),
    order_mail AS (
      SELECT p.id AS "purchaseId", m.id, m."runId", m."receivedAt"
      FROM orders p CROSS JOIN LATERAL (${purchaseAssociatedEmailsSql(sql`p.id`)}) m WHERE m."ledgerPartyId"=${member}::uuid
    ),
    receipt_mail AS (
      SELECT m.id, m."runId", m."receivedAt" FROM order_mail m JOIN root r ON r.id=m."purchaseId"
      WHERE NOT ${referencesOnly}
    ),
    receipt_runs AS (
      SELECT "runId" FROM receipt_mail
      UNION SELECT p."runId" FROM orders p JOIN root r ON r.id=p.id WHERE NOT ${referencesOnly}
    ),
    mail AS (
      SELECT id, "runId" FROM order_mail
      UNION
      SELECT m.id, m."runId" FROM "Email" m JOIN root r ON r.id=m.id WHERE ${notDeleted("m")} AND m."ledgerPartyId"=${member}::uuid
      UNION
      SELECT m.id, m."runId" FROM "Email" m JOIN captures c ON c."emailId"=m.id WHERE ${notDeleted("m")} AND m."ledgerPartyId"=${member}::uuid
      UNION
      SELECT m.id, m."runId" FROM "Email" m JOIN root r ON r.id=m."runId" WHERE ${notDeleted("m")} AND m."ledgerPartyId"=${member}::uuid
    ),
    linked AS (SELECT id FROM root UNION SELECT id FROM orders UNION SELECT id FROM charges UNION SELECT id FROM occ UNION SELECT id FROM observations
      UNION SELECT "batchId" FROM observations UNION SELECT "importId" FROM "TransactionImportRecord" WHERE "statementRowId" IN (SELECT id FROM observations)
      UNION SELECT p."vendorId" FROM "Purchase" p JOIN orders o ON p.id=o.id
      UNION SELECT p."vendorAccountId" FROM "Purchase" p JOIN orders o ON p.id=o.id
      UNION SELECT id FROM lines UNION SELECT "productId" FROM lines UNION SELECT id FROM mail UNION SELECT "runId" FROM mail UNION SELECT "runId" FROM orders
      UNION SELECT id FROM "ShopOrder" WHERE "linkedPurchaseId" IN (SELECT id FROM orders) UNION SELECT id FROM shipments UNION SELECT "shopOrderId" FROM captures
      UNION SELECT a."runId" FROM "AuditLog" a JOIN lines l ON l.id=a."entityId" WHERE a."entityKind"=${kind.expense}),
    words(kind,stage,relation,position) AS (VALUES ${values})
    SELECT e.id,e.kind AS entity,e.shortcode,e.shortcode AS label,coalesce(w.stage,${traceStages.catalog}) AS stage,${isoTimestampSql(sql`e."createdAt"`)} AS at,
      CASE WHEN e.id IN (SELECT id FROM root) THEN ${"Selected record"} ELSE w.relation END AS relation,e.id IN (SELECT id FROM root) AS "isRoot",
      rm.id IS NOT NULL AS "receiptEmail", ${isoTimestampSql(sql`rm."receivedAt"`)} AS "receiptEmailReceivedAt",
      EXISTS (SELECT 1 FROM receipt_runs rr WHERE rr."runId"=e.id) AS "receiptRun"
    FROM linked l JOIN visible e ON e.id=l.id LEFT JOIN words w ON w.kind=e.kind
    LEFT JOIN receipt_mail rm ON rm.id=e.id
    ORDER BY w.position,e."createdAt",e.shortcode`,
  );
  if (rows.filter((row) => row.isRoot).length !== 1)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "No unique visible record matches this reference.",
    );
  const rootRow = rows.find((row) => row.isRoot)!;
  const fullPurchase = !referencesOnly && rootRow.entity === kind.purchase;
  const [origin, catalog, imported] = await Promise.all([
    referencesOnly
      ? null
      : readRecordHops(
          db,
          {
            entity: rootRow.entity,
            id: rootRow.id,
            shortcode: rootRow.shortcode,
          },
          member,
          { resolveLabels: false },
        ),
    fullPurchase ? readPurchaseTraceCatalog(db, rootRow.id, member) : null,
    fullPurchase ? readPurchaseTraceImport(db, rootRow.id, member) : undefined,
  ]);
  const labels = referencesOnly
    ? undefined
    : await lookupEntityLabels(db, [
        ...rows.map((row) => parseEntityRef(row.entity, row.id)),
        ...(origin?.labelRefs ?? []),
      ]);
  if (labels && origin) origin.applyLabels(labels);
  const entries = rows.map(
    ({ id, receiptEmail, receiptEmailReceivedAt, receiptRun, ...step }) => ({
      step: {
        ...step,
        label: labels?.get(entityRefKey(step.entity, id)) ?? step.shortcode,
      },
      receiptEmail,
      receiptEmailReceivedAt,
      receiptRun,
    }),
  );
  const steps = entries.map(({ step }) => step);
  const root = steps.find((step) => step.isRoot)!;
  const purchaseEvidence = catalog
    ? buildPurchaseTraceEvidence(entries, origin?.hops ?? [], catalog, imported)
    : undefined;
  const traceRoot = {
    entity: root.entity,
    shortcode: root.shortcode,
    label: root.label,
  };
  const hops = origin?.hops ?? [];
  return {
    root: traceRoot,
    steps,
    hops,
    fieldHops: origin?.fieldHops ?? [],
    ...(purchaseEvidence ? { purchaseEvidence } : {}),
    presentation: buildRecordTracePresentation({
      root: traceRoot,
      hops,
      purchaseEvidence,
    }),
  };
}
