import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { MIN_COMPACT_MERCHANT_KEY_LENGTH } from "@cubby/schemas/statement-answers";
import { and, asc, gt, inArray, sql, type SQL } from "drizzle-orm";

import { identityPairKey } from "~/domains/financial-transaction/server/policy/finance-duplicate-convergence";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { PURCHASE_CROSS_STORE_EXACT_STRONG_WINDOW_DAYS } from "~/domains/purchase/server/policy/duplicates";
import { countLikelyCrossStorePurchasePairs } from "~/domains/purchase/server/repo/duplicates";
import {
  evaluateVendorDuplicateEvidence,
  STORE_SPELLING_LONG_MAX_EDIT_DISTANCE,
  STORE_SPELLING_MIN_LENGTH,
  vendorDistinctSiteDomains,
  vendorExclusiveSenderKeys,
  type VendorDuplicateCandidate,
  type VendorDuplicateEvidence,
  type VendorDuplicateRecord,
} from "~/domains/vendor/server/policy/duplicates";
import { readDistinctVendorPairs } from "~/domains/vendor/server/repo/vendor-name-match";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";
import {
  clampSweepLimit,
  defineDuplicateDetector,
  type DuplicateCandidateBatch,
  type DuplicateScope,
} from "~/server/generic/duplicates/core";

/** Minimum trigram similarity guaranteed for 2-edit pairs of 9+ chars and 1-edit pairs of 5+ chars. */
const STORE_SPELLING_TRIGRAM_FLOOR = 0.25;

/** Minimum normalized name length before whole-word containment can match two stores. */
const STORE_CONTAINS_MIN_LENGTH = 4;

type VendorPairRow = {
  left_id: string;
  right_id: string;
};

/**
 * Bounded set-based candidate pair query for Stores (Vendors).
 *
 * Covers every positive Store evidence signal:
 * 1. Name or alias match (same normalized name, compact key equality, whole-word
 *    containment, or small spelling difference via `pg_trgm`).
 * 2. Shared order email sender used by exactly 2 live Vendors (no third store).
 * 3. Shared website or browser domain host/registrable suffix used by 2 live Vendors.
 * 4. Cross-store Purchase pairs that can rank `likely` or `proof` (exact amount
 *    within 1 day, same-day unpaid, or own order number in the other's linked mail).
 *
 * When `enforceOrdered` is true (`sweep` mode), every pair satisfies
 * `left_id < right_id` with `left_id` in `anchorIds`, so a full keyset sweep
 * returns every pair at most once. When `enforceOrdered` is false (`ids` mode),
 * every pair touching `anchorIds` is returned once in `(LEAST, GREATEST)` order.
 */
