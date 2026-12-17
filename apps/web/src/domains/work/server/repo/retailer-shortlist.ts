import {
  purchaseId,
  purchaseShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  type RetailerShortlistInput,
  type RetailerShortlistOut,
} from "@cubby/schemas/retailer-capture";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { vendorOrderEvidence } from "@cubby/schemas/vendor-import-fields";
import { sql } from "drizzle-orm";

import {
  computePurchaseReadSnapshotRowsSql,
  dirtyPurchaseSnapshotIdsSql,
} from "~/domains/purchase/server/repo/purchase-read-snapshot";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { loadPageDataQualities } from "~/server/generic/data-quality/repo/hydrate";

type ShortlistPurchaseRow = {
  vendorUuid: string;
  vendorShortcode: string;
  vendorName: string;
  website: string | null;
  ordersListUrl: string | null;
  orderEvidence: "online_account" | "receipt_only" | "not_expected" | null;
  purchaseUuid: string;
  source: string | null;
  purchaseShortcode: string;
  purchaseDate: string | null;
  amountMinor: string;
  orderNumber: string | null;
  description: string | null;
  accountCode: string | null;
  memberName: string | null;
  lastAttemptAt: string | null;
  extractionStatus: string | null;
  hasDocument: boolean;
};

type SessionPurchase =
  RetailerShortlistOut["retailers"][number]["purchases"][number];

function retailerBlocker(
  row: Pick<
    ShortlistPurchaseRow,
    | "accountCode"
    | "orderEvidence"
    | "lastAttemptAt"
    | "extractionStatus"
    | "hasDocument"
    | "ordersListUrl"
  >,
): Pick<SessionPurchase, "blocker" | "evidence"> {
  if (
    row.extractionStatus === "needs_review" ||
    row.extractionStatus === "unreadable"
  )
    return {
      blocker: "review_extraction",
      evidence:
        "An existing order capture needs review. Inspect its extraction before collecting more evidence.",
    };
  if (row.hasDocument || row.extractionStatus)
    return {
      blocker: "pending_reconciliation",
      evidence:
        "Evidence is already attached. Check reconciliation before requesting another copy.",
    };
  if (row.orderEvidence === "receipt_only")
    return {
      blocker: "needs_receipt",
      evidence: "This retailer issues receipts without online order history.",
    };
  if (!row.accountCode)
    return {
      blocker: "account_unresolved",
      evidence:
        "No verified retailer account. Confirm the account on the purchase.",
    };
  if (!row.lastAttemptAt)
    return {
      blocker: "no_attempt",
      evidence: "No recorded intake attempt yet.",
    };
  return row.ordersListUrl
    ? {
        blocker: "needs_order_history",
        evidence:
          "Intake left the purchase unitemized. Open the account’s order history.",
      }
    : {
        blocker: "needs_export",
        evidence:
          "Intake left the purchase unitemized. Supply an order export.",
      };
}

const minorToDollars = (minor: number): number => Math.round(minor) / 100;

