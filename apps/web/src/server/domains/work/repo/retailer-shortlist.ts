import { entitySchema } from "@cubby/schemas/entity";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  purchaseShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import { inventoryPlacement } from "@cubby/schemas/inventory-fields";
import { gapWorkClass } from "@cubby/schemas/kernel/stage";
import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import {
  type RetailerShortlistInput,
  type RetailerShortlistOut,
} from "@cubby/schemas/retailer-capture";
import { vendorOrderEvidence } from "@cubby/schemas/vendor-import-fields";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  purchaseHasPrimaryDocumentSql,
  purchaseItemizationExpectationSql,
  purchaseListsItemsSql,
} from "~/server/domains/purchase/repo/purchase-evidence-policy";

type ShortlistPurchaseRow = {
  vendorUuid: string;
  vendorShortcode: string;
  vendorName: string;
  website: string | null;
  ordersListUrl: string | null;
  orderEvidence: "online_account" | "receipt_only" | "not_expected" | null;
  purchaseShortcode: string;
  purchaseDate: string | null;
  amountMinor: string;
  orderNumber: string | null;
  description: string | null;
  hasWorkItemGap: boolean;
};

type VendorAccountRow = {
  vendorUuid: string;
  shortcode: string;
  memberName: string;
};

const minorToDollars = (minor: number): number => Math.round(minor) / 100;

/**
 * Ranked shortlist of retailers with unitemized Purchases awaiting order
 * capture. Combines effective Purchase itemization policy with open
 * `WorkItem` purchaseEvent paperwork gaps while excluding already-itemized
 * Purchases and `not_expected` Vendors.
 */
