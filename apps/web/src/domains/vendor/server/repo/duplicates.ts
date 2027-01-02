import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql, type SQL } from "drizzle-orm";

import { identityPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS } from "~/domains/purchase/server/policy/duplicates";
import {
  countLikelyCrossStorePurchasePairs,
  effectivePurchaseTotalSql,
  firstBankRefundDateSql,
} from "~/domains/purchase/server/repo/duplicates";
import {
  areStoreNamesRelated,
  evaluateVendorDuplicateEvidence,
  matchStoreNameExtends,
  STORE_NAME_EXTENDS_MIN_WORDS,
  STORE_SHARED_ALIAS_MIN_LENGTH,
  storeNameKey,
  storeNameWords,
  type VendorDuplicateCandidate,
  type VendorDuplicateEvidence,
  type VendorDuplicateRecord,
} from "~/domains/vendor/server/policy/duplicates";
import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import { readDistinctVendorPairs } from "~/domains/vendor/server/repo/vendor-name-match";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  clampSweepLimit,
  defineDuplicateDetector,
  type DuplicateCandidateBatch,
  type DuplicateScope,
} from "~/server/generic/duplicates/core";
import {
  defineDuplicateType,
  type DuplicateMemberDisplay,
} from "~/server/generic/duplicates/registry";

type VendorPairRow = {
  left_id: string;
  right_id: string;
};

type LiveVendorRow = {
  id: string;
  shortcode: string;
  name: string;
  aliases: string[] | null;
  system_key: string | null;
  has_live_purchase: boolean;
};

/**
 * Bounded set-based SQL query for Store pairs linked by a cross-store Purchase
 * pair that can rank `likely` or `proof` (exact amount within 1 day, same-day
 * unpaid, same own order number with equal total, or own order number in the
 * other Purchase's linked mail). Name/alias/extends candidates are built in
 * TypeScript from the single-owner `storeNameWords`/`storeNameKey` helpers so
 * accents, legal suffixes, and `.com` match identically everywhere.
 */