export function buildVendorCandidatePairsSql(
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

  const effectiveTotalFor = (alias: string) => {
    const t = sql.identifier(alias);
    return sql`CASE
      WHEN EXISTS (
        SELECT 1 FROM "FinancialTransactionAllocation" fa
        WHERE fa."purchaseId" = ${t}.id AND ${notDeleted("fa")}
      ) AND NOT EXISTS (
        SELECT 1 FROM "Expense" ex
        WHERE ex."purchaseId" = ${t}.id AND ${notDeleted("ex")}
          AND ex."lineBasis" = ${expenseLineBasisSchema.enum.item_line}
      ) THEN COALESCE(
        (SELECT sum(fa."amountMinor") FROM "FinancialTransactionAllocation" fa
         WHERE fa."purchaseId" = ${t}.id AND ${notDeleted("fa")}),
        ${t}."statedTotalMinor"
      )
      ELSE COALESCE(
        ${t}."statedTotalMinor",
        (SELECT sum(ex."costMinor") FROM "Expense" ex
         WHERE ex."purchaseId" = ${t}.id AND ${notDeleted("ex")}
           AND NOT ex.future AND ex."economicRole" = ${expenseEconomicRoleSchema.enum.vendor}
           AND ex."costMinor" IS NOT NULL)
      )
    END`;
  };

  return sql`
    WITH live_vendors AS MATERIALIZED (
      SELECT
        v.id,
        v."systemKey",
        v.name,
        v.aliases,
        v.website,
        v."browserDomains",
        v."orderEmailSenders",
        (v.id = ANY(${uuidArrayParam(anchorIds)})) AS is_anchor
      FROM "Vendor" v
      WHERE ${notDeleted("v")}
    ),
    vendor_labels AS MATERIALIZED (
      SELECT DISTINCT
        v.id,
        v."systemKey",
        v.is_anchor,
        trim(
          regexp_replace(
            regexp_replace(
              regexp_replace(lower(lbl), '[^[:alnum:]]+', ' ', 'g'),
              '\\m(inc|llc|co|corp|corporation|home improvement|market|america)\\M',
              ' ',
              'g'
            ),
            '\\s+',
            ' ',
            'g'
          )
        ) AS norm_name,
        regexp_replace(lower(lbl), '[^[:alnum:]]+', '', 'g') AS compact_name
      FROM live_vendors v
      CROSS JOIN LATERAL unnest(ARRAY[v.name] || v.aliases) AS lbl
      WHERE btrim(lbl) <> ''
    ),
    anchor_labels AS MATERIALIZED (
      SELECT id, "systemKey", norm_name, compact_name
      FROM vendor_labels
      WHERE is_anchor
    ),
    name_matches AS (
      SELECT ${emitPair(sql`a.id`, sql`b.id`)}
      FROM anchor_labels a
      JOIN vendor_labels b
        ON ${pairOrder(sql`a.id`, sql`b.id`)}
        AND NOT (a."systemKey" IS NOT NULL AND b."systemKey" IS NOT NULL)
      WHERE (
        (a.norm_name <> '' AND a.norm_name = b.norm_name)
        OR (
          length(a.compact_name) >= ${MIN_COMPACT_MERCHANT_KEY_LENGTH}::int
          AND a.compact_name = b.compact_name
        )
        OR (
          length(a.norm_name) >= ${STORE_CONTAINS_MIN_LENGTH}::int
          AND position(' ' || a.norm_name || ' ' in ' ' || b.norm_name || ' ') > 0
        )
        OR (
          length(b.norm_name) >= ${STORE_CONTAINS_MIN_LENGTH}::int
          AND position(' ' || b.norm_name || ' ' in ' ' || a.norm_name || ' ') > 0
        )
        OR (
          least(length(a.compact_name), length(b.compact_name)) >= ${STORE_SPELLING_MIN_LENGTH}::int
          AND abs(length(a.compact_name) - length(b.compact_name)) <= ${STORE_SPELLING_LONG_MAX_EDIT_DISTANCE}::int
          AND similarity(a.compact_name, b.compact_name) >= ${STORE_SPELLING_TRIGRAM_FLOOR}::double precision
        )
      )
    ),
    vendor_senders AS MATERIALIZED (
      SELECT DISTINCT v.id, v."systemKey", v.is_anchor, lower(btrim(s)) AS sender
      FROM live_vendors v
      CROSS JOIN LATERAL unnest(v."orderEmailSenders") AS s
      WHERE btrim(s) <> ''
    ),
    exclusive_senders AS MATERIALIZED (
      SELECT sender
      FROM vendor_senders
      GROUP BY sender
      HAVING count(DISTINCT id) = 2
    ),
    sender_matches AS (
      SELECT ${emitPair(sql`a.id`, sql`b.id`)}
      FROM vendor_senders a
      JOIN exclusive_senders es ON es.sender = a.sender
      JOIN vendor_senders b
        ON b.sender = a.sender
        AND ${pairOrder(sql`a.id`, sql`b.id`)}
        AND NOT (a."systemKey" IS NOT NULL AND b."systemKey" IS NOT NULL)
      WHERE a.is_anchor
    ),
    vendor_hosts AS MATERIALIZED (
      SELECT DISTINCT
        v.id,
        v."systemKey",
        v.is_anchor,
        CASE
          WHEN host ~ '\\.(co|com|org|net|gov|edu|ac)\\.[a-z]{2}$'
            THEN substring(host from '([^.]+\\.[^.]+\\.[^.]+)$')
          ELSE substring(host from '([^.]+\\.[^.]+)$')
        END AS reg_domain
      FROM (
        SELECT
          v.id,
          v."systemKey",
          v.is_anchor,
          regexp_replace(
            regexp_replace(
              regexp_replace(
                regexp_replace(lower(btrim(raw_site)), '^https?://', ''),
                '/.*$',
                ''
              ),
              ':[0-9]+$',
              ''
            ),
            '^www\\.',
            ''
          ) AS host
        FROM live_vendors v
        CROSS JOIN LATERAL unnest(
          CASE
            WHEN v.website IS NOT NULL THEN ARRAY[v.website] || v."browserDomains"
            ELSE v."browserDomains"
          END
        ) AS raw_site
        WHERE raw_site IS NOT NULL AND btrim(raw_site) <> ''
      ) v
      WHERE host LIKE '%.%'
    ),
    exclusive_domains AS MATERIALIZED (
      SELECT reg_domain
      FROM vendor_hosts
      WHERE reg_domain IS NOT NULL AND reg_domain <> ''
      GROUP BY reg_domain
      HAVING count(DISTINCT id) = 2
    ),
    domain_matches AS (
      SELECT ${emitPair(sql`a.id`, sql`b.id`)}
      FROM vendor_hosts a
      JOIN exclusive_domains ed ON ed.reg_domain = a.reg_domain
      JOIN vendor_hosts b
        ON b.reg_domain = a.reg_domain
        AND ${pairOrder(sql`a.id`, sql`b.id`)}
        AND NOT (a."systemKey" IS NOT NULL AND b."systemKey" IS NOT NULL)
      WHERE a.is_anchor
    ),
    anchor_purchases AS MATERIALIZED (
      SELECT
        p.id,
        p."vendorId",
        v."systemKey",
        p.date,
        CASE WHEN p."orderId" IS NOT NULL THEN ${normP} ELSE '' END AS norm_order_id,
        ${effectiveTotalFor("p")} AS eff_total,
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
          bp."statedTotalMinor" = ap.eff_total
          OR (
            (bp."statedTotalMinor" IS NULL OR EXISTS (
              SELECT 1 FROM "FinancialTransactionAllocation" fa
              WHERE fa."purchaseId" = bp.id AND ${notDeleted("fa")}
            ))
            AND ${effectiveTotalFor("bp")} = ap.eff_total
          )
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
      SELECT left_id, right_id FROM name_matches
      UNION
      SELECT left_id, right_id FROM sender_matches
      UNION
      SELECT left_id, right_id FROM domain_matches
      UNION
      SELECT left_id, right_id FROM cross_purchase_exact
      UNION
      SELECT left_id, right_id FROM cross_purchase_mail
    ) pairs
    ORDER BY left_id, right_id
  `;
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
  let anchorIds: VendorId[];
  let nextCursor: { readonly afterId: VendorId } | null = null;
  const enforceOrdered = scope.kind === "sweep";

  if (scope.kind === "sweep") {
    const limit = clampSweepLimit(scope.limit);
    const anchorRows = await q
      .select({ id: vendor.id })
      .from(vendor)
      .where(
        and(
          notDeleted(vendor),
          scope.afterId ? gt(vendor.id, scope.afterId) : undefined,
        ),
      )
      .orderBy(asc(vendor.id))
      .limit(limit + 1);
    const hasMore = anchorRows.length > limit;
    if (hasMore) anchorRows.pop();
    anchorIds = anchorRows.map((row) => row.id);
    if (hasMore && anchorIds.length > 0) {
      nextCursor = { afterId: anchorIds.at(-1)! };
    }
  } else {
    anchorIds = [...new Set(scope.ids)];
  }

  if (anchorIds.length === 0) {
    return { candidates: [], nextCursor };
  }

  const pairRowsRes = await q.execute<VendorPairRow>(
    buildVendorCandidatePairsSql(anchorIds, enforceOrdered),
  );
  if (pairRowsRes.rows.length === 0) {
    return { candidates: [], nextCursor };
  }

  const rawPairs = pairRowsRes.rows.map(
    (row) =>
      [
        parseEntityId("vendor", row.left_id),
        parseEntityId("vendor", row.right_id),
      ] as const,
  );
  const allVendorIds = [
    ...new Set<VendorId>(
      rawPairs.flatMap(([leftId, rightId]) => [leftId, rightId]),
    ),
  ];

  const [vendorRows, distinctPairs, crossPurchaseCounts] = await Promise.all([
    q
      .select({
        id: vendor.id,
        shortcode: vendor.shortcode,
        name: vendor.name,
        aliases: vendor.aliases,
        website: vendor.website,
        browserDomains: vendor.browserDomains,
        orderEmailSenders: vendor.orderEmailSenders,
        systemKey: vendor.systemKey,
      })
      .from(vendor)
      .where(and(inArray(vendor.id, allVendorIds), notDeleted(vendor))),
    readDistinctVendorPairs(db),
    countLikelyCrossStorePurchasePairs(db, rawPairs),
  ]);

  const byId = new Map<VendorId, VendorDuplicateRecord>(
    vendorRows.map((row) => [row.id, row]),
  );

  // Compute exact household-wide store counts for any shared sender or site
  // domain so the policy verifies no third live store uses it.
  const sharedSenders = new Set<string>();
  const sharedDomains = new Set<string>();
  for (const [leftId, rightId] of rawPairs) {
    const left = byId.get(leftId);
    const right = byId.get(rightId);
    if (!left || !right) continue;
    const rightSenders = new Set(vendorExclusiveSenderKeys(right));
    for (const sender of vendorExclusiveSenderKeys(left)) {
      if (rightSenders.has(sender)) sharedSenders.add(sender);
    }
    const rightDomains = new Set(vendorDistinctSiteDomains(right));
    for (const domain of vendorDistinctSiteDomains(left)) {
      if (rightDomains.has(domain)) sharedDomains.add(domain);
    }
  }

  const senderStoreCounts: Record<string, number> = {};
  const domainStoreCounts: Record<string, number> = {};

  const [senderCountsRes, domainVendorRows] = await Promise.all([
    sharedSenders.size > 0
      ? q.execute<{ sender: string; store_count: number }>(sql`
          SELECT lower(btrim(s)) AS sender, count(DISTINCT v.id)::int AS store_count
          FROM "Vendor" v, unnest(v."orderEmailSenders") AS s
          WHERE ${notDeleted("v")}
            AND lower(btrim(s)) = ANY(ARRAY[${sql.join(
              [...sharedSenders].map((s) => sql`${s}`),
              sql`, `,
            )}]::text[])
          GROUP BY lower(btrim(s))
        `)
      : Promise.resolve({ rows: [] }),
    sharedDomains.size > 0
      ? q
          .select({
            id: vendor.id,
            website: vendor.website,
            browserDomains: vendor.browserDomains,
          })
          .from(vendor)
          .where(
            and(
              notDeleted(vendor),
              sql`(${vendor.website} IS NOT NULL OR cardinality(${vendor.browserDomains}) > 0)`,
            ),
          )
      : Promise.resolve([]),
  ]);

  for (const row of senderCountsRes.rows) {
    senderStoreCounts[row.sender] = row.store_count;
  }
  if (sharedDomains.size > 0) {
    const holdersByDomain = new Map<string, Set<string>>();
    for (const row of domainVendorRows) {
      for (const domain of vendorDistinctSiteDomains(row)) {
        if (!sharedDomains.has(domain)) continue;
        let set = holdersByDomain.get(domain);
        if (!set) {
          set = new Set();
          holdersByDomain.set(domain, set);
        }
        set.add(row.id);
      }
    }
    for (const [domain, holders] of holdersByDomain) {
      domainStoreCounts[domain] = holders.size;
    }
  }

  const candidates: VendorDuplicateCandidate[] = [];
  for (const [leftId, rightId] of rawPairs) {
    const left = byId.get(leftId);
    const right = byId.get(rightId);
    if (!left || !right) continue;
    const pairKey = identityPairKey("vendor", leftId, rightId);
    candidates.push({
      kind: "pair",
      leftId,
      rightId,
      left,
      right,
      markedDistinct: distinctPairs.has(pairKey),
      senderStoreCounts,
      domainStoreCounts,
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
