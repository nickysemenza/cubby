import {
  financialTransactionKind,
  financialTransactionPurchaserCertainty,
  financialTransactionStatus,
  purchaseSettlementKinds,
  type FinancialTransactionPurchaserBasis,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseShortcodeFor,
  type FinancialTransactionId,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { sql, type SQL } from "drizzle-orm";

import {
  resolveLikelyPurchaser,
  type MemberHistoryCount,
  type ResolvedLikelyPurchaser,
} from "~/domains/financial-transaction/server/policy/likely-purchaser";
import { recordPartySql } from "~/domains/ledger-party/server/repo/record-party";
import { purchasePurchaserStoredOrLiveSetSql } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import type { Database, DrizzleTransaction } from "~/server/db";
import { statementMerchantKeySql } from "~/server/db/helpers/merchant-key";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { sharedListPrepare } from "~/server/generic/list/repo/field-compiler";

const voidStatus = sqlEnumConstant(
  financialTransactionStatus,
  financialTransactionStatus.enum.void,
);
const purchaseKind = sqlEnumConstant(
  financialTransactionKind,
  financialTransactionKind.enum.purchase,
);
const refundKind = sqlEnumConstant(
  financialTransactionKind,
  financialTransactionKind.enum.refund,
);
const confirmedCertainty =
  financialTransactionPurchaserCertainty.enum.confirmed;
const likelyCertainty = financialTransactionPurchaserCertainty.enum.likely;

interface MemberRef {
  partyId: LedgerPartyShortcode;
  partyName: string;
}

interface LikelyPurchaserLookup {
  vendorPartyJson: string;
  merchantPartyJson: string;
  vendorAccountsByVendor: Map<string, MemberRef[]>;
  vendorHistoryByVendor: Map<string, MemberHistoryCount[]>;
  vendorNameById: Map<string, string>;
  merchantVendorByKey: Map<string, { vendorId: string; vendorName: string }>;
  merchantHistoryByKey: Map<string, MemberHistoryCount[]>;
}

const settlementKindListSql = sql.join(
  purchaseSettlementKinds.map((kind) => sql`${kind}`),
  sql`, `,
);

/**
 * Load compact household-wide vendor/merchant attribution tables once per list
 * request so SQL filtering, faceting, sorting, and grouping share the exact
 * same heuristic verdict as {@link resolveLikelyPurchaser}.
 */
function buildResolvedLookupJson(indexed: {
  vendorAccountsByVendor: Map<string, MemberRef[]>;
  vendorHistoryByVendor: Map<string, MemberHistoryCount[]>;
  vendorNameById: Map<string, string>;
  merchantVendorByKey: Map<string, { vendorId: string; vendorName: string }>;
  merchantHistoryByKey: Map<string, MemberHistoryCount[]>;
}) {
  const vendorPartyById: Record<string, LedgerPartyShortcode> = {};
  for (const vendorId of new Set([
    ...indexed.vendorAccountsByVendor.keys(),
    ...indexed.vendorHistoryByVendor.keys(),
  ])) {
    const resolved = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: indexed.vendorNameById.get(vendorId) ?? "Vendor",
      vendorAccountMembers: indexed.vendorAccountsByVendor.get(vendorId) ?? [],
      vendorHistory: indexed.vendorHistoryByVendor.get(vendorId) ?? [],
      merchantHistory: [],
    });
    if (resolved.likelyPurchaserId !== null) {
      vendorPartyById[vendorId] = resolved.likelyPurchaserId;
    }
  }

  const merchantPartyByKey: Record<string, LedgerPartyShortcode> = {};
  for (const key of new Set([
    ...indexed.merchantVendorByKey.keys(),
    ...indexed.merchantHistoryByKey.keys(),
  ])) {
    const inferredVendor = indexed.merchantVendorByKey.get(key);
    const resolved = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: inferredVendor?.vendorName ?? null,
      vendorAccountMembers: inferredVendor
        ? (indexed.vendorAccountsByVendor.get(inferredVendor.vendorId) ?? [])
        : [],
      vendorHistory: inferredVendor
        ? (indexed.vendorHistoryByVendor.get(inferredVendor.vendorId) ?? [])
        : [],
      merchantHistory: indexed.merchantHistoryByKey.get(key) ?? [],
    });
    if (resolved.likelyPurchaserId !== null) {
      merchantPartyByKey[key] = resolved.likelyPurchaserId;
    }
  }

  return {
    vendorPartyJson: JSON.stringify(vendorPartyById),
    merchantPartyJson: JSON.stringify(merchantPartyByKey),
  };
}