export function buildVendorCrossPurchaseCandidatePairsSql(
  anchorIds: readonly VendorId[],
  enforceOrdered: boolean,
): SQL {
  const normP = normalizedOrderIdSql(sql`p."orderId"`);
  const pairOrder = (left: SQL, right: SQL) =>
    enforceOrdered ? sql`${left} < ${right}` : sql`${left} <> ${right}`;
  const emitPair = (left: SQL, right: SQL) =>
    enforceOrdered
      ? sql`${left} AS left_id, ${right} AS right_id`
      : sql`LEAST(${left}, ${right}) AS left_id, GREATEST(${left}, ${right}) AS right_id`;

  const activePurchase = (alias: string) =>
    sql`${notDeleted(alias)} AND ${sql.identifier(alias)}."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}`;
  const effBp = effectivePurchaseTotalSql("bp");
  const refundDateBp = firstBankRefundDateSql("bp");

  return sql`
    WITH live_vendors AS MATERIALIZED (
      SELECT
        v.id,
        v."systemKey",
        (v.id = ANY(${uuidArrayParam(anchorIds)})) AS is_anchor
      FROM "Vendor" v
      WHERE ${notDeleted("v")}
    ),
    anchor_purchases AS MATERIALIZED (
      SELECT
        p.id,
        p."vendorId",
        v."systemKey",
        p.date,
        CASE WHEN p."orderId" IS NOT NULL THEN ${normP} ELSE '' END AS norm_order_id,
        ${effectivePurchaseTotalSql("p")} AS eff_total,
        ${firstBankRefundDateSql("p")} AS first_refund_date,
        EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" fa
          WHERE fa."purchaseId" = p.id AND ${notDeleted("fa")}
        ) AS has_alloc
      FROM "Purchase" p
      JOIN live_vendors v ON v.id = p."vendorId" AND v.is_anchor
      WHERE ${activePurchase("p")}
    ),
    cross_purchase_exact AS (
      SELECT ${emitPair(sql`ap."vendorId"`, sql`bp."vendorId"`)}
      FROM anchor_purchases ap
      JOIN "Purchase" bp
        ON ${activePurchase("bp")}
        AND bp."vendorId" <> ap."vendorId"
        AND bp.date BETWEEN ap.date - ${PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS}::int
                        AND ap.date + ${PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS}::int
      JOIN live_vendors bv
        ON bv.id = bp."vendorId"
        AND ${pairOrder(sql`ap."vendorId"`, sql`bv.id`)}
        AND NOT (ap."systemKey" IS NOT NULL AND bv."systemKey" IS NOT NULL)
      WHERE ap.date IS NOT NULL
        AND ap.eff_total IS NOT NULL
        AND ap.eff_total > 0
        AND (
          NOT ap.has_alloc
          OR NOT EXISTS (
            SELECT 1 FROM "FinancialTransactionAllocation" fa
            WHERE fa."purchaseId" = bp.id AND ${notDeleted("fa")}
          )
        )
        AND (
          ap.has_alloc
          OR ${refundDateBp} IS NULL
          OR ap.date < ${refundDateBp}
        )
        AND (
          NOT ap.has_alloc
          OR ap.first_refund_date IS NULL
          OR bp.date < ap.first_refund_date
        )
        AND (
          (
            bp."statedTotalMinor" = ap.eff_total
            AND NOT EXISTS (
              SELECT 1 FROM "FinancialTransactionAllocation" fa
              WHERE fa."purchaseId" = bp.id AND ${notDeleted("fa")}
            )
          )
          OR ${effBp} = ap.eff_total
        )
    ),
    cross_purchase_same_order AS (
      SELECT ${emitPair(sql`ap."vendorId"`, sql`bp."vendorId"`)}
      FROM anchor_purchases ap
      JOIN "Purchase" bp
        ON ${activePurchase("bp")}
        AND bp."vendorId" <> ap."vendorId"
        AND bp."orderId" IS NOT NULL
        AND md5(${normalizedOrderIdSql(sql`bp."orderId"`)}) = md5(ap.norm_order_id)
        AND ${normalizedOrderIdSql(sql`bp."orderId"`)} = ap.norm_order_id
      JOIN live_vendors bv
        ON bv.id = bp."vendorId"
        AND ${pairOrder(sql`ap."vendorId"`, sql`bv.id`)}
        AND NOT (ap."systemKey" IS NOT NULL AND bv."systemKey" IS NOT NULL)
      WHERE ap.norm_order_id <> ''
        AND ap.eff_total IS NOT NULL
        AND ap.eff_total > 0
        AND (
          bp."statedTotalMinor" = ap.eff_total
          OR ${effBp} = ap.eff_total
        )
    ),
    cross_purchase_mail AS (
      SELECT ${emitPair(sql`ap."vendorId"`, sql`bp."vendorId"`)}
      FROM anchor_purchases ap
      JOIN "Email" e
        ON ${notDeleted("e")}
        AND jsonb_typeof(e."orderKeys") = 'array'
        AND e."orderKeys" ? ap.norm_order_id
      JOIN LATERAL (
        SELECT epl."purchaseId" FROM "EmailPurchaseLink" epl
        WHERE epl."emailId" = e.id
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        UNION
        SELECT obs."purchaseId" FROM "SourceOrderObservation" obs
        WHERE obs."emailId" = e.id AND obs."purchaseId" IS NOT NULL
      ) lnk ON true
      JOIN "Purchase" bp
        ON bp.id = lnk."purchaseId"
        AND ${activePurchase("bp")}
        AND bp."vendorId" <> ap."vendorId"
        AND bp."orderId" IS NULL
      JOIN live_vendors bv
        ON bv.id = bp."vendorId"
        AND ${pairOrder(sql`ap."vendorId"`, sql`bv.id`)}
        AND NOT (ap."systemKey" IS NOT NULL AND bv."systemKey" IS NOT NULL)
      WHERE ap.norm_order_id <> ''
      UNION
      SELECT ${emitPair(sql`ap."vendorId"`, sql`bp."vendorId"`)}
      FROM anchor_purchases ap
      JOIN LATERAL (
        SELECT epl."emailId" FROM "EmailPurchaseLink" epl
        WHERE epl."purchaseId" = ap.id
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        UNION
        SELECT obs."emailId" FROM "SourceOrderObservation" obs
        WHERE obs."purchaseId" = ap.id AND obs."emailId" IS NOT NULL
      ) lnk ON true
      JOIN "Email" e ON e.id = lnk."emailId" AND ${notDeleted("e")}
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(e."orderKeys") = 'array' THEN e."orderKeys" ELSE '[]'::jsonb END
      ) AS k(val)
      JOIN "Purchase" bp
        ON ${activePurchase("bp")}
        AND bp."vendorId" <> ap."vendorId"
        AND bp."orderId" IS NOT NULL
        AND md5(${normalizedOrderIdSql(sql`bp."orderId"`)}) = md5(upper(btrim(k.val)))
        AND ${normalizedOrderIdSql(sql`bp."orderId"`)} = upper(btrim(k.val))
      JOIN live_vendors bv
        ON bv.id = bp."vendorId"
        AND ${pairOrder(sql`ap."vendorId"`, sql`bv.id`)}
        AND NOT (ap."systemKey" IS NOT NULL AND bv."systemKey" IS NOT NULL)
      WHERE ap.norm_order_id = ''
        AND btrim(k.val) <> ''
    )
    SELECT left_id::text AS left_id, right_id::text AS right_id
    FROM (
      SELECT left_id, right_id FROM cross_purchase_exact
      UNION
      SELECT left_id, right_id FROM cross_purchase_same_order
      UNION
      SELECT left_id, right_id FROM cross_purchase_mail
    ) pairs
    ORDER BY left_id, right_id
  `;
}

