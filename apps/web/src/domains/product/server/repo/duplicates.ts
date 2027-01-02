import { entitySchema } from "@cubby/schemas/entity-core";
import {
  displayGtin,
  externalIdKind,
  GTIN_KIND,
  type ExternalIdKind,
} from "@cubby/schemas/external-id";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
} from "@cubby/schemas/identifiers";
import type { ProductRatingProfileKey } from "@cubby/schemas/product-rating-profiles";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql, type SQL } from "drizzle-orm";

import {
  evaluateProductDuplicateEvidence,
  type ProductDuplicateCandidate,
  type ProductDuplicateEvidence,
  type ProductDuplicateExternalId,
  type ProductDuplicateRecord,
} from "~/domains/product/server/repo/duplicate-evidence";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import type { Database } from "~/server/db/database";
import { namesMakerSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  canonicalPairKey,
  clampSweepLimit,
  defineDuplicateDetector,
  type DuplicateCandidateBatch,
  type DuplicateScope,
} from "~/server/generic/duplicates/core";
import {
  defineDuplicateType,
  type DuplicateMemberDisplay,
} from "~/server/generic/duplicates/registry";

const makerVendorJoinSql = () =>
  sql`LEFT JOIN "Vendor" b ON b.id = p."brandId" AND ${notDeleted("b")} AND ${namesMakerSql("b")} AND lower(btrim(b.name)) <> '(unspecified)'`;

type PairRow = { left_id: string; right_id: string };
type ExtRow = {
  entity_id: string;
  source: string;
  kind: ExternalIdKind;
  external_id: string;
};

async function loadProductExternalIdsMap(
  db: Database,
  ids: readonly ProductId[],
): Promise<Map<ProductId, ProductDuplicateExternalId[]>> {
  const { rows } = await repositoryQueries(db).execute<ExtRow>(sql`
    SELECT e."entityId"::text AS entity_id, e.source, e.kind, e."externalId" AS external_id
    FROM "EntityExternalId" e
    WHERE e."entityKind" = ${entitySchema.enum.product}
      AND e."entityId" = ANY(${uuidArrayParam(ids)})
      AND ${notDeleted("e")}
    ORDER BY e."isPrimary" DESC NULLS LAST, e.kind, e.source, e."externalId"
  `);
  const map = new Map<ProductId, ProductDuplicateExternalId[]>();
  for (const row of rows) {
    const id = parseEntityId("product", row.entity_id);
    const entry = {
      source: row.source,
      kind: row.kind,
      externalId: row.external_id,
    };
    const list = map.get(id);
    if (list) list.push(entry);
    else map.set(id, [entry]);
  }
  return map;
}

/**
 * Bounded, set-based SQL query finding candidate duplicate Product pairs
 * anchored on `anchorIds`. Covers shared external identifiers, same maker
 * Brand + normalized model, and exact normalized name/alias (including brand
 * prefix). Similar names are left out: they are mostly sizes and flavors.
 */
