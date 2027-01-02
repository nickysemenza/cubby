import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { entitySchema } from "@cubby/schemas/entity-core";
import {
  entityManifest,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import { decisionChannel } from "@cubby/schemas/field-provenance";
import {
  NORMALIZED_ORDER_ID_SQL,
  normalizeOrderKey,
} from "@cubby/schemas/purchase-order-identity";
import {
  SHIPMENT_TRACKING_GRAMMAR,
  shipmentTrackingComparisonKey,
} from "@cubby/schemas/shipment-fields";
import * as Sentry from "@sentry/cloudflare";
import { sql, type SQLWrapper } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  canonicalUuids,
  textArrayParam,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";
import { createLogger } from "~/server/observability/log";

import type { DuplicateTypeRegistry } from "./registry";
import {
  evaluateDuplicateIds,
  type EvaluateDuplicateIdsResult,
} from "./runner";
import { LIKELY_DUPLICATES_CLUSTER_KEY } from "./storage";

const log = createLogger("duplicates");

/** Safe per-entity ID cap per incremental drain batch so bulk writes defer to sweep. */
const INCREMENTAL_DUPLICATE_ID_CAP = 250;

type ResolveDuplicateEntityIdsOptions = {
  readonly broadTables?: ReadonlySet<string>;
  readonly maxIdsPerEntity?: number;
};

type ResolvedDuplicateWriteTargets = {
  readonly idsByEntity: Map<ShortcodeEntity, Set<string>>;
  readonly overflowedEntities: Set<ShortcodeEntity>;
};

type EvaluateCapturedDuplicateWritesResult = {
  readonly evaluated: Partial<
    Record<ShortcodeEntity, EvaluateDuplicateIdsResult>
  >;
  readonly overflowedEntities: ShortcodeEntity[];
};

const normalizedOrderIdSql = (column: SQLWrapper) =>
  sql<string>`${sql.raw(NORMALIZED_ORDER_ID_SQL[0])}${column}${sql.raw(NORMALIZED_ORDER_ID_SQL[1])}`;

const USPS_TRACKING_KEY_REGEX_LITERAL = `'^${SHIPMENT_TRACKING_GRAMMAR.usps.routingPrefix}(${SHIPMENT_TRACKING_GRAMMAR.usps.suffix})$'`;

const shipmentTrackingComparisonKeySql = (valueExpr: SQLWrapper) =>
  sql<
    string | null
  >`regexp_replace(upper(regexp_replace(regexp_replace(${valueExpr}, '[^A-Za-z0-9]', '', 'g'), '[[:space:]]', '', 'g')), ${sql.raw(USPS_TRACKING_KEY_REGEX_LITERAL)}, '\\1')`;

const DECISION_ENTITY_TOKEN_RE =
  /^(purchase|product|vendor|financialTransaction):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

const HANDLED_DIRECT_TABLES = new Set([
  "Purchase",
  "Product",
  "Vendor",
  "FinancialTransaction",
]);

const ENTITY_BY_DB_TABLE: ReadonlyMap<string, ShortcodeEntity> = new Map(
  (
    Object.entries(entityManifest) as [
      ShortcodeEntity,
      (typeof entityManifest)[ShortcodeEntity],
    ][]
  ).flatMap(([entity, entry]) =>
    entry.dbTable ? ([[entry.dbTable, entity]] as const) : [],
  ),
);

const BROAD_TABLE_ENTITIES: Readonly<
  Record<string, readonly ShortcodeEntity[]>
> = {
  Purchase: ["purchase", "vendor", "financialTransaction"],
  Expense: ["purchase", "vendor"],
  EntityLink: ["purchase", "vendor"],
  EmailPurchaseLink: ["purchase", "vendor"],
  SourceOrderObservation: ["purchase", "vendor"],
  Shipment: ["purchase", "vendor"],
  Email: ["purchase", "vendor"],
  EmailTrackingRef: ["purchase", "vendor"],
  FinancialTransactionAllocation: [
    "purchase",
    "vendor",
    "financialTransaction",
  ],
  PurchasePaymentEvidence: ["purchase", "vendor"],
  VendorAccount: ["purchase", "vendor"],
  Product: ["product"],
  EntityExternalId: ["product"],
  ProductCatalogEntry: ["product"],
  Vendor: ["vendor", "product", "purchase"],
  FinancialTransaction: ["financialTransaction"],
  SourceTransactionRecord: ["financialTransaction"],
  Decision: ["purchase", "product", "vendor", "financialTransaction"],
};

function writeMayTouchColumn(
  write: DerivedWrite,
  columns: readonly string[],
): boolean {
  if (write.created || write.columns.length === 0) return true;
  return columns.some((column) => write.columns.includes(column));
}

function collectPreviousValues(
  writes: readonly DerivedWrite[],
  keys: readonly string[],
): string[] {
  const values = new Set<string>();
  for (const write of writes) {
    if (!write.previous) continue;
    for (const key of keys) {
      for (const value of write.previous[key] ?? []) {
        if (value) values.add(value);
      }
    }
  }
  return [...values];
}

function collectWriteIds(writes: readonly DerivedWrite[]): string[] {
  return canonicalUuids([...new Set(writes.flatMap((write) => write.ids))]);
}

function collectConditionalWriteIds(
  writes: readonly DerivedWrite[],
  columns: readonly string[],
): string[] {
  return canonicalUuids([
    ...new Set(
      writes.flatMap((write) =>
        writeMayTouchColumn(write, columns) ? write.ids : [],
      ),
    ),
  ]);
}

function extractTrackingNumbers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const numbers: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      numbers.push(item);
    } else if (
      item &&
      typeof item === "object" &&
      "trackingNumber" in item &&
      typeof (item as { trackingNumber?: unknown }).trackingNumber === "string"
    ) {
      numbers.push((item as { trackingNumber: string }).trackingNumber);
    }
  }
  return numbers;
}