function addToBucket<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function collectNameCandidatePairs(
  allVendors: readonly VendorDuplicateRecord[],
  anchors: readonly VendorDuplicateRecord[],
  enforceOrdered: boolean,
): Map<string, readonly [VendorId, VendorId]> {
  const byNameKey = new Map<string, VendorDuplicateRecord[]>();
  const byTwoWordPrefix = new Map<string, VendorDuplicateRecord[]>();
  const byAliasKey = new Map<string, VendorDuplicateRecord[]>();

  for (const record of allVendors) {
    const key = storeNameKey(record.name);
    if (key !== "") addToBucket(byNameKey, key, record);

    if (!record.hasLivePurchase) continue;
    const words = storeNameWords(record.name);
    if (words.length >= STORE_NAME_EXTENDS_MIN_WORDS) {
      addToBucket(byTwoWordPrefix, `${words[0]} ${words[1]}`, record);
    }
    const seenKeys = new Set<string>();
    for (const label of [record.name, ...record.aliases]) {
      const labelKey = storeNameKey(label);
      if (
        labelKey.length < STORE_SHARED_ALIAS_MIN_LENGTH ||
        seenKeys.has(labelKey)
      ) {
        continue;
      }
      seenKeys.add(labelKey);
      addToBucket(byAliasKey, labelKey, record);
    }
  }

  const pairs = new Map<string, readonly [VendorId, VendorId]>();
  const addPair = (
    anchor: VendorDuplicateRecord,
    other: VendorDuplicateRecord,
  ) => {
    if (anchor.id === other.id) return;
    if (enforceOrdered && !(anchor.id < other.id)) return;
    if (anchor.systemKey !== null && other.systemKey !== null) return;
    const ordered: readonly [VendorId, VendorId] =
      anchor.id < other.id ? [anchor.id, other.id] : [other.id, anchor.id];
    pairs.set(identityPairKey("vendor", ordered[0], ordered[1]), ordered);
  };

  for (const anchor of anchors) {
    const key = storeNameKey(anchor.name);
    if (key !== "") {
      for (const peer of byNameKey.get(key) ?? []) {
        addPair(anchor, peer);
      }
    }

    if (!anchor.hasLivePurchase) continue;
    const words = storeNameWords(anchor.name);
    if (words.length >= STORE_NAME_EXTENDS_MIN_WORDS) {
      for (const peer of byTwoWordPrefix.get(`${words[0]} ${words[1]}`) ?? []) {
        if (matchStoreNameExtends(anchor.name, peer.name)) {
          addPair(anchor, peer);
        }
      }
    }
    for (const label of [anchor.name, ...anchor.aliases]) {
      const labelKey = storeNameKey(label);
      if (labelKey.length < STORE_SHARED_ALIAS_MIN_LENGTH) continue;
      for (const peer of byAliasKey.get(labelKey) ?? []) {
        addPair(anchor, peer);
      }
    }
  }

  return pairs;
}