async function loadLikelyPurchaserLookup(
  db: Database | DrizzleTransaction,
): Promise<LikelyPurchaserLookup> {
  const client = unwrapDb(db);
  const merchantKeySql = statementMerchantKeySql(sql`ft.merchant`);
  const [vaRows, vendorHistRows, merchantVendorRows, merchantHistRows] =
    await Promise.all([
      client.execute<{
        vendorId: string;
        vendorName: string;
        partyShortcode: string;
        partyName: string;
      }>(sql`
        SELECT
          va."vendorId"::text AS "vendorId",
          v.name AS "vendorName",
          lp.shortcode AS "partyShortcode",
          lp.name AS "partyName"
        FROM "VendorAccount" va
        JOIN "Vendor" v ON v.id = va."vendorId" AND ${notDeleted("v")}
        JOIN "LedgerParty" lp
          ON lp.id = va."ledgerPartyId"
          AND ${notDeleted("lp")}
          AND lp.kind = ${ledgerPartyKind.enum.member}
        WHERE ${notDeleted("va")}
      `),
      client.execute<{
        vendorId: string;
        vendorName: string;
        partyShortcode: string;
        partyName: string;
        cnt: number;
      }>(sql`
        WITH purchasers AS MATERIALIZED (${purchasePurchaserStoredOrLiveSetSql})
        SELECT
          p."vendorId"::text AS "vendorId",
          v.name AS "vendorName",
          purchasers.value AS "partyShortcode",
          lp.name AS "partyName",
          count(*)::int AS cnt
        FROM "Purchase" p
        JOIN purchasers ON purchasers.id = p.id
        JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
        JOIN "LedgerParty" lp
          ON lp.shortcode = purchasers.value
          AND ${notDeleted("lp")}
          AND lp.kind = ${ledgerPartyKind.enum.member}
        WHERE ${notDeleted("p")}
        GROUP BY p."vendorId", v.name, purchasers.value, lp.name
      `),
      client.execute<{
        merchantKey: string;
        vendorId: string;
        vendorName: string;
      }>(sql`
        SELECT
          grouped."merchantKey",
          grouped."vendorId",
          grouped."vendorName"
        FROM (
          SELECT
            ${merchantKeySql} AS "merchantKey",
            (array_agg(DISTINCT p."vendorId"))[1]::text AS "vendorId",
            (array_agg(DISTINCT v.name))[1] AS "vendorName",
            count(DISTINCT p."vendorId") AS vendor_cnt
          FROM "FinancialTransaction" ft
          JOIN "FinancialTransactionAllocation" fta
            ON fta."transactionId" = ft.id
            AND ${notDeleted("fta")}
            AND fta."confirmsMerchant"
          JOIN "Purchase" p ON p.id = fta."purchaseId" AND ${notDeleted("p")}
          JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
          WHERE ${notDeleted("ft")}
            AND ft.status <> ${voidStatus}
            AND ft."ledgerTransferId" IS NULL
            AND ft.kind IN (${settlementKindListSql})
            AND ft.merchant IS NOT NULL
            AND ${merchantKeySql} <> ''
          GROUP BY ${merchantKeySql}
        ) grouped
        WHERE grouped.vendor_cnt = 1
      `),
      client.execute<{
        merchantKey: string;
        partyShortcode: string;
        partyName: string;
        cnt: number;
      }>(sql`
        WITH purchasers AS MATERIALIZED (${purchasePurchaserStoredOrLiveSetSql}),
        txn_party AS (
          SELECT
            fta."transactionId",
            CASE WHEN count(DISTINCT purchasers.value) = 1
              THEN min(purchasers.value)
            END AS party
          FROM "FinancialTransactionAllocation" fta
          JOIN "Purchase" p ON p.id = fta."purchaseId" AND ${notDeleted("p")}
          JOIN purchasers ON purchasers.id = p.id
          WHERE ${notDeleted("fta")}
          GROUP BY fta."transactionId"
        )
        SELECT
          ${merchantKeySql} AS "merchantKey",
          tp.party AS "partyShortcode",
          lp.name AS "partyName",
          count(DISTINCT ft.id)::int AS cnt
        FROM "FinancialTransaction" ft
        JOIN txn_party tp ON tp."transactionId" = ft.id AND tp.party IS NOT NULL
        JOIN "LedgerParty" lp
          ON lp.shortcode = tp.party
          AND ${notDeleted("lp")}
          AND lp.kind = ${ledgerPartyKind.enum.member}
        WHERE ${notDeleted("ft")}
          AND ft.status <> ${voidStatus}
          AND ft."ledgerTransferId" IS NULL
          AND ft.kind IN (${purchaseKind}, ${refundKind})
          AND ft.merchant IS NOT NULL
          AND ${merchantKeySql} <> ''
        GROUP BY ${merchantKeySql}, tp.party, lp.name
      `),
    ]);

  const vendorAccountsByVendor = new Map<string, MemberRef[]>();
  const vendorHistoryByVendor = new Map<string, MemberHistoryCount[]>();
  const vendorNameById = new Map<string, string>();
  const merchantVendorByKey = new Map<
    string,
    { vendorId: string; vendorName: string }
  >();
  const merchantHistoryByKey = new Map<string, MemberHistoryCount[]>();

  for (const row of vaRows.rows) {
    vendorNameById.set(row.vendorId, row.vendorName);
    const list = vendorAccountsByVendor.get(row.vendorId) ?? [];
    const partyId = parseShortcodeFor("ledgerParty", row.partyShortcode);
    if (!list.some((existing) => existing.partyId === partyId)) {
      list.push({ partyId, partyName: row.partyName });
    }
    vendorAccountsByVendor.set(row.vendorId, list);
  }

  for (const row of vendorHistRows.rows) {
    vendorNameById.set(row.vendorId, row.vendorName);
    const list = vendorHistoryByVendor.get(row.vendorId) ?? [];
    list.push({
      partyId: parseShortcodeFor("ledgerParty", row.partyShortcode),
      partyName: row.partyName,
      count: Number(row.cnt),
    });
    vendorHistoryByVendor.set(row.vendorId, list);
  }

  for (const row of merchantVendorRows.rows) {
    vendorNameById.set(row.vendorId, row.vendorName);
    merchantVendorByKey.set(row.merchantKey, {
      vendorId: row.vendorId,
      vendorName: row.vendorName,
    });
  }

  for (const row of merchantHistRows.rows) {
    const list = merchantHistoryByKey.get(row.merchantKey) ?? [];
    list.push({
      partyId: parseShortcodeFor("ledgerParty", row.partyShortcode),
      partyName: row.partyName,
      count: Number(row.cnt),
    });
    merchantHistoryByKey.set(row.merchantKey, list);
  }

  const indexed = {
    vendorAccountsByVendor,
    vendorHistoryByVendor,
    vendorNameById,
    merchantVendorByKey,
    merchantHistoryByKey,
  };
  return {
    ...buildResolvedLookupJson(indexed),
    ...indexed,
  };
}