function normalizeTrackingKeys(rawValues: Iterable<string>): string[] {
  const keys = new Set<string>();
  for (const raw of rawValues) {
    const key = shipmentTrackingComparisonKey(raw);
    if (key) keys.add(key);
  }
  return [...keys];
}

function parseDecisionToken(
  token: string | null | undefined,
): { readonly entity: ShortcodeEntity; readonly id: string } | null {
  if (!token) return null;
  const match = DECISION_ENTITY_TOKEN_RE.exec(token);
  if (!match) return null;
  return {
    entity: match[1] as ShortcodeEntity,
    id: match[2]!,
  };
}

async function resolvePurchaseIdsByEmailIds(
  db: Database,
  emailIds: readonly string[],
  limit: number,
): Promise<string[]> {
  if (emailIds.length === 0) return [];
  const { rows } = await repositoryQueries(db).execute<{ id: string }>(sql`
    SELECT DISTINCT purchase_id AS id
    FROM (
      SELECT epl."purchaseId"::text AS purchase_id
      FROM "EmailPurchaseLink" epl
      WHERE epl."emailId" = ANY(${uuidArrayParam(emailIds)})
      UNION
      SELECT obs."purchaseId"::text AS purchase_id
      FROM "SourceOrderObservation" obs
      WHERE obs."emailId" = ANY(${uuidArrayParam(emailIds)})
        AND obs."purchaseId" IS NOT NULL
    ) linked
    LIMIT ${limit}
  `);
  return rows.map((row) => row.id);
}