export function buildProductCandidatePairsSql(
  anchorIds: readonly ProductId[],
  enforceOrdered: boolean,
): SQL {
  const pairOrder = (left: SQL, right: SQL) =>
    enforceOrdered ? sql`${left} < ${right}` : sql`${left} <> ${right}`;
  const emitPair = (left: SQL, right: SQL) =>
    enforceOrdered
      ? sql`${left} AS left_id, ${right} AS right_id`
      : sql`LEAST(${left}, ${right}) AS left_id, GREATEST(${left}, ${right}) AS right_id`;
  const pairGuard = (a: string, b: string) => {
    const la = sql.identifier(a);
    const lb = sql.identifier(b);
    return sql`NOT (${la}.maker_brand_id IS NOT NULL AND ${lb}.maker_brand_id IS NOT NULL AND ${la}.maker_brand_id <> ${lb}.maker_brand_id)
      AND NOT (${la}.maker_brand_id IS NOT NULL AND ${lb}.maker_brand_id IS NOT NULL AND ${la}.maker_brand_id = ${lb}.maker_brand_id AND ${la}.group_key IS NOT NULL AND ${lb}.group_key IS NOT NULL AND ${la}.group_key = ${lb}.group_key)`;
  };
  const foldAlnumSql = (expr: SQL) =>
    sql`btrim(regexp_replace(lower(${expr}), '[^a-z0-9]+', ' ', 'g'))`;

  return sql`
    WITH live_products AS MATERIALIZED (
      SELECT
        p.id, p.name, p.aliases, b.id AS maker_brand_id,
        CASE WHEN p.model IS NOT NULL THEN regexp_replace(lower(btrim(p.model)), '[^[:alnum:]]+', '', 'g') ELSE '' END AS norm_model,
        ${foldAlnumSql(sql`p.name`)} AS norm_name,
        CASE WHEN b.id IS NOT NULL THEN ${foldAlnumSql(sql`b.name`)} ELSE '' END AS norm_brand,
        pce."groupKey" AS group_key,
        (p.id = ANY(${uuidArrayParam(anchorIds)})) AS is_anchor
      FROM "Product" p
      ${makerVendorJoinSql()}
      LEFT JOIN "ProductCatalogEntry" pce ON pce."productId" = p.id
      WHERE ${notDeleted("p")} AND lower(p.name) NOT LIKE 'misc:%'
    ),
    anchor_products AS MATERIALIZED (SELECT * FROM live_products WHERE is_anchor),
    shared_external_id AS (
      SELECT ${emitPair(sql`ap.id`, sql`bp.id`)}
      FROM anchor_products ap
      JOIN "EntityExternalId" ae ON ae."entityKind" = ${entitySchema.enum.product} AND ae."entityId" = ap.id AND ${notDeleted("ae")}
      JOIN "EntityExternalId" be ON be."entityKind" = ${entitySchema.enum.product} AND be."entityId" <> ae."entityId"
        AND be.kind = ae.kind AND upper(btrim(be."externalId")) = upper(btrim(ae."externalId")) AND ${notDeleted("be")}
        AND (ae.kind IN (${externalIdKind.enum.gtin_14}, ${externalIdKind.enum.asin}, ${externalIdKind.enum.manufacturer_part}) OR be.source = ae.source)
      JOIN live_products bp ON bp.id = be."entityId" AND ${pairOrder(sql`ap.id`, sql`bp.id`)} AND ${pairGuard("ap", "bp")}
    ),
    same_brand_model AS (
      SELECT ${emitPair(sql`ap.id`, sql`bp.id`)}
      FROM anchor_products ap
      JOIN live_products bp ON bp.maker_brand_id = ap.maker_brand_id AND bp.norm_model = ap.norm_model
        AND ${pairOrder(sql`ap.id`, sql`bp.id`)} AND ${pairGuard("ap", "bp")}
      WHERE ap.maker_brand_id IS NOT NULL AND length(ap.norm_model) >= 2
    ),
    live_name_keys AS MATERIALIZED (
      SELECT lp.id, lp.is_anchor, k.name_key
      FROM live_products lp
      CROSS JOIN LATERAL (
        SELECT lp.norm_name AS name_key
        UNION SELECT ${foldAlnumSql(sql`alias_val`)} FROM unnest(coalesce(lp.aliases, ARRAY[]::text[])) AS alias_val
        UNION SELECT lp.norm_brand || ' ' || lp.norm_name WHERE lp.norm_brand <> '' AND lp.norm_name <> ''
      ) k WHERE k.name_key <> ''
    ),
    matching_name_keys AS MATERIALIZED (
      SELECT name_key FROM live_name_keys GROUP BY name_key HAVING count(DISTINCT id) >= 2 AND bool_or(is_anchor)
    ),
    name_key_members AS MATERIALIZED (
      SELECT nk.id, nk.is_anchor, nk.name_key FROM matching_name_keys mk JOIN live_name_keys nk ON nk.name_key = mk.name_key
    ),
    same_exact_name AS (
      SELECT ${emitPair(sql`ap.id`, sql`bp.id`)}
      FROM name_key_members ank
      JOIN name_key_members bnk ON bnk.name_key = ank.name_key AND bnk.id <> ank.id
      JOIN anchor_products ap ON ap.id = ank.id
      JOIN live_products bp ON bp.id = bnk.id AND ${pairOrder(sql`ap.id`, sql`bp.id`)} AND ${pairGuard("ap", "bp")}
      WHERE ank.is_anchor
    )
    SELECT left_id::text AS left_id, right_id::text AS right_id
    FROM (
      SELECT left_id, right_id FROM shared_external_id
      UNION SELECT left_id, right_id FROM same_brand_model
      UNION SELECT left_id, right_id FROM same_exact_name
    ) pairs
    ORDER BY left_id, right_id
  `;
}