/** Shared per-request lookup for SQL filters, facets, grouping, and sorting. */
const likelyPurchaserLookup = sharedListPrepare(loadLikelyPurchaserLookup);

const confirmedPartySql = (txId: SQL): SQL<LedgerPartyShortcode | null> => sql`
  coalesce(
    (SELECT CASE WHEN count(DISTINCT linked.party) = 1 THEN min(linked.party) END
     FROM (
       SELECT ${recordPartySql("purchase", sql`fta."purchaseId"`)} AS party
       FROM "FinancialTransactionAllocation" fta
       JOIN "Purchase" p ON p.id = fta."purchaseId" AND ${notDeleted("p")}
       WHERE fta."transactionId" = ${txId} AND ${notDeleted("fta")}
     ) linked
     WHERE linked.party IS NOT NULL),
    ${recordPartySql("financialTransaction", txId)}
  )
`;

const directVendorIdSql = (txId: SQL, merchantVendorId: SQL): SQL => sql`
  coalesce(
    (SELECT CASE WHEN count(DISTINCT p."vendorId") = 1 THEN (array_agg(DISTINCT p."vendorId"))[1] END
     FROM "FinancialTransactionAllocation" fta
     JOIN "Purchase" p ON p.id = fta."purchaseId" AND ${notDeleted("p")}
     WHERE fta."transactionId" = ${txId} AND ${notDeleted("fta")}),
    ${merchantVendorId}
  )
`;