/**
 * Load bounded Store (Vendor) duplicate candidates with every input needed by
 * `evaluateVendorDuplicateEvidence` in set-based queries (no per-pair queries).
 */
export async function loadVendorDuplicateCandidates(
  db: Database,
  scope: DuplicateScope<VendorId>,
): Promise<DuplicateCandidateBatch<VendorDuplicateCandidate, VendorId>> {
  const q = repositoryQueries(db);
  const enforceOrdered = scope.kind === "sweep";

  const { rows: liveVendorRows } = await q.execute<LiveVendorRow>(sql`
    SELECT
      v.id::text AS id,
      v.shortcode,
      v.name,
      v.aliases,
      v."systemKey" AS system_key,
      EXISTS (
        SELECT 1 FROM "Purchase" p
        WHERE p."vendorId" = v.id
          AND ${notDeleted("p")}
      ) AS has_live_purchase
    FROM "Vendor" v
    WHERE ${notDeleted("v")}
    ORDER BY v.id
  `);

  const allVendors: VendorDuplicateRecord[] = liveVendorRows.map((row) => ({
    id: parseEntityId("vendor", row.id),
    shortcode: row.shortcode,
    name: row.name,
    aliases: row.aliases ?? [],
    systemKey: row.system_key,
    hasLivePurchase: Boolean(row.has_live_purchase),
  }));
  const byId = new Map<VendorId, VendorDuplicateRecord>(
    allVendors.map((record) => [record.id, record]),
  );

  let anchors: VendorDuplicateRecord[];
  let nextCursor: { readonly afterId: VendorId } | null = null;

  if (scope.kind === "sweep") {
    const limit = clampSweepLimit(scope.limit);
    const afterId = scope.afterId ?? null;
    const afterCursor = afterId
      ? allVendors.filter((record) => record.id > afterId)
      : allVendors;
    const hasMore = afterCursor.length > limit;
    anchors = afterCursor.slice(0, limit);
    if (hasMore && anchors.length > 0) {
      nextCursor = { afterId: anchors.at(-1)!.id };
    }
  } else {
    const uniqueIds = [...new Set(scope.ids)];
    anchors = uniqueIds
      .map((id) => byId.get(id))
      .filter(
        (record): record is VendorDuplicateRecord => record !== undefined,
      );
  }

  if (anchors.length === 0) {
    return { candidates: [], nextCursor };
  }

  const anchorIds = anchors.map((record) => record.id);
  const namePairs = collectNameCandidatePairs(
    allVendors,
    anchors,
    enforceOrdered,
  );

  const crossPurchaseRes = await q.execute<VendorPairRow>(
    buildVendorCrossPurchaseCandidatePairsSql(anchorIds, enforceOrdered),
  );
  const relatedCrossPurchasePairs: (readonly [VendorId, VendorId])[] = [];
  for (const row of crossPurchaseRes.rows) {
    const leftId = parseEntityId("vendor", row.left_id);
    const rightId = parseEntityId("vendor", row.right_id);
    const left = byId.get(leftId);
    const right = byId.get(rightId);
    if (!left || !right) continue;
    if (!areStoreNamesRelated(left, right)) continue;
    const ordered: readonly [VendorId, VendorId] =
      leftId < rightId ? [leftId, rightId] : [rightId, leftId];
    const key = identityPairKey("vendor", ordered[0], ordered[1]);
    if (!namePairs.has(key)) {
      namePairs.set(key, ordered);
    }
    relatedCrossPurchasePairs.push(ordered);
  }

  if (namePairs.size === 0) {
    return { candidates: [], nextCursor };
  }

  // Also count likely Purchase pairs for name-matched candidates whose names
  // are related and that both have live Purchases.
  const pairsToCountMap = new Map<string, readonly [VendorId, VendorId]>();
  for (const pair of relatedCrossPurchasePairs) {
    pairsToCountMap.set(identityPairKey("vendor", pair[0], pair[1]), pair);
  }
  for (const [key, pair] of namePairs) {
    if (pairsToCountMap.has(key)) continue;
    const left = byId.get(pair[0]);
    const right = byId.get(pair[1]);
    if (
      left &&
      right &&
      left.hasLivePurchase &&
      right.hasLivePurchase &&
      areStoreNamesRelated(left, right)
    ) {
      pairsToCountMap.set(key, pair);
    }
  }

  const [distinctPairs, crossPurchaseCounts] = await Promise.all([
    readDistinctVendorPairs(db),
    countLikelyCrossStorePurchasePairs(db, [...pairsToCountMap.values()]),
  ]);

  const candidates: VendorDuplicateCandidate[] = [];
  for (const [pairKey, [leftId, rightId]] of namePairs) {
    const left = byId.get(leftId);
    const right = byId.get(rightId);
    if (!left || !right) continue;
    candidates.push({
      kind: "pair",
      leftId,
      rightId,
      left,
      right,
      markedDistinct: distinctPairs.has(pairKey),
      likelyPurchasePairCount: crossPurchaseCounts.get(pairKey) ?? 0,
    });
  }

  return { candidates, nextCursor };
}