async function readDistinctProductPairsForIds(
  db: Database,
  memberIds: readonly ProductId[],
): Promise<Set<string>> {
  if (memberIds.length === 0) return new Set();
  const { rows } = await repositoryQueries(db).execute<PairRow>(sql`
    WITH RECURSIVE aliases(root, id) AS (
      SELECT id, id FROM unnest(${uuidArrayParam(memberIds)}) AS t(id)
      UNION
      SELECT aliases.root, e.id FROM aliases JOIN "Entity" e ON e."mergedIntoId" = aliases.id AND e.kind = ${entitySchema.enum.product}
    ),
    latest AS (
      SELECT DISTINCT ON (LEAST(a.root, b.root), GREATEST(a.root, b.root))
        LEAST(a.root, b.root)::text AS left_id, GREATEST(a.root, b.root)::text AS right_id, d.kind
      FROM "Decision" d
      JOIN aliases a ON d.subject = ${entitySchema.enum.product} || ':' || a.id::text
      JOIN aliases b ON d.slot = ${entitySchema.enum.product} || ':' || b.id::text AND a.root <> b.root
      WHERE d.channel = ${decisionChannel.enum.identity}
      ORDER BY LEAST(a.root, b.root), GREATEST(a.root, b.root), d.at DESC, d.id DESC
    )
    SELECT left_id, right_id FROM latest WHERE kind = ${decisionKind.enum.distinct}
  `);
  return new Set(
    rows.map((r) =>
      canonicalPairKey(
        "product",
        parseEntityId("product", r.left_id),
        parseEntityId("product", r.right_id),
      ),
    ),
  );
}

type CandidateRow = {
  id: string;
  shortcode: string;
  name: string;
  aliases: string[] | null;
  brand_id: string | null;
  brand_name: string | null;
  category_id: string | null;
  model: string | null;
  size: string | null;
  color: string | null;
  fit: string | null;
  attributes: Record<string, string> | null;
  rating_profile: ProductRatingProfileKey | null;
  group_key: string | null;
};