const heuristicEligibleSql = (
  status: SQL,
  ledgerTransferId: SQL,
  kind: SQL,
): SQL => sql`(
  ${status} <> ${voidStatus}
  AND ${ledgerTransferId} IS NULL
  AND ${kind} IN (${purchaseKind}, ${refundKind})
)`;

const lookupLikelyPartySql = (
  lookup: LikelyPurchaserLookup,
  txId: SQL,
  merchantVendorId: SQL,
  merchant: SQL,
): SQL => sql`(
  SELECT CASE
    WHEN lp_ctx.eff_vendor_id IS NOT NULL THEN (${lookup.vendorPartyJson}::jsonb ->> lp_ctx.eff_vendor_id::text)
    WHEN ${merchant} IS NOT NULL THEN (${lookup.merchantPartyJson}::jsonb ->> ${statementMerchantKeySql(merchant)})
    ELSE NULL::text
  END
  FROM (SELECT ${directVendorIdSql(txId, merchantVendorId)} AS eff_vendor_id) lp_ctx
)`;

const transactionPartySignalsSql = (lookup: LikelyPurchaserLookup) => {
  const txId = sql`"FinancialTransaction"."id"`;
  return {
    confirmed: confirmedPartySql(txId),
    eligible: heuristicEligibleSql(
      sql`"FinancialTransaction"."status"`,
      sql`"FinancialTransaction"."ledgerTransferId"`,
      sql`"FinancialTransaction"."kind"`,
    ),
    likely: lookupLikelyPartySql(
      lookup,
      txId,
      sql`"FinancialTransaction"."merchantVendorId"`,
      sql`"FinancialTransaction"."merchant"`,
    ),
  };
};

/** Derived `likelyPurchaserId` value for `listScaffold` (filter, facet, sort, group). */
export const likelyPurchaserIdDerivedSql = likelyPurchaserLookup.value(
  (lookup) => {
    const { confirmed, eligible, likely } = transactionPartySignalsSql(lookup);
    return sql<
      string | null
    >`coalesce(${confirmed}, CASE WHEN ${eligible} THEN ${likely} END)`;
  },
  { projection: "binding" },
);

/** Derived `likelyPurchaserCertainty` value for `listScaffold` (filter, facet, sort, group). */
export const likelyPurchaserCertaintyDerivedSql = likelyPurchaserLookup.value(
  (lookup) => {
    const { confirmed, eligible, likely } = transactionPartySignalsSql(lookup);
    return sql<string | null>`CASE
      WHEN ${confirmed} IS NOT NULL THEN ${confirmedCertainty}::text
      WHEN ${eligible} AND ${likely} IS NOT NULL THEN ${likelyCertainty}::text
      ELSE NULL::text
    END`;
  },
  { projection: "binding" },
);

type HydratePageRow = {
  id: FinancialTransactionId;
  status: string;
  kind: string;
  ledgerTransferId: string | null;
  merchant: string | null;
  purchasePartyCode: string | null;
  purchasePartyName: string | null;
  cardholderCode: string | null;
  cardholderName: string | null;
  directVendorId: string | null;
  directVendorName: string | null;
};

const toMemberRef = (
  code: string | null,
  name: string | null,
): MemberRef | null =>
  code && name
    ? { partyId: parseShortcodeFor("ledgerParty", code), partyName: name }
    : null;