/** Read-only Store (Vendor) duplicate detector declared into the shared core. */
export const vendorDuplicateDetector = defineDuplicateDetector<
  "vendor",
  VendorDuplicateCandidate,
  VendorDuplicateEvidence,
  VendorId
>({
  entity: "vendor",
  candidates: loadVendorDuplicateCandidates,
  evidence: evaluateVendorDuplicateEvidence,
});

type VendorDisplayRow = {
  id: string;
  shortcode: string;
  name: string;
  created_at: Date | string;
  purchase_count: number;
};

/**
 * Set-based display facts declared for Stores in `duplicates.list`:
 * number of live Purchases (the store name is already the record's pill label).
 */
export async function loadVendorDuplicateDisplay(
  db: Database,
  ids: readonly VendorId[],
): Promise<ReadonlyMap<VendorId, DuplicateMemberDisplay>> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Map();

  const { rows } = await repositoryQueries(db).execute<VendorDisplayRow>(sql`
    SELECT
      v.id::text AS id,
      v.shortcode,
      v.name,
      v."createdAt" AS created_at,
      (
        SELECT count(*)::int
        FROM "Purchase" p
        WHERE p."vendorId" = v.id
          AND ${notDeleted("p")}
      ) AS purchase_count
    FROM "Vendor" v
    WHERE v.id = ANY(${uuidArrayParam(uniqueIds)})
      AND ${notDeleted("v")}
  `);

  const display = new Map<VendorId, DuplicateMemberDisplay>();
  for (const row of rows) {
    const id = parseEntityId("vendor", row.id);
    const createdAt =
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(row.created_at).toISOString();
    display.set(id, {
      id,
      shortcode: row.shortcode,
      label: row.name,
      connectionCount: row.purchase_count,
      createdAt,
      facts: [
        {
          key: "purchaseCount",
          label: "Purchases",
          value: countLabel(row.purchase_count, "purchase", {
            formatted: true,
          }),
        },
      ],
    });
  }
  return display;
}

/** Cap on open Store duplicate rows at any time. */
export const VENDOR_DUPLICATE_OPEN_CAP = 200;

/**
 * Store (Vendor) registration for the shared Likely duplicates list.
 * Active for keep-separate and undoable merge review through `mergeVendors`.
 */
export const vendorDuplicateType = defineDuplicateType({
  entity: "vendor",
  label: "Stores",
  singularLabel: "Store",
  active: true,
  volumeBudget: VENDOR_DUPLICATE_OPEN_CAP,
  detector: vendorDuplicateDetector,
  loadDisplay: loadVendorDuplicateDisplay,
  merge: async (db, { targetShortcode, donorShortcodes, actor }) => {
    const { vendor: merged, receiptId } = await mergeVendors(
      db,
      {
        keepId: parseShortcodeFor("vendor", targetShortcode),
        mergeIds: donorShortcodes.map((code) =>
          parseShortcodeFor("vendor", code),
        ),
      },
      actor,
    );
    return {
      receiptId,
      survivor: {
        shortcode: merged.id,
        label: merged.name,
      },
    };
  },
});