/** Load bounded Product duplicate candidates in fixed set-based queries. */
export async function loadProductDuplicateCandidates(
  db: Database,
  scope: DuplicateScope<ProductId>,
): Promise<DuplicateCandidateBatch<ProductDuplicateCandidate, ProductId>> {
  const q = repositoryQueries(db);
  let anchorIds: ProductId[];
  let nextCursor: { readonly afterId: ProductId } | null = null;

  if (scope.kind === "sweep") {
    const limit = clampSweepLimit(scope.limit);
    const { rows } = await q.execute<{ id: string }>(sql`
      SELECT p.id::text AS id FROM "Product" p
      WHERE ${notDeleted("p")} AND lower(p.name) NOT LIKE 'misc:%'
        ${scope.afterId ? sql`AND p.id > ${scope.afterId}::uuid` : sql``}
      ORDER BY p.id LIMIT ${limit + 1}
    `);
    anchorIds = rows.slice(0, limit).map((r) => parseEntityId("product", r.id));
    if (rows.length > limit && anchorIds.length > 0) {
      nextCursor = { afterId: anchorIds.at(-1)! };
    }
  } else {
    anchorIds = [...new Set(scope.ids)];
  }
  if (anchorIds.length === 0) return { candidates: [], nextCursor };

  const { rows: pairRows } = await q.execute<PairRow>(
    buildProductCandidatePairsSql(anchorIds, scope.kind === "sweep"),
  );
  if (pairRows.length === 0) return { candidates: [], nextCursor };

  const memberIds = [
    ...new Set(
      pairRows.flatMap((r) => [
        parseEntityId("product", r.left_id),
        parseEntityId("product", r.right_id),
      ]),
    ),
  ];
  const { rows: productRows } = await q.execute<CandidateRow>(sql`
    SELECT
      p.id::text AS id, p.shortcode, p.name, p.aliases,
      b.id::text AS brand_id, b.name AS brand_name, p."categoryId"::text AS category_id,
      p.model, p.size, p.color, p.fit, p.attributes,
      ${effectiveFieldSql<ProductRatingProfileKey | null>("productCategory", "ratingProfile", { id: sql`p."categoryId"` })} AS rating_profile,
      pce."groupKey"::text AS group_key
    FROM "Product" p
    ${makerVendorJoinSql()}
    LEFT JOIN "ProductCatalogEntry" pce ON pce."productId" = p.id
    WHERE p.id = ANY(${uuidArrayParam(memberIds)}) AND ${notDeleted("p")}
  `);
  const extByProduct = await loadProductExternalIdsMap(db, memberIds);
  const distinctPairs = await readDistinctProductPairsForIds(db, memberIds);

  const byId = new Map<ProductId, ProductDuplicateRecord>(
    productRows.map((r) => {
      const id = parseEntityId("product", r.id);
      return [
        id,
        {
          id,
          shortcode: r.shortcode,
          name: r.name,
          aliases: r.aliases ?? [],
          brandId: r.brand_id ? parseEntityId("vendor", r.brand_id) : null,
          brandName: r.brand_name,
          categoryId: r.category_id,
          model: r.model,
          size: r.size,
          color: r.color,
          fit: r.fit,
          attributes: r.attributes ?? {},
          ratingProfile: r.rating_profile,
          groupKey: r.group_key,
          externalIds: extByProduct.get(id) ?? [],
        },
      ];
    }),
  );

  const candidates: ProductDuplicateCandidate[] = [];
  for (const r of pairRows) {
    const leftId = parseEntityId("product", r.left_id);
    const rightId = parseEntityId("product", r.right_id);
    const left = byId.get(leftId);
    const right = byId.get(rightId);
    if (!left || !right) continue;
    candidates.push({
      kind: "pair",
      leftId,
      rightId,
      left,
      right,
      markedDistinct: distinctPairs.has(
        canonicalPairKey("product", leftId, rightId),
      ),
    });
  }
  return { candidates, nextCursor };
}

export const productDuplicateDetector = defineDuplicateDetector<
  "product",
  ProductDuplicateCandidate,
  ProductDuplicateEvidence,
  ProductId
>({
  entity: "product",
  candidates: loadProductDuplicateCandidates,
  evidence: evaluateProductDuplicateEvidence,
});

type DisplayRow = {
  id: string;
  shortcode: string;
  name: string;
  created_at: Date | string;
  brand_name: string | null;
  model: string | null;
  size: string | null;
  color: string | null;
  fit: string | null;
  attributes: Record<string, string> | null;
  purchase_count: number;
  inventory_count: number;
};

const formatVariantFact = (r: DisplayRow) => {
  const parts = [
    r.size,
    r.color,
    r.model,
    r.fit,
    ...Object.entries(r.attributes ?? {}).map(([k, v]) =>
      v?.trim() ? `${k}: ${v.trim()}` : "",
    ),
  ]
    .map((v) => v?.trim() ?? "")
    .filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "—";
};