export async function readRetailerShortlist(
  db: Database,
  input: RetailerShortlistInput,
): Promise<RetailerShortlistOut> {
  const q = repositoryQueries(db);
  const vendorFilter = input.vendorIds?.length
    ? sql`AND v.shortcode = ANY(${textArrayParam(input.vendorIds)})`
    : sql``;
  const evidenceFilter = input.includeReceiptOnly
    ? sql`AND (v."orderEvidence" IS NULL OR v."orderEvidence" <> ${sqlEnumConstant(vendorOrderEvidence, vendorOrderEvidence.enum.not_expected)})`
    : sql`AND (v."orderEvidence" IS NULL OR v."orderEvidence" = ${sqlEnumConstant(vendorOrderEvidence, vendorOrderEvidence.enum.online_account)})`;

  const purchaseEntity = sqlEnumConstant(
    entitySchema,
    entitySchema.enum.purchase,
  );
  const vendorRole = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );
  const evidenceWait = sqlEnumConstant(
    gapWorkClass,
    gapWorkClass.enum.evidence_wait,
  );
  const agentWork = sqlEnumConstant(gapWorkClass, gapWorkClass.enum.agent_work);

  const result = await q.execute<ShortlistPurchaseRow>(sql`
    WITH candidate_purchases AS (
      SELECT
        v.id AS "vendorUuid",
        v.shortcode AS "vendorShortcode",
        v.name AS "vendorName",
        v.website,
        v."agentHints"->>'ordersListUrl' AS "ordersListUrl",
        v."orderEvidence" AS "orderEvidence",
        p.id AS "purchaseUuid",
        p.shortcode AS "purchaseShortcode",
        p.date::text AS "purchaseDate",
        p."orderId" AS "orderNumber",
        p."displayLabel" AS description,
        EXISTS (
          SELECT 1 FROM "WorkItem" w
          WHERE w.entity = ${purchaseEntity}
            AND w."entityId" = p.id
            AND w."scopeKind" = 'purchaseEvent'
            AND w."workClass" IN (${evidenceWait}, ${agentWork})
        ) AS "hasWorkItemGap",
        coalesce(
          (SELECT sum(abs(e."costMinor"))::bigint FROM "Expense" e
            WHERE e."purchaseId" = p.id
              AND ${notDeleted("e")}
              AND ${sql.raw(actualExpenseSql("e"))}
              AND e."economicRole" = ${vendorRole}),
          abs(p."statedTotalMinor"),
          0::bigint
        ) AS "amountMinor"
      FROM "Purchase" p
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      WHERE ${notDeleted("p")}
        ${vendorFilter}
        ${evidenceFilter}
        AND NOT ${purchaseListsItemsSql("p")}
        AND NOT ${purchaseHasPrimaryDocumentSql("p")}
        AND (
          ${purchaseItemizationExpectationSql("p")} = ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}
          OR EXISTS (
            SELECT 1 FROM "WorkItem" w
            WHERE w.entity = ${purchaseEntity}
              AND w."entityId" = p.id
              AND w."scopeKind" = 'purchaseEvent'
              AND w."workClass" IN (${evidenceWait}, ${agentWork})
          )
        )
    )
    SELECT
      "vendorUuid"::text AS "vendorUuid",
      "vendorShortcode",
      "vendorName",
      website,
      "ordersListUrl",
      "orderEvidence",
      "purchaseShortcode",
      "purchaseDate",
      "amountMinor"::text AS "amountMinor",
      "orderNumber",
      description,
      "hasWorkItemGap"
    FROM candidate_purchases
    ORDER BY "purchaseDate" DESC NULLS LAST, "amountMinor" DESC, "purchaseShortcode" ASC
  `);

  const byVendor = new Map<
    string,
    {
      vendorUuid: string;
      vendorShortcode: string;
      vendorName: string;
      website: string | null;
      ordersListUrl: string | null;
      orderEvidence: "online_account" | "receipt_only" | "not_expected" | null;
      openPurchaseCount: number;
      openTotalMinor: number;
      oldestPurchaseDate: string | null;
      newestPurchaseDate: string | null;
      purchases: ShortlistPurchaseRow[];
    }
  >();

  let totalOpenPurchases = 0;
  let totalOpenMinor = 0;

  for (const row of result.rows) {
    const amountMinor = Number(row.amountMinor);
    totalOpenPurchases++;
    totalOpenMinor += amountMinor;
    const group = byVendor.get(row.vendorUuid) ?? {
      vendorUuid: row.vendorUuid,
      vendorShortcode: row.vendorShortcode,
      vendorName: row.vendorName,
      website: row.website,
      ordersListUrl: row.ordersListUrl,
      orderEvidence: row.orderEvidence,
      openPurchaseCount: 0,
      openTotalMinor: 0,
      oldestPurchaseDate: null,
      newestPurchaseDate: null,
      purchases: [],
    };
    group.openPurchaseCount++;
    group.openTotalMinor += amountMinor;
    if (row.purchaseDate) {
      if (
        !group.oldestPurchaseDate ||
        row.purchaseDate < group.oldestPurchaseDate
      )
        group.oldestPurchaseDate = row.purchaseDate;
      if (
        !group.newestPurchaseDate ||
        row.purchaseDate > group.newestPurchaseDate
      )
        group.newestPurchaseDate = row.purchaseDate;
    }
    group.purchases.push(row);
    byVendor.set(row.vendorUuid, group);
  }

  const ranked = [...byVendor.values()].sort((a, b) => {
    if (input.order === "open_count") {
      return (
        b.openPurchaseCount - a.openPurchaseCount ||
        b.openTotalMinor - a.openTotalMinor ||
        a.vendorName.localeCompare(b.vendorName)
      );
    }
    if (input.order === "most_recent") {
      return (
        (b.newestPurchaseDate ?? "").localeCompare(
          a.newestPurchaseDate ?? "",
        ) ||
        b.openTotalMinor - a.openTotalMinor ||
        a.vendorName.localeCompare(b.vendorName)
      );
    }
    return (
      b.openTotalMinor - a.openTotalMinor ||
      b.openPurchaseCount - a.openPurchaseCount ||
      (b.newestPurchaseDate ?? "").localeCompare(a.newestPurchaseDate ?? "") ||
      a.vendorName.localeCompare(b.vendorName)
    );
  });

  const page = ranked.slice(0, input.limit);
  const vendorUuids = page.map((group) => group.vendorUuid);
  const accountsByVendor = new Map<
    string,
    {
      id: ReturnType<typeof vendorAccountShortcode.parse>;
      memberName: string;
    }[]
  >();
  const unlinkedProductsByVendor = new Map<string, number>();

  if (vendorUuids.length) {
    const [accounts, unlinkedStock] = await Promise.all([
      q.execute<VendorAccountRow>(sql`
        SELECT
          va."vendorId"::text AS "vendorUuid",
          va.shortcode,
          lp.name AS "memberName"
        FROM "VendorAccount" va
        JOIN "LedgerParty" lp ON lp.id = va."ledgerPartyId" AND ${notDeleted("lp")}
        WHERE ${notDeleted("va")}
          AND va."vendorId"::text = ANY(${textArrayParam(vendorUuids)})
        ORDER BY lp.name ASC, va.shortcode ASC
      `),
      q.execute<{ vendorUuid: string; count: string }>(sql`
        SELECT
          p."brandId"::text AS "vendorUuid",
          count(DISTINCT p.id)::text AS count
        FROM "InventoryEntry" ie
        JOIN "Product" p ON p.id = ie."productId" AND ${notDeleted("p")}
        WHERE ${notDeleted("ie")}
          AND ie.placement = ${sqlEnumConstant(inventoryPlacement, inventoryPlacement.enum.stock)}
          AND ie."sourceExpenseId" IS NULL
          AND p."brandId"::text = ANY(${textArrayParam(vendorUuids)})
        GROUP BY p."brandId"
      `),
    ]);
    for (const row of accounts.rows) {
      const list = accountsByVendor.get(row.vendorUuid) ?? [];
      list.push({
        id: vendorAccountShortcode.parse(row.shortcode),
        memberName: row.memberName,
      });
      accountsByVendor.set(row.vendorUuid, list);
    }
    for (const row of unlinkedStock.rows) {
      unlinkedProductsByVendor.set(row.vendorUuid, Number(row.count));
    }
  }

  return {
    totalRetailers: byVendor.size,
    totalOpenPurchases,
    totalOpenAmount: minorToDollars(totalOpenMinor),
    retailers: page.map((group) => ({
      vendorId: vendorShortcode.parse(group.vendorShortcode),
      vendorName: group.vendorName,
      website: group.website,
      ordersListUrl: group.ordersListUrl,
      orderEvidence: group.orderEvidence,
      openPurchaseCount: group.openPurchaseCount,
      openTotalAmount: minorToDollars(group.openTotalMinor),
      unlinkedStockedProductCount:
        unlinkedProductsByVendor.get(group.vendorUuid) ?? 0,
      oldestPurchaseDate: group.oldestPurchaseDate,
      newestPurchaseDate: group.newestPurchaseDate,
      accounts: accountsByVendor.get(group.vendorUuid) ?? [],
      purchases: group.purchases
        .slice(0, input.ordersPerRetailer)
        .map((row) => ({
          purchaseId: purchaseShortcode.parse(row.purchaseShortcode),
          purchaseDate: row.purchaseDate,
          amount: minorToDollars(Number(row.amountMinor)),
          orderNumber: row.orderNumber,
          description: row.description,
          hasWorkItemGap: row.hasWorkItemGap,
        })),
    })),
  };
}
