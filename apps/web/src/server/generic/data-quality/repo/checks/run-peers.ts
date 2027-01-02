import { entitySchema } from "@cubby/schemas/entity";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";

const idsOf = (writes: readonly DerivedWrite[], table: string): string[] =>
  canonicalUuids(
    writes.flatMap((write) => (write.table === table ? write.ids : [])),
  );

const prevUuidsOf = (
  writes: readonly DerivedWrite[],
  table: string,
  column: string,
): string[] =>
  canonicalUuids(
    writes.flatMap((write) =>
      write.table === table ? (write.previous?.[column] ?? []) : [],
    ),
  );

const prevTextOf = (
  writes: readonly DerivedWrite[],
  table: string,
  column: string,
): string[] => [
  ...new Set(
    writes.flatMap((write) =>
      write.table === table ? (write.previous?.[column] ?? []) : [],
    ),
  ),
];

function extractPrefixedUuid(values: readonly string[], prefix: string) {
  return canonicalUuids(
    values.flatMap((value) =>
      value.startsWith(prefix) ? [value.slice(prefix.length)] : [],
    ),
  );
}

/**
 * Narrow completed unretired Runs whose `run_target_outcomes` verification
 * reads any of the written target rows. Mirrors `checks/run.ts` without
 * sweeping unrelated completed Runs.
 */