async function resolvePurchaseIdsByTrackingKeys(
  db: Database,
  trackingKeys: readonly string[],
  limit: number,
): Promise<string[]> {
  if (trackingKeys.length === 0) return [];
  const { rows } = await repositoryQueries(db).execute<{ id: string }>(sql`
    SELECT DISTINCT purchase_id AS id
    FROM (
      SELECT s."purchaseId"::text AS purchase_id
      FROM "Shipment" s
      WHERE s."purchaseId" IS NOT NULL
        AND (
          (s."trackingNumber" IS NOT NULL
            AND ${shipmentTrackingComparisonKeySql(sql`s."trackingNumber"`)} = ANY(${textArrayParam(trackingKeys)}))
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(coalesce(s."extraTrackingNumbers", '[]'::jsonb)) AS et(elem)
            WHERE ${shipmentTrackingComparisonKeySql(sql`coalesce(et.elem->>'trackingNumber', '')`)} = ANY(${textArrayParam(trackingKeys)})
          )
        )
      UNION
      SELECT epl."purchaseId"::text AS purchase_id
      FROM "EmailTrackingRef" etr
      JOIN "EmailPurchaseLink" epl
        ON epl."emailId" = etr."emailId"
        AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
      WHERE ${shipmentTrackingComparisonKeySql(sql`etr."normalizedNumber"`)} = ANY(${textArrayParam(trackingKeys)})
      UNION
      SELECT obs."purchaseId"::text AS purchase_id
      FROM "EmailTrackingRef" etr
      JOIN "SourceOrderObservation" obs
        ON obs."emailId" = etr."emailId"
        AND obs."purchaseId" IS NOT NULL
      WHERE ${shipmentTrackingComparisonKeySql(sql`etr."normalizedNumber"`)} = ANY(${textArrayParam(trackingKeys)})
    ) matched
    LIMIT ${limit}
  `);
  return rows.map((row) => row.id);
}

/**
 * Resolve every registered duplicate entity ID affected by a batch of derived
 * writes, including related-table joins and pre-write `write.previous` values
 * for moves, edits, and deletes. Bounds each entity's set to `maxIdsPerEntity`
 * and reports any entity that overflowed or was touched by a broad table write.
 */