function resolvePageRow(
  row: HydratePageRow,
  lookup: LikelyPurchaserLookup,
): ResolvedLikelyPurchaser {
  const merchantKey =
    row.merchant !== null ? statementMerchantKey(row.merchant) : "";
  const inferredVendor =
    row.directVendorId === null && merchantKey !== ""
      ? (lookup.merchantVendorByKey.get(merchantKey) ?? null)
      : null;
  const effVendorId = row.directVendorId ?? inferredVendor?.vendorId ?? null;
  const effVendorName =
    row.directVendorName ??
    inferredVendor?.vendorName ??
    (effVendorId ? (lookup.vendorNameById.get(effVendorId) ?? null) : null);

  const heuristicEligible =
    row.status !== financialTransactionStatus.enum.void &&
    row.ledgerTransferId === null &&
    (row.kind === financialTransactionKind.enum.purchase ||
      row.kind === financialTransactionKind.enum.refund);

  return resolveLikelyPurchaser({
    purchasePurchaser: toMemberRef(
      row.purchasePartyCode,
      row.purchasePartyName,
    ),
    soleCardholder: toMemberRef(row.cardholderCode, row.cardholderName),
    heuristicEligible,
    vendorName: effVendorName,
    vendorAccountMembers: effVendorId
      ? (lookup.vendorAccountsByVendor.get(effVendorId) ?? [])
      : [],
    vendorHistory: effVendorId
      ? (lookup.vendorHistoryByVendor.get(effVendorId) ?? [])
      : [],
    merchantHistory:
      merchantKey !== ""
        ? (lookup.merchantHistoryByKey.get(merchantKey) ?? [])
        : [],
  });
}

/**
 * Batch-resolve full `likelyPurchaserId`, `likelyPurchaserCertainty`, and
 * `likelyPurchaserBasis` for one page of FinancialTransactions.
 */
export async function loadFinancialTransactionLikelyPurchasers(
  db: Database | DrizzleTransaction,
  ids: readonly FinancialTransactionId[],
): Promise<Map<FinancialTransactionId, ResolvedLikelyPurchaser>> {
  const result = new Map<FinancialTransactionId, ResolvedLikelyPurchaser>();
  if (ids.length === 0) return result;
  const client = unwrapDb(db);

  const [lookup, pageRows] = await Promise.all([
    loadLikelyPurchaserLookup(db),
    client.execute<HydratePageRow>(sql`
      SELECT
        ft.id,
        ft.status::text AS status,
        ft.kind::text AS kind,
        ft."ledgerTransferId"::text AS "ledgerTransferId",
        ft.merchant,
        pp.party AS "purchasePartyCode",
        pp_lp.name AS "purchasePartyName",
        ch.party AS "cardholderCode",
        ch_lp.name AS "cardholderName",
        dv.vendor_id::text AS "directVendorId",
        dv_v.name AS "directVendorName"
      FROM "FinancialTransaction" ft
      LEFT JOIN LATERAL (
        SELECT CASE WHEN count(DISTINCT linked.party) = 1 THEN min(linked.party) END AS party
        FROM (
          SELECT ${recordPartySql("purchase", sql`fta."purchaseId"`)} AS party
          FROM "FinancialTransactionAllocation" fta
          JOIN "Purchase" p ON p.id = fta."purchaseId" AND ${notDeleted("p")}
          WHERE fta."transactionId" = ft.id AND ${notDeleted("fta")}
        ) linked
        WHERE linked.party IS NOT NULL
      ) pp ON true
      LEFT JOIN "LedgerParty" pp_lp
        ON pp_lp.shortcode = pp.party AND ${notDeleted("pp_lp")}
      LEFT JOIN LATERAL (
        SELECT ${recordPartySql("financialTransaction", sql`ft.id`)} AS party
      ) ch ON true
      LEFT JOIN "LedgerParty" ch_lp
        ON ch_lp.shortcode = ch.party AND ${notDeleted("ch_lp")}
      LEFT JOIN LATERAL (
        SELECT ${directVendorIdSql(sql`ft.id`, sql`ft."merchantVendorId"`)} AS vendor_id
      ) dv ON true
      LEFT JOIN "Vendor" dv_v
        ON dv_v.id = dv.vendor_id AND ${notDeleted("dv_v")}
      WHERE ft.id = ANY(${uuidArrayParam(ids)})
    `),
  ]);

  for (const row of pageRows.rows) {
    result.set(row.id, resolvePageRow(row, lookup));
  }

  return result;
}

export const EMPTY_LIKELY_PURCHASER_BASIS: FinancialTransactionPurchaserBasis =
  {
    certainty: "unknown",
    source: "none",
    partyId: null,
    partyName: null,
    vendorName: null,
    matchedCount: null,
    totalCount: null,
    splits: [],
  };