/** Rank distinct verified sessions before pagination. Never infer a buyer from a vendor's account list. */
export async function readRetailerShortlist(
  db: Database,
  input: RetailerShortlistInput,
  purchaseCode?: string,
): Promise<RetailerShortlistOut> {
  const q = repositoryQueries(db);
  const vendorFilter = input.vendorIds?.length
    ? sql`AND v.shortcode = ANY(${textArrayParam(input.vendorIds)})`
    : sql``;
  const evidenceFilter = input.includeReceiptOnly
    ? sql`AND (v."orderEvidence" IS NULL OR v."orderEvidence" <> ${sqlEnumConstant(vendorOrderEvidence, vendorOrderEvidence.enum.not_expected)})`
    : sql`AND (v."orderEvidence" IS NULL OR v."orderEvidence" = ${sqlEnumConstant(vendorOrderEvidence, vendorOrderEvidence.enum.online_account)})`;

  const completedIntake = sql`intake.status = ${runStatus.enum.completed}
      AND intake.purpose IN (${runPurpose.enum.mail_import},${runPurpose.enum.file_import},${runPurpose.enum.shop_sync},${runPurpose.enum.account_sync})
      AND intake."vendorAccountId" = va.id AND intake."vendorId" = va."vendorId"
      AND intake."ledgerPartyId" = va."ledgerPartyId"`;
  const engineering = input.lane === "engineering";
  const reviewExtractionReason = "review_extraction";
  const captureReasonFilter = engineering
    ? sql`snap."needsCaptureReason" = ${reviewExtractionReason}`
    : sql`snap."needsCaptureReason" IS NOT NULL`;

  const result = await q.execute<ShortlistPurchaseRow>(sql`
    WITH dirty_ids AS MATERIALIZED (
      ${dirtyPurchaseSnapshotIdsSql()}
    ), snapshot_rows AS (
      SELECT
        snap."purchaseId",
        snap."hasPrimaryDocument",
        snap."vendorAmountMinor",
        snap."latestObservationStatus",
        snap."latestObservationAt",
        snap."accountProofConfirmed",
        snap."accountProofConflicting",
        snap."needsCaptureReason"
      FROM "PurchaseReadSnapshot" snap
      WHERE ${captureReasonFilter}
        AND snap."purchaseId" NOT IN (SELECT id FROM dirty_ids)
      UNION ALL
      SELECT
        live."purchaseId",
        live."hasPrimaryDocument",
        live."vendorAmountMinor",
        live."latestObservationStatus",
        live."latestObservationAt",
        live."accountProofConfirmed",
        live."accountProofConflicting",
        live."needsCaptureReason"
      FROM (${computePurchaseReadSnapshotRowsSql(sql`SELECT id FROM dirty_ids`)}) live
      WHERE EXISTS (SELECT 1 FROM dirty_ids)
        AND ${engineering ? sql`live."needsCaptureReason" = ${reviewExtractionReason}` : sql`live."needsCaptureReason" IS NOT NULL`}
    ), candidate_purchases AS (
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
        CASE WHEN snap."accountProofConfirmed" AND NOT snap."accountProofConflicting" AND party.id IS NOT NULL THEN va.shortcode END AS "accountCode",
        CASE WHEN snap."accountProofConfirmed" AND NOT snap."accountProofConflicting" AND party.id IS NOT NULL THEN party.name END AS "memberName",
        CASE WHEN snap."latestObservationAt" IS NOT NULL THEN ${"Order observation"} WHEN ${completedIntake} THEN intake.purpose END AS source,
        to_char(coalesce(snap."latestObservationAt", CASE WHEN ${completedIntake} THEN intake."startedAt" END), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastAttemptAt",
        snap."latestObservationStatus" AS "extractionStatus",
        ${engineering ? sql`false` : sql`snap."hasPrimaryDocument"`} AS "hasDocument",
        snap."vendorAmountMinor" AS "amountMinor"
      FROM snapshot_rows snap
      JOIN "Purchase" p ON p.id = snap."purchaseId" AND ${notDeleted("p")}
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN "Run" intake ON intake.id = p."runId" AND ${notDeleted("intake")}
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND va."vendorId" = p."vendorId" AND ${notDeleted("va")}
      LEFT JOIN "LedgerParty" party ON party.id = va."ledgerPartyId" AND ${notDeleted("party")}
      WHERE true
        ${purchaseCode ? sql`AND p.shortcode = ${purchaseCode}` : sql``}
        ${vendorFilter}
        ${evidenceFilter}
    )
    SELECT
      "vendorUuid"::text AS "vendorUuid",
      "vendorShortcode",
      "vendorName",
      website,
      "ordersListUrl",
      "orderEvidence",
      "purchaseUuid", source, "purchaseShortcode",
      "purchaseDate",
      "amountMinor"::text AS "amountMinor",
      "orderNumber",
      description,
      "accountCode", "memberName", "lastAttemptAt", "extractionStatus", "hasDocument"
    FROM candidate_purchases
    ORDER BY "purchaseDate" DESC NULLS LAST, "amountMinor" DESC, "purchaseShortcode" ASC
  `);

  const sessions = new Map<
    string,
    {
      vendorUuid: string;
      vendorShortcode: string;
      vendorName: string;
      website: string | null;
      ordersListUrl: string | null;
      orderEvidence: "online_account" | "receipt_only" | "not_expected" | null;
      account: RetailerShortlistOut["retailers"][number]["account"];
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
    const { blocker } = retailerBlocker(row);
    if (
      input.lane === "laptop" &&
      blocker !== "needs_order_history" &&
      blocker !== "needs_export"
    )
      continue;
    if (input.lane === "engineering" && blocker !== "review_extraction")
      continue;
    if (input.lane === "unassigned" && blocker !== "account_unresolved")
      continue;
    const amountMinor = Number(row.amountMinor);
    totalOpenPurchases++;
    totalOpenMinor += amountMinor;
    const session = row.vendorUuid + "/" + (row.accountCode ?? "unresolved");
    const group = sessions.get(session) ?? {
      account:
        row.accountCode && row.memberName
          ? {
              id: vendorAccountShortcode.parse(row.accountCode),
              memberName: row.memberName,
            }
          : null,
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
    sessions.set(session, group);
  }

  const ranked = [...sessions.values()].sort((a, b) => {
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

  const offset = input.offset ?? 0;
  const page = ranked.slice(offset, offset + input.limit);
  const visibleOrders = (group: (typeof page)[number]) => {
    const start = input.orderOffset ?? 0;
    return group.purchases.slice(start, start + input.ordersPerRetailer);
  };
  const published = await loadPageDataQualities(
    db,
    "purchase",
    page.flatMap((group) =>
      visibleOrders(group).map((row) => purchaseId.parse(row.purchaseUuid)),
    ),
  );
  function counts(id: string) {
    const row = published.get(purchaseId.parse(id));
    if (!row) return null;
    const { score, passed, missing, exempt, status } = row;
    return { score, passed, missing, exempt, status };
  }
  return {
    totalRetailers: new Set(ranked.map((group) => group.vendorUuid)).size,
    totalSessions: sessions.size,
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
      oldestPurchaseDate: group.oldestPurchaseDate,
      newestPurchaseDate: group.newestPurchaseDate,
      account: group.account,
      purchases: visibleOrders(group).map((row) => ({
        purchaseId: purchaseShortcode.parse(row.purchaseShortcode),
        purchaseDate: row.purchaseDate,
        amount: minorToDollars(Number(row.amountMinor)),
        orderNumber: row.orderNumber,
        description: row.description,
        source: row.source,
        lastAttemptAt: row.lastAttemptAt,
        quality: counts(row.purchaseUuid),
        ...retailerBlocker(row),
      })),
    })),
  };
}