export async function resolveDuplicateEntityIdsForWrites(
  db: Database,
  writes: readonly DerivedWrite[],
  options: ResolveDuplicateEntityIdsOptions = {},
): Promise<ResolvedDuplicateWriteTargets> {
  const maxIds = options.maxIdsPerEntity ?? INCREMENTAL_DUPLICATE_ID_CAP;
  const queryLimit = maxIds + 1;
  const idsByEntity = new Map<ShortcodeEntity, Set<string>>();
  const overflowedEntities = new Set<ShortcodeEntity>();

  const addIds = (entity: ShortcodeEntity, rawIds: Iterable<string>): void => {
    const valid = canonicalUuids([...rawIds]);
    if (valid.length === 0) return;
    let bucket = idsByEntity.get(entity);
    if (!bucket) {
      bucket = new Set<string>();
      idsByEntity.set(entity, bucket);
    }
    for (const id of valid) {
      if (bucket.has(id)) continue;
      if (bucket.size >= maxIds) {
        overflowedEntities.add(entity);
        return;
      }
      bucket.add(id);
    }
  };

  const addBoundedQueryRows = (
    entity: ShortcodeEntity,
    rows: readonly string[],
  ): void => {
    if (rows.length > maxIds) {
      overflowedEntities.add(entity);
    }
    addIds(entity, rows);
  };

  const markBroadTable = (table: string): void => {
    const mapped = BROAD_TABLE_ENTITIES[table];
    if (mapped) {
      for (const entity of mapped) {
        overflowedEntities.add(entity);
      }
      return;
    }
    const directEntity = ENTITY_BY_DB_TABLE.get(table);
    if (directEntity) {
      overflowedEntities.add(directEntity);
    }
  };

  if (options.broadTables) {
    for (const table of options.broadTables) {
      markBroadTable(table);
    }
  }

  const byTable = new Map<string, DerivedWrite[]>();
  for (const write of writes) {
    if (write.broad) {
      markBroadTable(write.table);
    }
    const list = byTable.get(write.table);
    if (list) list.push(write);
    else byTable.set(write.table, [write]);
  }

  const q = repositoryQueries(db);
  const tasks: Promise<void>[] = [];

  // Direct entity table writes (+ generic fallback for any other manifest entity).
  for (const [table, tableWrites] of byTable) {
    if (HANDLED_DIRECT_TABLES.has(table)) continue;
    const directEntity = ENTITY_BY_DB_TABLE.get(table);
    if (directEntity) {
      addIds(directEntity, collectWriteIds(tableWrites));
    }
  }

  const pushBoundedQueryGlobal = (
    entity: ShortcodeEntity,
    query: ReturnType<typeof sql>,
  ) => {
    tasks.push(
      q.execute<{ id: string }>(query).then(({ rows }) =>
        addBoundedQueryRows(
          entity,
          rows.map((r) => r.id),
        ),
      ),
    );
  };
  const collectDirectFkWritesGlobal = (
    table:
      | "Expense"
      | "EmailPurchaseLink"
      | "SourceOrderObservation"
      | "PurchasePaymentEvidence"
      | "SourceTransactionRecord",
    targetEntity: ShortcodeEntity,
    fkColumn: "purchaseId" | "acceptedTransactionId",
    requireNotNull: boolean,
  ) => {
    const tableWrites = byTable.get(table);
    if (!tableWrites) return;
    addIds(targetEntity, collectPreviousValues(tableWrites, [fkColumn]));
    const ids = collectWriteIds(tableWrites);
    if (ids.length === 0) return;
    pushBoundedQueryGlobal(
      targetEntity,
      sql`
        SELECT DISTINCT row.${sql.identifier(fkColumn)}::text AS id
        FROM ${sql.identifier(table)} row
        WHERE row.id = ANY(${uuidArrayParam(ids)})
          ${requireNotNull ? sql`AND row.${sql.identifier(fkColumn)} IS NOT NULL` : sql``}
        LIMIT ${queryLimit}
      `,
    );
  };
  const addTrackingSiblingPurchasesGlobal = async (
    trackingRaw: readonly string[],
  ) => {
    const trackingKeys = normalizeTrackingKeys(trackingRaw);
    if (trackingKeys.length === 0) return;
    const siblingPurchaseIds = await resolvePurchaseIdsByTrackingKeys(
      db,
      trackingKeys,
      queryLimit,
    );
    addBoundedQueryRows("purchase", siblingPurchaseIds);
  };

  // 1. Purchase
  const purchaseWrites = byTable.get("Purchase");
  if (purchaseWrites) {
    addIds("purchase", collectWriteIds(purchaseWrites));
    addIds("vendor", collectPreviousValues(purchaseWrites, ["vendorId"]));

    // Purchase statedTotal or soft-delete changes can flip bank twin `sharesCoveredPurchase`.
    const financeRelevantPurchaseIds = collectConditionalWriteIds(
      purchaseWrites,
      ["statedTotal", "statedTotalMinor", "deletedAt"],
    );
    if (financeRelevantPurchaseIds.length > 0) {
      pushBoundedQueryGlobal(
        "financialTransaction",
        sql`
          SELECT DISTINCT fa."transactionId"::text AS id
          FROM "FinancialTransactionAllocation" fa
          WHERE fa."purchaseId" = ANY(${uuidArrayParam(financeRelevantPurchaseIds)})
          LIMIT ${queryLimit}
        `,
      );
    }
  }

  // 2–5. Expense, EmailPurchaseLink, SourceOrderObservation, PurchasePaymentEvidence -> purchase
  collectDirectFkWritesGlobal("Expense", "purchase", "purchaseId", true);
  collectDirectFkWritesGlobal(
    "EmailPurchaseLink",
    "purchase",
    "purchaseId",
    false,
  );
  collectDirectFkWritesGlobal(
    "SourceOrderObservation",
    "purchase",
    "purchaseId",
    true,
  );
  collectDirectFkWritesGlobal(
    "PurchasePaymentEvidence",
    "purchase",
    "purchaseId",
    true,
  );

  // 6. FinancialTransactionAllocation -> purchase + financialTransaction (incl. sibling allocations)
  const allocationWrites = byTable.get("FinancialTransactionAllocation");
  if (allocationWrites) {
    const prevPurchaseIds = canonicalUuids(
      collectPreviousValues(allocationWrites, ["purchaseId"]),
    );
    const prevTxIds = canonicalUuids(
      collectPreviousValues(allocationWrites, ["transactionId"]),
    );
    addIds("purchase", prevPurchaseIds);
    addIds("financialTransaction", prevTxIds);

    const allocIds = collectWriteIds(allocationWrites);
    tasks.push(
      (async () => {
        const affectedPurchaseIds = new Set<string>(prevPurchaseIds);
        if (allocIds.length > 0) {
          const { rows } = await q.execute<{
            purchase_id: string;
            transaction_id: string;
          }>(sql`
            SELECT DISTINCT
              fa."purchaseId"::text AS purchase_id,
              fa."transactionId"::text AS transaction_id
            FROM "FinancialTransactionAllocation" fa
            WHERE fa.id = ANY(${uuidArrayParam(allocIds)})
          `);
          for (const row of rows) {
            affectedPurchaseIds.add(row.purchase_id);
          }
          addIds(
            "purchase",
            rows.map((r) => r.purchase_id),
          );
          addIds(
            "financialTransaction",
            rows.map((r) => r.transaction_id),
          );
        }
        // Sibling transactions sharing an affected Purchase see its updated allocation sum.
        if (affectedPurchaseIds.size > 0) {
          const { rows: siblingRows } = await q.execute<{ id: string }>(sql`
            SELECT DISTINCT fa."transactionId"::text AS id
            FROM "FinancialTransactionAllocation" fa
            WHERE fa."purchaseId" = ANY(${uuidArrayParam([...affectedPurchaseIds])})
            LIMIT ${queryLimit}
          `);
          addBoundedQueryRows(
            "financialTransaction",
            siblingRows.map((r) => r.id),
          );
        }
      })(),
    );
  }

  // 7. EntityLink (purchaseProduct) -> purchase
  const entityLinkWrites = byTable.get("EntityLink");
  if (entityLinkWrites) {
    const linkIds = collectWriteIds(entityLinkWrites);
    const prevFromIds = canonicalUuids(
      collectPreviousValues(entityLinkWrites, ["fromEntityId"]),
    );
    if (linkIds.length > 0) {
      tasks.push(
        q
          .execute<{ id: string }>(sql`
            SELECT DISTINCT el."fromEntityId"::text AS id
            FROM "EntityLink" el
            WHERE el.id = ANY(${uuidArrayParam(linkIds)})
              AND el.kind = 'purchaseProduct'
            LIMIT ${queryLimit}
          `)
          .then(({ rows }) =>
            addBoundedQueryRows(
              "purchase",
              rows.map((r) => r.id),
            ),
          ),
      );
    }
    if (prevFromIds.length > 0) {
      pushBoundedQueryGlobal(
        "purchase",
        sql`
          SELECT p.id::text AS id
          FROM "Purchase" p
          WHERE p.id = ANY(${uuidArrayParam(prevFromIds)})
          LIMIT ${queryLimit}
        `,
      );
    }
  }

  // 8. Shipment -> purchase (direct + previous + sibling Purchases via trackingNumber/EmailTrackingRef)
  const shipmentWrites = byTable.get("Shipment");
  if (shipmentWrites) {
    addIds("purchase", collectPreviousValues(shipmentWrites, ["purchaseId"]));
    const shipmentIds = collectWriteIds(shipmentWrites);
    const prevTrackingRaw = collectPreviousValues(shipmentWrites, [
      "trackingNumber",
    ]);
    tasks.push(
      (async () => {
        const trackingRaw: string[] = [...prevTrackingRaw];
        if (shipmentIds.length > 0) {
          const { rows } = await q.execute<{
            purchase_id: string | null;
            tracking_number: string | null;
            extra_tracking_numbers: unknown;
          }>(sql`
            SELECT
              s."purchaseId"::text AS purchase_id,
              s."trackingNumber" AS tracking_number,
              s."extraTrackingNumbers" AS extra_tracking_numbers
            FROM "Shipment" s
            WHERE s.id = ANY(${uuidArrayParam(shipmentIds)})
          `);
          for (const row of rows) {
            if (row.purchase_id) addIds("purchase", [row.purchase_id]);
            if (row.tracking_number) trackingRaw.push(row.tracking_number);
            trackingRaw.push(
              ...extractTrackingNumbers(row.extra_tracking_numbers),
            );
          }
        }
        await addTrackingSiblingPurchasesGlobal(trackingRaw);
      })(),
    );
  }

  // 9. Email -> purchase (linked Purchases + Purchases matching Email.orderKeys)
  const emailWrites = byTable.get("Email");
  if (emailWrites) {
    const emailIds = collectWriteIds(emailWrites);
    const prevOrderKeys = collectPreviousValues(emailWrites, [
      "orderKeys[*]",
      "orderKeys",
    ]);
    tasks.push(
      (async () => {
        const orderKeySet = new Set<string>();
        for (const raw of prevOrderKeys) {
          const normalized = normalizeOrderKey(raw);
          if (normalized) orderKeySet.add(normalized);
        }

        if (emailIds.length > 0) {
          const [linkedPurchaseIds, emailKeyRes] = await Promise.all([
            resolvePurchaseIdsByEmailIds(db, emailIds, queryLimit),
            q.execute<{ order_key: string }>(sql`
              SELECT DISTINCT k.val AS order_key
              FROM "Email" e
              CROSS JOIN LATERAL jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(e."orderKeys") = 'array'
                  THEN e."orderKeys"
                  ELSE '[]'::jsonb
                END
              ) AS k(val)
              WHERE e.id = ANY(${uuidArrayParam(emailIds)})
                AND btrim(k.val) <> ''
            `),
          ]);
          addBoundedQueryRows("purchase", linkedPurchaseIds);
          for (const row of emailKeyRes.rows) {
            const normalized = normalizeOrderKey(row.order_key);
            if (normalized) orderKeySet.add(normalized);
          }
        }

        const orderKeys = [...orderKeySet];
        if (orderKeys.length > 0) {
          const { rows } = await q.execute<{ id: string }>(sql`
            SELECT p.id::text AS id
            FROM "Purchase" p
            WHERE p."orderId" IS NOT NULL
              AND md5(${normalizedOrderIdSql(sql`p."orderId"`)}) = ANY(
                ARRAY(SELECT md5(k) FROM unnest(${textArrayParam(orderKeys)}) AS keys(k))
              )
              AND ${normalizedOrderIdSql(sql`p."orderId"`)} = ANY(${textArrayParam(orderKeys)})
            LIMIT ${queryLimit}
          `);
          addBoundedQueryRows(
            "purchase",
            rows.map((r) => r.id),
          );
        }
      })(),
    );
  }

  // 10. EmailTrackingRef -> purchase (emailId -> linked Purchases + Shipments/EmailTrackingRefs sharing tracking)
  const emailTrackingRefWrites = byTable.get("EmailTrackingRef");
  if (emailTrackingRefWrites) {
    const emailIds = canonicalUuids([
      ...collectWriteIds(emailTrackingRefWrites),
      ...collectPreviousValues(emailTrackingRefWrites, ["emailId"]),
    ]);
    const prevTrackingRaw = collectPreviousValues(emailTrackingRefWrites, [
      "normalizedNumber",
    ]);
    tasks.push(
      (async () => {
        const trackingRaw: string[] = [...prevTrackingRaw];
        if (emailIds.length > 0) {
          const [linkedPurchaseIds, refRes] = await Promise.all([
            resolvePurchaseIdsByEmailIds(db, emailIds, queryLimit),
            q.execute<{ num: string }>(sql`
              SELECT DISTINCT etr."normalizedNumber" AS num
              FROM "EmailTrackingRef" etr
              WHERE etr."emailId" = ANY(${uuidArrayParam(emailIds)})
            `),
          ]);
          addBoundedQueryRows("purchase", linkedPurchaseIds);
          for (const row of refRes.rows) {
            if (row.num) trackingRaw.push(row.num);
          }
        }
        await addTrackingSiblingPurchasesGlobal(trackingRaw);
      })(),
    );
  }

  // 11. Product
  const productWrites = byTable.get("Product");
  if (productWrites) {
    addIds("product", collectWriteIds(productWrites));
  }

  // 12. EntityExternalId -> product
  const externalIdWrites = byTable.get("EntityExternalId");
  if (externalIdWrites) {
    const extIds = collectWriteIds(externalIdWrites);
    const prevEntityIds = canonicalUuids(
      collectPreviousValues(externalIdWrites, ["entityId"]),
    );
    if (extIds.length > 0) {
      tasks.push(
        q
          .execute<{ id: string }>(sql`
            SELECT DISTINCT e."entityId"::text AS id
            FROM "EntityExternalId" e
            WHERE e.id = ANY(${uuidArrayParam(extIds)})
              AND e."entityKind" = ${entitySchema.enum.product}
            LIMIT ${queryLimit}
          `)
          .then(({ rows }) =>
            addBoundedQueryRows(
              "product",
              rows.map((r) => r.id),
            ),
          ),
      );
    }
    if (prevEntityIds.length > 0) {
      tasks.push(
        q
          .execute<{ id: string }>(sql`
            SELECT p.id::text AS id
            FROM "Product" p
            WHERE p.id = ANY(${uuidArrayParam(prevEntityIds)})
            LIMIT ${queryLimit}
          `)
          .then(({ rows }) =>
            addBoundedQueryRows(
              "product",
              rows.map((r) => r.id),
            ),
          ),
      );
    }
  }

  // 13. ProductCatalogEntry -> product (PK is `productId`)
  const catalogEntryWrites = byTable.get("ProductCatalogEntry");
  if (catalogEntryWrites) {
    addIds("product", [
      ...collectWriteIds(catalogEntryWrites),
      ...collectPreviousValues(catalogEntryWrites, ["productId"]),
    ]);
  }

  // 14. Vendor -> vendor + brand Products (on name/deletedAt/systemKey change) + open Purchase causes
  const vendorWrites = byTable.get("Vendor");
  if (vendorWrites) {
    addIds("vendor", collectWriteIds(vendorWrites));

    const productBrandVendorIds = collectConditionalWriteIds(vendorWrites, [
      "name",
      "deletedAt",
      "systemKey",
    ]);
    if (productBrandVendorIds.length > 0) {
      tasks.push(
        q
          .execute<{ id: string }>(sql`
            SELECT p.id::text AS id
            FROM "Product" p
            WHERE p."brandId" = ANY(${uuidArrayParam(productBrandVendorIds)})
            LIMIT ${queryLimit}
          `)
          .then(({ rows }) =>
            addBoundedQueryRows(
              "product",
              rows.map((r) => r.id),
            ),
          ),
      );
    }

    const causeVendorIds = collectConditionalWriteIds(vendorWrites, [
      "name",
      "aliases",
      "deletedAt",
      "systemKey",
    ]);
    if (causeVendorIds.length > 0) {
      pushBoundedQueryGlobal(
        "purchase",
        sql`
          SELECT DISTINCT p.id::text AS id
          FROM "NeedsYouQuestion" q
          JOIN "Purchase" p
            ON p.id = q."primaryEntityId" OR p.id = q."secondaryEntityId"
          WHERE q."clusterKey" = ${LIKELY_DUPLICATES_CLUSTER_KEY}
            AND q."primaryEntity" = ${entitySchema.enum.purchase}
            AND q.status = ${needsYouQuestionStatus.enum.open}
            AND p."vendorId" = ANY(${uuidArrayParam(causeVendorIds)})
          LIMIT ${queryLimit}
        `,
      );
    }
  }

  // 15. VendorAccount -> purchase (purchaser party changes affect different_purchaser veto)
  const vendorAccountWrites = byTable.get("VendorAccount");
  if (vendorAccountWrites) {
    const vaIds = collectConditionalWriteIds(vendorAccountWrites, [
      "ledgerPartyId",
      "deletedAt",
    ]);
    if (vaIds.length > 0) {
      pushBoundedQueryGlobal(
        "purchase",
        sql`
          SELECT p.id::text AS id
          FROM "Purchase" p
          WHERE p."vendorAccountId" = ANY(${uuidArrayParam(vaIds)})
          LIMIT ${queryLimit}
        `,
      );
    }
  }

  // 16. FinancialTransaction
  const transactionWrites = byTable.get("FinancialTransaction");
  if (transactionWrites) {
    addIds("financialTransaction", collectWriteIds(transactionWrites));
  }

  // 17. SourceTransactionRecord -> financialTransaction
  collectDirectFkWritesGlobal(
    "SourceTransactionRecord",
    "financialTransaction",
    "acceptedTransactionId",
    true,
  );

  // 18. Decision (channel = 'identity') -> purchase / product / vendor / financialTransaction
  const decisionWrites = byTable.get("Decision");
  if (decisionWrites) {
    for (const token of collectPreviousValues(decisionWrites, [
      "subject",
      "slot",
      "other",
    ])) {
      const parsed = parseDecisionToken(token);
      if (parsed) addIds(parsed.entity, [parsed.id]);
    }
    const decisionIds = collectWriteIds(decisionWrites);
    if (decisionIds.length > 0) {
      tasks.push(
        q
          .execute<{
            subject: string;
            slot: string;
            other: string | null;
          }>(sql`
            SELECT d.subject, d.slot, d.other
            FROM "Decision" d
            WHERE d.id = ANY(${uuidArrayParam(decisionIds)})
              AND d.channel = ${decisionChannel.enum.identity}
          `)
          .then(({ rows }) => {
            for (const row of rows) {
              for (const token of [row.subject, row.slot, row.other]) {
                const parsed = parseDecisionToken(token);
                if (parsed) addIds(parsed.entity, [parsed.id]);
              }
            }
          }),
      );
    }
  }

  await Promise.all(tasks);

  // 19. Cascade resolved purchase IDs -> their Vendor IDs so cross-store Purchase
  // evidence updates (allocations, expenses, mail links, etc.) immediately refresh
  // Vendor duplicates too.
  if (overflowedEntities.has("purchase")) {
    overflowedEntities.add("vendor");
  }
  const resolvedPurchaseIds = [...(idsByEntity.get("purchase") ?? [])];
  if (resolvedPurchaseIds.length > 0) {
    const { rows } = await q.execute<{ id: string }>(sql`
      SELECT DISTINCT p."vendorId"::text AS id
      FROM "Purchase" p
      WHERE p.id = ANY(${uuidArrayParam(resolvedPurchaseIds)})
        AND p."vendorId" IS NOT NULL
      LIMIT ${queryLimit}
    `);
    addBoundedQueryRows(
      "vendor",
      rows.map((r) => r.id),
    );
  }

  return { idsByEntity, overflowedEntities };
}