const formatIdentifiersFact = (rows: readonly ProductDuplicateExternalId[]) => {
  if (rows.length === 0) return "—";
  const shown = rows
    .slice(0, 3)
    .map((r) =>
      r.kind === GTIN_KIND
        ? `GTIN ${displayGtin(r.externalId)}`
        : r.kind === "asin"
          ? `ASIN ${r.externalId}`
          : r.kind === "manufacturer_part"
            ? `MPN ${r.externalId}`
            : r.kind === "retailer_sku"
              ? `SKU ${r.externalId}`
              : `${r.source}: ${r.externalId}`,
    );
  return rows.length > 3
    ? `${shown.join(", ")} +${rows.length - 3} more`
    : shown.join(", ");
};

/** Set-based display facts for Products: brand, size/variant, identifiers, purchase count. */
export async function loadProductDuplicateDisplay(
  db: Database,
  ids: readonly ProductId[],
): Promise<ReadonlyMap<ProductId, DuplicateMemberDisplay>> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Map();

  const { rows } = await repositoryQueries(db).execute<DisplayRow>(sql`
    SELECT
      p.id::text AS id, p.shortcode, p.name, p."createdAt" AS created_at,
      b.name AS brand_name, p.model, p.size, p.color, p.fit, p.attributes,
      (
        SELECT count(DISTINCT pid)::int FROM (
          SELECT e."purchaseId" AS pid FROM "Expense" e
          JOIN "Purchase" pur ON pur.id = e."purchaseId" AND ${notDeleted("pur")}
          WHERE e."productId" = p.id AND ${notDeleted("e")} AND e."purchaseId" IS NOT NULL
          UNION
          SELECT el."fromEntityId" AS pid FROM "EntityLink" el
          JOIN "Purchase" pur ON pur.id = el."fromEntityId" AND ${notDeleted("pur")}
          WHERE el."toEntityId" = p.id AND el.kind = 'purchaseProduct' AND ${notDeleted("el")}
        ) lp
      ) AS purchase_count,
      (SELECT count(*)::int FROM "InventoryEntry" ie WHERE ie."productId" = p.id AND ${notDeleted("ie")}) AS inventory_count
    FROM "Product" p
    ${makerVendorJoinSql()}
    WHERE p.id = ANY(${uuidArrayParam(uniqueIds)}) AND ${notDeleted("p")}
  `);
  const extByProduct = await loadProductExternalIdsMap(db, uniqueIds);

  return new Map(
    rows.map((r) => {
      const id = parseEntityId("product", r.id);
      const createdAt = (
        r.created_at instanceof Date ? r.created_at : new Date(r.created_at)
      ).toISOString();
      return [
        id,
        {
          id,
          shortcode: r.shortcode,
          label: r.name,
          connectionCount: r.purchase_count + r.inventory_count,
          createdAt,
          facts: [
            { key: "brand", label: "Brand", value: r.brand_name ?? "—" },
            {
              key: "variant",
              label: "Size / variant",
              value: formatVariantFact(r),
            },
            {
              key: "identifiers",
              label: "Identifiers",
              value: formatIdentifiersFact(extByProduct.get(id) ?? []),
            },
            {
              key: "purchaseCount",
              label: "Purchases",
              value: countLabel(r.purchase_count, "purchase", {
                formatted: true,
              }),
            },
          ],
        },
      ];
    }),
  );
}

export const PRODUCT_DUPLICATE_OPEN_CAP = 200;

export const productDuplicateType = defineDuplicateType({
  entity: "product",
  label: "Products",
  singularLabel: "Product",
  active: true,
  volumeBudget: PRODUCT_DUPLICATE_OPEN_CAP,
  detector: productDuplicateDetector,
  loadDisplay: loadProductDuplicateDisplay,
  merge: async (db, { targetShortcode, donorShortcodes, actor }) => {
    const merged = await mergeProducts(
      db,
      {
        keepId: parseShortcodeFor("product", targetShortcode),
        mergeIds: donorShortcodes.map((code) =>
          parseShortcodeFor("product", code),
        ),
      },
      actor,
    );
    return {
      receiptId: merged.receiptId,
      survivor: { shortcode: merged.keepId, label: merged.keepName },
    };
  },
});