export async function runQualityPeers(
  db: Database,
  writes: readonly DerivedWrite[],
  limit: number,
): Promise<string[]> {
  if (!writes.length) return [];

  const purchaseIds = idsOf(writes, "Purchase");
  const expenseIds = idsOf(writes, "Expense");
  const productIds = idsOf(writes, "Product");
  const emailIds = idsOf(writes, "Email");
  const emailLinkIds = idsOf(writes, "EmailPurchaseLink");
  const obsIds = idsOf(writes, "SourceOrderObservation");
  const shipmentIds = idsOf(writes, "Shipment");
  const shipObsIds = idsOf(writes, "ShipmentObservation");
  const shipObsCapIds = idsOf(writes, "ShipmentObservationCapture");
  const shipCapIds = idsOf(writes, "ShipmentSourceCapture");
  const attIds = idsOf(writes, "EntityAttachment");
  const extIds = idsOf(writes, "EntityExternalId");
  const invIds = idsOf(writes, "InventoryEntry");
  const imageIds = idsOf(writes, "Image");
  const locatorIds = idsOf(writes, "BrowserOrderLocator");
  const decisionIds = idsOf(writes, "Decision");

  const prevDecisionSubjects = prevTextOf(writes, "Decision", "subject");
  const prevRepairRunIds = extractPrefixedUuid(
    prevDecisionSubjects,
    "repairWrite:",
  );
  const prevItemizationPurchaseIds = extractPrefixedUuid(
    prevDecisionSubjects,
    "purchaseItemization:",
  );
  const prevRunIds = canonicalUuids([
    ...prevUuidsOf(writes, "SourceOrderObservation", "runId"),
    ...prevUuidsOf(writes, "Purchase", "runId"),
    ...prevRepairRunIds,
  ]);
  const prevPurchaseIds = canonicalUuids([
    ...prevUuidsOf(writes, "Expense", "purchaseId"),
    ...prevUuidsOf(writes, "EmailPurchaseLink", "purchaseId"),
    ...prevUuidsOf(writes, "SourceOrderObservation", "purchaseId"),
    ...prevUuidsOf(writes, "Shipment", "purchaseId"),
    ...prevUuidsOf(writes, "BrowserOrderLocator", "purchaseId"),
    ...prevItemizationPurchaseIds,
  ]);
  const prevProductIds = canonicalUuids([
    ...prevUuidsOf(writes, "Expense", "productId"),
    ...prevUuidsOf(writes, "EntityAttachment", "entityId"),
    ...prevUuidsOf(writes, "EntityExternalId", "entityId"),
    ...prevUuidsOf(writes, "InventoryEntry", "productId"),
  ]);
  const prevEmailIds = canonicalUuids([
    ...prevUuidsOf(writes, "EmailPurchaseLink", "emailId"),
    ...prevUuidsOf(writes, "SourceOrderObservation", "emailId"),
    ...prevUuidsOf(writes, "ShipmentSourceCapture", "emailId"),
  ]);
  const prevShipmentIds = prevUuidsOf(
    writes,
    "ShipmentObservation",
    "shipmentId",
  );
  const prevCaptureIds = canonicalUuids([
    ...prevUuidsOf(writes, "ShipmentObservation", "sourceCaptureId"),
    ...prevUuidsOf(writes, "ShipmentObservationCapture", "captureId"),
  ]);
  const prevImageIds = prevUuidsOf(writes, "EntityAttachment", "imageId");
  const prevLocatorOrderKeys = prevTextOf(
    writes,
    "BrowserOrderLocator",
    "orderKey",
  );
  const prevLocatorVendorIds = prevUuidsOf(
    writes,
    "BrowserOrderLocator",
    "vendorId",
  );
  const prevLocatorPartyIds = prevUuidsOf(
    writes,
    "BrowserOrderLocator",
    "ledgerPartyId",
  );

  const { rows } = await unwrapDb(db).execute<{ id: string }>(sql`
    WITH written_locators AS MATERIALIZED (
      SELECT l.id, l."ledgerPartyId", l."vendorId", l."orderKey", l."purchaseId"
      FROM "BrowserOrderLocator" l
      WHERE l.id = ANY(${uuidArrayParam(locatorIds)})
    ),
    prev_locator_vendors AS MATERIALIZED (
      SELECT id FROM unnest(${uuidArrayParam(prevLocatorVendorIds)}) AS id
      UNION
      SELECT e."mergedIntoId" FROM "Entity" e
      WHERE e.id = ANY(${uuidArrayParam(prevLocatorVendorIds)}) AND e."mergedIntoId" IS NOT NULL
      UNION
      SELECT e.id FROM "Entity" e
      WHERE e."mergedIntoId" = ANY(${uuidArrayParam(prevLocatorVendorIds)})
    ),
    written_locator_vendors AS MATERIALIZED (
      SELECT wl."vendorId" AS id FROM written_locators wl
      UNION
      SELECT e."mergedIntoId" FROM "Entity" e
      WHERE e.id IN (SELECT "vendorId" FROM written_locators) AND e."mergedIntoId" IS NOT NULL
      UNION
      SELECT e.id FROM "Entity" e
      WHERE e."mergedIntoId" IN (SELECT "vendorId" FROM written_locators)
    ),
    written_decisions AS MATERIALIZED (
      SELECT d.subject, d.slot, d.field, d.value
      FROM "Decision" d
      WHERE d.id = ANY(${uuidArrayParam(decisionIds)})
    ),
    seed_captures AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(shipCapIds)}) AS id
      UNION
      SELECT unnest(${uuidArrayParam(prevCaptureIds)}) AS id
      UNION
      SELECT o."sourceCaptureId" FROM "ShipmentObservation" o
      WHERE o.id = ANY(${uuidArrayParam(shipObsIds)})
      UNION
      SELECT oc."captureId" FROM "ShipmentObservationCapture" oc
      WHERE oc.id = ANY(${uuidArrayParam(shipObsCapIds)})
    ),
    seed_shipments AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(shipmentIds)}) AS id
      UNION
      SELECT unnest(${uuidArrayParam(prevShipmentIds)}) AS id
      UNION
      SELECT o."shipmentId" FROM "ShipmentObservation" o
      WHERE o.id = ANY(${uuidArrayParam(shipObsIds)})
         OR o."sourceCaptureId" IN (SELECT id FROM seed_captures)
      UNION
      SELECT o."shipmentId"
      FROM "ShipmentObservationCapture" oc
      JOIN "ShipmentObservation" o ON o.id = oc."observationId"
      WHERE oc.id = ANY(${uuidArrayParam(shipObsCapIds)})
         OR oc."captureId" IN (SELECT id FROM seed_captures)
    ),
    all_shipments AS MATERIALIZED (
      SELECT id FROM seed_shipments
      UNION
      SELECT e."mergedIntoId" FROM "Entity" e
      WHERE e.id IN (SELECT id FROM seed_shipments) AND e."mergedIntoId" IS NOT NULL
      UNION
      SELECT e.id FROM "Entity" e
      WHERE e."mergedIntoId" IN (SELECT id FROM seed_shipments)
    ),
    shipment_captures AS MATERIALIZED (
      SELECT id FROM seed_captures
      UNION
      SELECT o."sourceCaptureId" FROM "ShipmentObservation" o
      WHERE o."shipmentId" IN (SELECT id FROM all_shipments)
      UNION
      SELECT oc."captureId"
      FROM "ShipmentObservation" o
      JOIN "ShipmentObservationCapture" oc ON oc."observationId" = o.id
      WHERE o."shipmentId" IN (SELECT id FROM all_shipments)
    ),
    seed_purchases AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(purchaseIds)}) AS id
      UNION
      SELECT unnest(${uuidArrayParam(prevPurchaseIds)}) AS id
      UNION
      SELECT e."purchaseId" FROM "Expense" e
      WHERE e.id = ANY(${uuidArrayParam(expenseIds)}) AND e."purchaseId" IS NOT NULL
      UNION
      SELECT l."purchaseId" FROM "EmailPurchaseLink" l
      WHERE l.id = ANY(${uuidArrayParam(emailLinkIds)})
      UNION
      SELECT o."purchaseId" FROM "SourceOrderObservation" o
      WHERE o.id = ANY(${uuidArrayParam(obsIds)}) AND o."purchaseId" IS NOT NULL
      UNION
      SELECT s."purchaseId" FROM "Shipment" s
      WHERE s.id IN (SELECT id FROM all_shipments) AND s."purchaseId" IS NOT NULL
      UNION
      SELECT wl."purchaseId" FROM written_locators wl
      WHERE wl."purchaseId" IS NOT NULL
      UNION
      SELECT substring(wd.subject FROM 21)::uuid
      FROM written_decisions wd
      WHERE wd.subject LIKE 'purchaseItemization:%'
        AND pg_input_is_valid(substring(wd.subject FROM 21), 'uuid')
    ),
    all_purchases AS MATERIALIZED (
      SELECT id FROM seed_purchases
      UNION
      SELECT e."mergedIntoId" FROM "Entity" e
      WHERE e.id IN (SELECT id FROM seed_purchases) AND e."mergedIntoId" IS NOT NULL
      UNION
      SELECT e.id FROM "Entity" e
      WHERE e."mergedIntoId" IN (SELECT id FROM seed_purchases)
    ),
    all_emails AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(emailIds)}) AS id
      UNION
      SELECT unnest(${uuidArrayParam(prevEmailIds)}) AS id
      UNION
      SELECT l."emailId" FROM "EmailPurchaseLink" l
      WHERE l.id = ANY(${uuidArrayParam(emailLinkIds)})
         OR l."purchaseId" IN (SELECT id FROM all_purchases)
      UNION
      SELECT o."emailId" FROM "SourceOrderObservation" o
      WHERE o."emailId" IS NOT NULL
        AND (
          o.id = ANY(${uuidArrayParam(obsIds)})
          OR o."purchaseId" IN (SELECT id FROM all_purchases)
        )
      UNION
      SELECT c."emailId" FROM "ShipmentSourceCapture" c
      WHERE c.id IN (SELECT id FROM shipment_captures) AND c."emailId" IS NOT NULL
    ),
    seed_products AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(productIds)}) AS id
      UNION
      SELECT unnest(${uuidArrayParam(prevProductIds)}) AS id
      UNION
      SELECT e."productId" FROM "Expense" e
      WHERE e.id = ANY(${uuidArrayParam(expenseIds)}) AND e."productId" IS NOT NULL
      UNION
      SELECT a."entityId" FROM "EntityAttachment" a
      WHERE a.id = ANY(${uuidArrayParam(attIds)}) AND a."entityKind" = ${entitySchema.enum.product}
      UNION
      SELECT x."entityId" FROM "EntityExternalId" x
      WHERE x.id = ANY(${uuidArrayParam(extIds)}) AND x."entityKind" = ${entitySchema.enum.product}
      UNION
      SELECT i."productId" FROM "InventoryEntry" i
      WHERE i.id = ANY(${uuidArrayParam(invIds)}) AND i."productId" IS NOT NULL
    ),
    all_products AS MATERIALIZED (
      SELECT id FROM seed_products
      UNION
      SELECT e."mergedIntoId" FROM "Entity" e
      WHERE e.id IN (SELECT id FROM seed_products) AND e."mergedIntoId" IS NOT NULL
      UNION
      SELECT e.id FROM "Entity" e
      WHERE e."mergedIntoId" IN (SELECT id FROM seed_products)
    ),
    all_images AS MATERIALIZED (
      SELECT unnest(${uuidArrayParam(imageIds)}) AS id
      UNION
      SELECT unnest(${uuidArrayParam(prevImageIds)}) AS id
      UNION
      SELECT a."imageId" FROM "EntityAttachment" a
      WHERE a.id = ANY(${uuidArrayParam(attIds)})
    ),
    purchase_codes AS MATERIALIZED (
      SELECT e.shortcode FROM "Entity" e
      WHERE e.id IN (SELECT id FROM all_purchases) AND e.shortcode IS NOT NULL
    ),
    product_codes AS MATERIALIZED (
      SELECT e.shortcode FROM "Entity" e
      WHERE e.id IN (SELECT id FROM all_products) AND e.shortcode IS NOT NULL
    ),
    shipment_codes AS MATERIALIZED (
      SELECT e.shortcode FROM "Entity" e
      WHERE e.id IN (SELECT id FROM all_shipments) AND e.shortcode IS NOT NULL
    ),
    image_codes AS MATERIALIZED (
      SELECT e.shortcode FROM "Entity" e
      WHERE e.id IN (SELECT id FROM all_images) AND e.shortcode IS NOT NULL
    ),
    expense_codes AS MATERIALIZED (
      SELECT e.shortcode FROM "Entity" e
      WHERE e.id = ANY(${uuidArrayParam(expenseIds)}) AND e.shortcode IS NOT NULL
    ),
    inventory_codes AS MATERIALIZED (
      SELECT e.shortcode FROM "Entity" e
      WHERE e.id = ANY(${uuidArrayParam(invIds)}) AND e.shortcode IS NOT NULL
    ),
    order_mail_ids AS MATERIALIZED (
      SELECT DISTINCT m."orderMailId"::text AS id
      FROM "Email" m
      WHERE m.id IN (SELECT id FROM all_emails) AND m."orderMailId" IS NOT NULL
    ),
    commit_runs AS MATERIALIZED (
      SELECT ro."runId" AS id
      FROM "RunOperation" ro
      WHERE EXISTS (SELECT 1 FROM purchase_codes)
        AND ro.kind = 'commit_purchase_import'
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(ro.result->'items', '[]'::jsonb)) item
          WHERE item->>'purchaseId' IN (SELECT shortcode FROM purchase_codes)
        )
    ),
    candidates AS (
      SELECT unnest(${uuidArrayParam(prevRunIds)}) AS id
      UNION
      SELECT p."runId" FROM "Purchase" p
      WHERE p.id IN (SELECT id FROM all_purchases) AND p."runId" IS NOT NULL
      UNION
      SELECT o."runId" FROM "SourceOrderObservation" o
      WHERE o."runId" IS NOT NULL
        AND (
          o.id = ANY(${uuidArrayParam(obsIds)})
          OR o."purchaseId" IN (SELECT id FROM all_purchases)
          OR o."emailId" IN (SELECT id FROM all_emails)
        )
      UNION
      SELECT substring(wd.subject FROM 13)::uuid
      FROM written_decisions wd
      WHERE wd.subject LIKE 'repairWrite:%'
        AND pg_input_is_valid(substring(wd.subject FROM 13), 'uuid')
      UNION
      SELECT (wd.value->>'runId')::uuid
      FROM written_decisions wd
      WHERE wd.value->>'runId' IS NOT NULL
        AND pg_input_is_valid(wd.value->>'runId', 'uuid')
      UNION
      SELECT ro."runId"
      FROM "RunOperation" ro
      WHERE ro.kind = 'target_outcome'
        AND (
          ro."targetEntityId" IN (
            SELECT id FROM all_purchases
            UNION
            SELECT id FROM all_products
            UNION
            SELECT id FROM all_emails
          )
          OR (
            EXISTS (SELECT 1 FROM shipment_codes)
            AND ro.result#>>'{mailOutcome,judgment,shipmentId}' IN (
              SELECT shortcode FROM shipment_codes
            )
          )
        )
      UNION
      SELECT id FROM commit_runs
      UNION
      SELECT r."parentRunId"
      FROM "Run" r
      WHERE r.id IN (SELECT id FROM commit_runs)
        AND r."parentRunId" IS NOT NULL
      UNION
      SELECT pri."runId"
      FROM "PhotoRunImage" pri
      WHERE pri."imageId" IN (SELECT id FROM all_images)
         OR (
           EXISTS (SELECT 1 FROM product_codes)
           AND pri."commitReceipt"->>'productId' IN (SELECT shortcode FROM product_codes)
         )
         OR (
           EXISTS (SELECT 1 FROM inventory_codes)
           AND pri."commitReceipt"->>'inventoryId' IN (SELECT shortcode FROM inventory_codes)
         )
      UNION
      SELECT bp."runId"
      FROM "BrowserRepairProposal" bp
      WHERE bp."purchaseId" IN (SELECT id FROM all_purchases)
         OR bp."productId" IN (SELECT id FROM all_products)
      UNION
      SELECT dcs."subjectKey"::uuid
      FROM "DecisionCurrentState" dcs
      LEFT JOIN "Run" rr
        ON pg_input_is_valid(dcs."subjectKey", 'uuid')
       AND rr.id = dcs."subjectKey"::uuid
      WHERE dcs."subjectType" = 'repairWrite'
        AND dcs.channel = ${decisionChannel.enum.assignment}
        AND dcs.field = 'repairWrite'
        AND dcs.kind = ${decisionKind.enum.set}
        AND pg_input_is_valid(dcs."subjectKey", 'uuid')
        AND (
          dcs.value->>'purchaseId' IN (SELECT id::text FROM all_purchases)
          OR dcs.value#>>'{undo,after,locatorPurchaseId}' IN (SELECT id::text FROM all_purchases)
          OR dcs.value#>>'{line,expenseId}' = ANY(${textArrayParam(expenseIds)})
          OR dcs.value#>>'{undo,expenseShortcode}' IN (SELECT shortcode FROM expense_codes)
          OR dcs.value#>>'{undo,productShortcode}' IN (SELECT shortcode FROM product_codes)
          OR dcs.value#>>'{undo,after,productId}' IN (SELECT id::text FROM all_products)
          OR dcs.value#>>'{undo,attachedImageShortcode}' IN (SELECT shortcode FROM image_codes)
          OR EXISTS (
            SELECT 1
            FROM written_locators wl
            WHERE dcs.value#>>'{undo,orderKey}' = wl."orderKey"
              AND (rr."ledgerPartyId" IS NULL OR rr."ledgerPartyId" = wl."ledgerPartyId")
              AND (
                dcs.value#>>'{undo,vendorId}' IS NULL
                OR dcs.value#>>'{undo,vendorId}' IN (SELECT id::text FROM written_locator_vendors)
              )
          )
          OR (
            ${prevLocatorOrderKeys.length > 0}
            AND dcs.value#>>'{undo,orderKey}' = ANY(${textArrayParam(prevLocatorOrderKeys)})
            AND (
              rr."ledgerPartyId" IS NULL
              OR rr."ledgerPartyId" = ANY(${uuidArrayParam(prevLocatorPartyIds)})
            )
            AND (
              dcs.value#>>'{undo,vendorId}' IS NULL
              OR dcs.value#>>'{undo,vendorId}' IN (SELECT id::text FROM prev_locator_vendors)
            )
          )
        )
      UNION
      SELECT (dcs.value->>'runId')::uuid
      FROM "DecisionCurrentState" dcs
      WHERE EXISTS (SELECT 1 FROM all_products)
        AND dcs.channel = ${decisionChannel.enum.assignment}
        AND dcs.field = 'productResearchFact'
        AND dcs.kind = ${decisionKind.enum.set}
        AND pg_input_is_valid(dcs.value->>'runId', 'uuid')
        AND dcs.value->>'productId' IN (SELECT id::text FROM all_products)
      UNION
      SELECT (dec.value->>'runId')::uuid
      FROM "Decision" dec
      WHERE dec.channel = ${decisionChannel.enum.assignment}
        AND dec.slot = 'itemization'
        AND dec.kind = ${decisionKind.enum.set}
        AND pg_input_is_valid(dec.value->>'runId', 'uuid')
        AND (
          dec.subject IN (SELECT 'purchaseItemization:' || id::text FROM all_purchases)
          OR (
            ${expenseIds.length > 0}
            AND dec.value->'createdExpenseIds' ?| ${textArrayParam(expenseIds)}
          )
        )
      UNION
      SELECT r.id
      FROM "Run" r
      WHERE EXISTS (SELECT 1 FROM order_mail_ids)
        AND r.purpose = ${runPurpose.enum.mail_import}
        AND r.status = ${runStatus.enum.completed}
        AND r."retiredAt" IS NULL
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(r.input->'sources', '[]'::jsonb)) src
          WHERE src->>'orderMailId' IN (SELECT id FROM order_mail_ids)
        )
    )
    SELECT DISTINCT c.id::text AS id
    FROM candidates c
    WHERE c.id IS NOT NULL
    LIMIT ${limit + 1}
  `);

  return rows.map((row) => row.id);
}