/**
 * Check records for duplicates right after they are saved, from the writes the
 * derived drain already captured across direct and related tables. Never throws:
 * a failure here must not retry the drain, because the daily sweep covers
 * anything this misses.
 */
export async function evaluateCapturedDuplicateWrites(
  db: Database,
  registry: DuplicateTypeRegistry,
  writes: readonly DerivedWrite[],
  broadTables?: ReadonlySet<string>,
): Promise<EvaluateCapturedDuplicateWritesResult> {
  const evaluated: Partial<
    Record<ShortcodeEntity, EvaluateDuplicateIdsResult>
  > = {};
  if (writes.length === 0 && (!broadTables || broadTables.size === 0)) {
    return { evaluated, overflowedEntities: [] };
  }

  let resolved: ResolvedDuplicateWriteTargets;
  try {
    resolved = await resolveDuplicateEntityIdsForWrites(db, writes, {
      broadTables,
      maxIdsPerEntity: INCREMENTAL_DUPLICATE_ID_CAP,
    });
  } catch (error) {
    Sentry.captureException(error);
    return { evaluated, overflowedEntities: [] };
  }

  const overflowedEntities: ShortcodeEntity[] = [];
  for (const { entity } of registry.activeEntries) {
    const ids = [...(resolved.idsByEntity.get(entity) ?? [])];
    const isOverflowed = resolved.overflowedEntities.has(entity);
    if (isOverflowed) {
      overflowedEntities.push(entity);
      log.warn(
        "Incremental duplicate evaluation hit cap or broad write; sweep will cover remainder",
        {
          entity,
          resolvedCount: ids.length,
          maxIdsPerEntity: INCREMENTAL_DUPLICATE_ID_CAP,
          broadTables: broadTables ? [...broadTables] : [],
        },
      );
    }
    if (ids.length === 0) continue;
    try {
      evaluated[entity] = await evaluateDuplicateIds(db, registry, entity, ids);
    } catch (error) {
      Sentry.captureException(error);
    }
  }

  return { evaluated, overflowedEntities };
}
