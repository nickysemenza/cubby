import { entitySchema } from "@cubby/schemas/entity-core";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { displayGtin } from "@cubby/schemas/external-id";
/**
 * Product-centric Problems detectors.
 *
 * Duplicate brand-and-model products, orphaned (no-inventory) products, products with no
 * conversion/price coverage, fresh-UPC enrichment candidates, the shared
 * effective-mapping synthesis, plus the coverage data pull, recipe-usage counts,
 * and linked-product-id lookup the service layer composes.
 */
import type {
  IngredientId,
  ProductId,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  ProblemItem,
  problemDetectors,
} from "@cubby/schemas/problems-raw-read";
import type { RawProductCategorySummary } from "@cubby/schemas/product-category-fields";
import { isMiscProduct } from "@cubby/shared";
import { createLogger } from "@cubby/worker-tracing";
import {
  and,
  countDistinct,
  eq,
  gt,
  inArray,
  isNotNull,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { groupBy, uniq } from "es-toolkit";

import { isUnknownBrandName } from "~/lib/brand-name-utils";
import { householdLocalDate } from "~/lib/household-date";
import { toolTimelineConflict, UNKNOWN_OWNERSHIP } from "~/lib/tool-timeline";
import { getAllUnitMappingsFromProduct } from "~/lib/unit-mapping-utils";
import type { Database } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import {
  productBrandNameSql,
  productBrandCodeSql,
} from "~/server/db/computed/product-brand-sql";
import { categorySummarySql } from "~/server/db/computed/product-category-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import {
  entityExternalId,
  entityLink,
  expense,
  ingredient,
  location,
  product,
  productUnitMappings,
  project,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { productHasDisplayableImageSql } from "~/server/domains/image/repo/image-displayability";
import { categoryFeatureSql } from "~/server/domains/product-category/repo/category-feature";
import {
  loadAllGtins,
  loadPrimaryGtins,
  productHasAnyGtin,
} from "~/server/domains/product/repo/gtin";
import {
  loadProductOwnershipTimelines,
  ownershipExitExpensePredicate,
} from "~/server/domains/product/repo/ownership";
import { loadProductPricing } from "~/server/domains/product/repo/pricing";
import { unitMappingSides } from "~/server/domains/product/repo/unit-mappings";
import { loadProjectDateWindows } from "~/server/domains/project/repo/subtree";
import { buildTimelineGates } from "~/server/domains/project/repo/tools";
import { gapCondition } from "~/server/generic/data-quality/repo/sql";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import { sizeUnitAlternation } from "~/server/lib/title-unit-size";

const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);

const log = createLogger("problems");

type ProductWithUpcGapCandidate = {
  id: ProductId;
  shortcode: ProductShortcode;
  name: string;
  brandName: string | null;
  upc: string;
  effectivePrice: number | null;
  hasImage: boolean;
};

/** Orphan candidates have no live evidence; deletion remains a transactional canonical-policy decision. */
export const findOrphanedProducts = async (
  db: Database,
): Promise<ProblemItem<"orphanedProducts">[]> => {
  const dbClient = getDb(db);

  const orphaned = await dbClient
    .select({
      id: product.id,
      name: product.name,
      brandName: productBrandNameSql(product.brandId),
      shortcode: product.shortcode,
      createdAt: product.createdAt,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        gapCondition("product", "product_orphaned", product),
      ),
    );

  return orphaned.map((row) => ({
    ...row,
    id: parseShortcodeFor("product", row.shortcode),
  }));
};

/**
 * Disposal totals for card rows selected by the canonical Product list.
 * This is hydration only: the caller supplies the exact page shortcodes, so
 * no quantity/inventory eligibility predicate is repeated here.
 */
export const loadSoldButStockedPresenterTotals = async (
  db: Database,
  shortcodes: readonly string[],
): Promise<
  Map<
    string,
    {
      soldQuantity: number;
      proceeds: number;
      servingLocations: { id: string; name: string }[];
    }
  >
> => {
  if (shortcodes.length === 0) return new Map();
  const dbClient = getDb(db);
  const [rows, servingRows] = await Promise.all([
    dbClient
      .select({
        shortcode: product.shortcode,
        soldQuantity: sql<number>`sum(coalesce(abs(${expense.productQuantity}), 1))::double precision`,
        proceeds: sql<number>`(sum(${expense.cost}) / 100.0)::double precision`,
      })
      .from(expense)
      .innerJoin(product, eq(product.id, expense.productId))
      .where(
        and(
          notDeleted(expense),
          notDeleted(product),
          inArray(product.shortcode, [...shortcodes]),
          actualExpense(),
          ownershipExitExpensePredicate(),
        ),
      )
      .groupBy(product.shortcode),
    dbClient
      .select({
        productShortcode: product.shortcode,
        id: location.shortcode,
        name: location.name,
      })
      .from(location)
      .innerJoin(product, eq(product.id, location.productId))
      .where(
        and(
          notDeleted(location),
          notDeleted(product),
          inArray(product.shortcode, [...shortcodes]),
        ),
      ),
  ]);
  const servingByProduct = new Map<string, { id: string; name: string }[]>();
  for (const row of servingRows) {
    const locations = servingByProduct.get(row.productShortcode) ?? [];
    locations.push({
      id: parseShortcodeFor("location", row.id),
      name: row.name,
    });
    servingByProduct.set(row.productShortcode, locations);
  }
  return new Map(
    rows.map((row) => [
      row.shortcode,
      {
        soldQuantity: Number(row.soldQuantity),
        proceeds: Number(row.proceeds),
        servingLocations: servingByProduct.get(row.shortcode) ?? [],
      },
    ]),
  );
};

export const findToolsUsedOutsideOwnership = async (
  db: Database,
  options: {
    today?: string;
    projectDateWindows?:
      | Awaited<ReturnType<typeof loadProjectDateWindows>>
      | ReturnType<typeof loadProjectDateWindows>;
  } = {},
): Promise<ProblemItem<"toolsUsedOutsideOwnership">[]> => {
  const dbClient = getDb(db);
  const today = options.today ?? householdLocalDate();

  const edgesPromise = dbClient
    .select({
      projectId: entityLink.fromEntityId,
      projectShortcode: project.shortcode,
      projectName: project.name,
      productId: entityLink.toEntityId,
      productShortcode: product.shortcode,
      productName: product.name,
      brandName: productBrandNameSql(product.brandId),
    })
    .from(entityLink)
    .innerJoin(
      project,
      and(eq(project.id, entityLink.fromEntityId), notDeleted(project)),
    )
    .innerJoin(
      product,
      and(eq(product.id, entityLink.toEntityId), notDeleted(product)),
    )
    .where(liveLinks("projectTool"))
    .then((rows) =>
      rows.map((row) => ({
        ...row,
        projectId: parseEntityId("project", row.projectId),
        productId: parseEntityId("product", row.productId),
      })),
    );
  const [edges, loadedWindows, ownership] = await Promise.all([
    edgesPromise,
    options.projectDateWindows ??
      edgesPromise.then((edges) =>
        edges.length > 0 ? loadProjectDateWindows(db) : null,
      ),
    edgesPromise.then((edges) =>
      loadProductOwnershipTimelines(
        dbClient,
        uniq(edges.map((edge) => edge.productId)),
        { today },
      ),
    ),
  ]);
  if (!loadedWindows) return [];
  const gates = buildTimelineGates(
    loadedWindows,
    uniq(edges.map((edge) => edge.projectId)),
  );

  const rows: ProblemItem<"toolsUsedOutsideOwnership">[] = [];
  for (const edge of edges) {
    const gate = gates.get(edge.projectId);
    if (!gate) continue;
    const conflict = toolTimelineConflict(
      ownership.get(edge.productId) ?? UNKNOWN_OWNERSHIP,
      gate.window,
      { isLive: gate.isLive, today },
    );
    if (!conflict) continue;
    rows.push({
      id: parseShortcodeFor("product", edge.productShortcode),
      name: edge.productName,
      brandName: edge.brandName,
      projectId: parseShortcodeFor("project", edge.projectShortcode),
      projectName: edge.projectName,
      conflict: conflict.kind,
      toolDate: conflict.date,
      projectBoundary: conflict.boundary,
    });
  }
  return rows.sort(
    (a, b) =>
      a.projectName.localeCompare(b.projectName) ||
      a.name.localeCompare(b.name),
  );
};

/**
 * Live Products sharing one brand and exact model. Product merge refuses two
 * distinct recorded models, so every group this returns is mergeable unless
 * retained variant-conflict evidence says otherwise.
 */
export const findDuplicateProductIdentities = async (
  db: Database,
): Promise<ProblemItem<"duplicateProductIdentities">[]> => {
  const client = getDb(db);
  const groups = client
    .select({ brandId: product.brandId, model: product.model })
    .from(product)
    .where(
      and(
        notDeleted(product),
        isNotNull(product.brandId),
        isNotNull(product.model),
        sql`btrim(${product.model}) <> ''`,
      ),
    )
    .groupBy(product.brandId, product.model)
    .having(sql`count(*) > 1`)
    .as("duplicate_product_identity_groups");
  const rows = (
    await client
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        brandId: product.brandId,
        brandName: productBrandNameSql(product.brandId),
        model: product.model,
      })
      .from(product)
      .innerJoin(
        groups,
        and(
          eq(groups.brandId, product.brandId),
          eq(groups.model, product.model),
        ),
      )
      .where(notDeleted(product))
      .orderBy(product.brandId, product.model, product.createdAt, product.id)
  ).filter(
    (row) => !isMiscProduct(row.name) && !isUnknownBrandName(row.brandName),
  );
  const clusters = Object.values(
    groupBy(rows, (row) => JSON.stringify([row.brandId, row.model])),
  ).filter((members) => members.length > 1);
  const ids = clusters.flat().map((row) => row.id);
  const gtins = await loadAllGtins(db, ids);
  const sources = new Map<ProductId, string[]>();
  if (ids.length)
    for (const row of await client
      .selectDistinct({
        productId: entityExternalId.entityId,
        source: entityExternalId.source,
      })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityKind, "product"),
          inArray(entityExternalId.entityId, ids),
          notDeleted(entityExternalId),
        ),
      )
      .orderBy(entityExternalId.source)) {
      const productId = parseEntityId("product", row.productId);
      sources.set(productId, [...(sources.get(productId) ?? []), row.source]);
    }
  return clusters.map((members) => ({
    brandName: members[0]!.brandName,
    model: members[0]!.model ?? "",
    products: members.map((row) => ({
      id: parseShortcodeFor("product", row.shortcode),
      name: row.name,
      gtins: gtins.get(row.id) ?? [],
      sources: sources.get(row.id) ?? [],
    })),
  }));
};

// Synthesize a product's *effective* conversion edges (stored mappings + price
// edge + USDA portion/serving/nutrient edges) — the same set the conversion
// graph and costing engine use. Returns null (after logging) when the WASM
// synthesis throws, so callers can skip the product instead of failing the scan.
export const synthesizeEffectiveMappings = (
  p: { name: string } & Parameters<typeof getAllUnitMappingsFromProduct>[0],
): ReturnType<typeof getAllUnitMappingsFromProduct> | null => {
  try {
    return getAllUnitMappingsFromProduct(p);
  } catch (error) {
    log.error(`Failed to synthesize mappings for product ${p.id} (${p.name})`, {
      error,
    });
    return null;
  }
};

// ProblemItem<"productsWithBetterUpcData"> (productWithBetterUpcDataSchema): a product whose
// stored UPC-sourced fields have a gap (no brandName, price, or image) that
// a *fresh* UPC lookup could fill. A purchase-derived price already closes the
// price gap. `proposed` carries the value the live lookup would write per field
// (null ⇒ no change), so the panel can show the actual before→after, not just
// which fields are missing.

// DB-only prefilter for ProblemItem<"productsWithBetterUpcData">. The service layer owns the UPC
// client call and proposed-value construction; the repo layer only identifies
// products with stored UPC-sourced gaps that are worth looking up.
export const findProductsWithUpcGaps = async (
  db: Database,
): Promise<ProductWithUpcGapCandidate[]> => {
  const dbClient = getDb(db);

  const rows = await dbClient
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brandName: productBrandNameSql(product.brandId),
      price: product.price,
      // The shared displayable-image definition: a PDF-only or label-only
      // product still needs the UPC lookup that would fetch a real photo.
      // Qualified by hand: a single-table select renders its column list
      // unqualified, which the subquery's own `id` would make ambiguous.
      hasImage: productHasDisplayableImageSql(sql.raw('"Product"."id"')),
    })
    .from(product)
    .where(and(notDeleted(product), productHasAnyGtin()));

  const gtins = await loadPrimaryGtins(
    db,
    rows.map((r) => r.id),
  );
  const pricing = await loadProductPricing(db, rows);

  // No-network candidate filter: only gappy, non-misc products need a lookup.
  // `displayGtin`, not the stored GTIN-14: this value is handed to the UPC
  // provider, which indexes the printed encoding.
  const candidates = rows
    .map((r) => {
      const stored = gtins.get(r.id) ?? null;
      return {
        ...r,
        upc: stored === null ? null : displayGtin(stored),
        effectivePrice: pricing.get(r.id)?.effectivePrice ?? null,
      };
    })
    .filter(
      (r): r is typeof r & { upc: string } =>
        r.upc != null &&
        !isMiscProduct(r.name) &&
        (isUnknownBrandName(r.brandName) ||
          r.effectivePrice == null ||
          !r.hasImage),
    );

  return candidates.map((candidate) => ({
    ...candidate,
    shortcode: parseShortcodeFor("product", candidate.shortcode),
    hasImage: Boolean(candidate.hasImage),
  }));
};

// Distinct non-deleted recipes each product feeds into, via its linked
// ingredient (product → ingredient → recipeSectionIngredient → recipe). A
// prioritization signal for the Problems page: a data gap on a product used in
// 12 recipes matters more than one used in none. Only products that HAVE an
// ingredient are returned (with a count that may be 0); non-food products are
// omitted, so the card can tell "0 recipes" apart from "no ingredient link".
export const recipeUsageCountsByProduct = async (
  db: Database,
  productShortcodes: string[],
): Promise<Record<string, number>> => {
  if (productShortcodes.length === 0) return {};

  const rows = await getDb(db)
    .select({
      shortcode: product.shortcode,
      count: countDistinct(recipe.id),
    })
    .from(product)
    .leftJoin(
      recipeSectionIngredient,
      and(
        eq(recipeSectionIngredient.ingredientId, product.ingredientId),
        notDeleted(recipeSectionIngredient),
      ),
    )
    .leftJoin(
      recipeSection,
      and(
        eq(recipeSection.id, recipeSectionIngredient.recipeSectionId),
        notDeleted(recipeSection),
      ),
    )
    .leftJoin(
      recipe,
      and(eq(recipe.id, recipeSection.recipeId), notDeleted(recipe)),
    )
    .where(
      and(
        notDeleted(product),
        isNotNull(product.ingredientId),
        inArray(product.shortcode, productShortcodes),
      ),
    )
    .groupBy(product.shortcode);

  return Object.fromEntries(rows.map((r) => [r.shortcode, Number(r.count)]));
};

// DB pull shared by BOTH coverage detectors (partial-coverage + islanding):
// every non-deleted product with its stored mappings, the fields needed to
// synthesize derived edges (USDA link + price), and the linked ingredient's
// naKinds. A superset of both detectors' needs, so the service can run one scan,
// one USDA enrichment, and one effective-mapping synthesis per product instead
// of doing all of it twice (the perf win behind the always-on navbar badge).
// The coverage grading (USDA enrichment, synthesis, conversionCoverage,
// islanding) all lives in the service.
// Carries `shortcode` (product) and `ingredient.shortcode` — needed by the
// service layer to populate `ProblemItem<"ingredientsWithPartialCoverage">.shortcode`/
// `ingredientShortcode` and `ProblemItem<"productsWithIslandedMappings">.shortcode` (see
// problems.service.ts's `findProductCoverageProblems`, which owns assembling
// those rows and currently omits both fields from its push()es).
export const loadProductsForCoverage = async (
  db: Database,
  productIds?: readonly ProductId[],
) => {
  const rows = await getDb(db).query.product.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          productIds == null
            ? notDeleted(product)
            : and(notDeleted(product), inArray(product.id, [...productIds])),
        ),
    },
    columns: {
      id: true,
      name: true,

      shortcode: true,
      fdc_id: true,
      labelNutrition: true,
      price: true,
      usdaUnavailable: true,
      ingredientId: true,
      categoryId: true,
    },
    extras: {
      brandName: (table: PgTable) =>
        relationalSql(
          table,
          productBrandNameSql(product.brandId).as("brandName"),
        ),
      brandCode: (table: PgTable) =>
        relationalSql(
          table,
          productBrandCodeSql(product.brandId).as("brandCode"),
        ),
      category: (table: PgTable) =>
        relationalSql(
          table,
          categorySummarySql(sql`${product.categoryId}`).as("category"),
        ),
    },
    with: {
      unitMappings: {
        columns: {
          aValue: true,
          aUnit: true,
          bValue: true,
          bUnit: true,
          source: true,
        },
      },
      // The linked ingredient's N/A opt-outs, so partial coverage grades only the
      // kinds that apply (a count-only item isn't flagged for a volume it never uses).
      ingredient: { columns: { naKinds: true, shortcode: true } },
    },
  });
  const pricing = await loadProductPricing(db, rows, {
    wholeCatalog: productIds == null,
  });
  const gtins = await loadPrimaryGtins(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    ...row,
    unitMappings: row.unitMappings.map((mapping) => ({
      ...unitMappingSides(mapping),
      source: mapping.source,
    })),
    price: pricing.get(row.id)?.effectivePrice ?? null,
    primaryGtin: gtins.get(row.id) ?? null,
  }));
};

/** Title-size proposals use the shared grammar only to narrow candidates; canonical costing remains authoritative. */
export const findProductsWithoutUnitMappings = async (
  db: Database,
): Promise<
  {
    shortcode: ProductShortcode;
    name: string;
    brandName: string | null;
    category: RawProductCategorySummary | null;
  }[]
> => {
  const dbClient = getDb(db);
  const rows = await dbClient
    .select({
      shortcode: product.shortcode,
      name: product.name,
      brandName: productBrandNameSql(product.brandId),
      category: categorySummarySql(sql`${product.categoryId}`),
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        or(
          categoryFeatureSql(sql`${product.categoryId}`, "food"),
          isNotNull(product.ingredientId),
          gt(product.fdc_id, 0),
        ),
        // Derive unit spellings from the WASM grammar; hand-maintained SQL aliases drifted from parser semantics.
        sql.raw(
          `"Product"."name" ~* '[0-9][[:space:]]*(${sizeUnitAlternation()})\\M'`,
        ),
        notExists(
          dbClient
            .select({ id: sql`1` })
            .from(productUnitMappings)
            .where(
              and(
                eq(productUnitMappings.productId, product.id),
                notDeleted(productUnitMappings),
              ),
            ),
        ),
      ),
    );

  return rows
    .filter((row) => !isMiscProduct(row.name))
    .map((row) => ({
      ...row,
      shortcode: parseShortcodeFor("product", row.shortcode),
    }));
};

// Ids of an ingredient's non-deleted, linked products. Used by the
// deleteUnusedIngredients orchestrator to delete those products first so the
// ingredient delete's linked-product guard passes.
export const findLinkedProductIds = async (
  db: Database,
  ingredientId: IngredientId,
): Promise<ProductId[]> => {
  const linked = await getDb(db).query.product.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(eq(product.ingredientId, ingredientId), notDeleted(product)),
        ),
    },
    columns: { id: true },
  });
  return linked.map((p) => p.id);
};

/**
 * Products priced by weight whose expense lines claim a fixed quantity, so the
 * derived per-each price averages items that each weighed something different.
 * See `weightSoldProductSchema` for why this is invisible to the neighbouring
 * detectors and what the fix is.
 *
 * Pure SQL over indexed FK joins, so it belongs in the `fast` cost group.
 *
 * Thresholds are deliberately conservative — this is a worklist, and a false
 * positive costs a human read of a product page:
 *   - `>= 3` priced lines, so a one-off sale can't establish a spread
 *   - `>= 2x` between the cheapest and dearest unit cost
 *   - `>= 0.75` distinct-price fraction, which is what separates weight-sold
 *     goods from packaged ones whose price drifted (see the schema doc)
 * Products that already carry a unit mapping are excluded: the mapping IS the
 * fix, so keeping them would make the section permanently red.
 */
export const findWeightSoldProducts = async (
  db: Database,
): Promise<ProblemItem<"weightSoldProducts">[]> => {
  const res = await getDb(db).execute<{
    id: string;
    name: string;
    brandName: string | null;
    lineCount: number;
    distinctPriceFraction: number;
    lowUnitCost: number;
    highUnitCost: number;
    ingredientId: string | null;
  }>(sql`
    WITH priced_lines AS (
      SELECT
        e."productId" AS product_id,
        -- A null quantity is the weight-sold tell itself (the importer could not
        -- read a count off the line), so it folds to 1 rather than dropping the
        -- row. Sign is carried by cost, so quantity is taken absolute.
        round(
          (e."costMinor" / 100.0 / NULLIF(ABS(COALESCE(e."productQuantity", 1)), 0))::numeric,
          2
        ) AS unit_cost
      FROM ${expense} e
      WHERE ${notDeleted("e")}
        AND e."productId" IS NOT NULL
        AND e."lineKind" = ${principalLine}
        AND e."costMinor" > 0
    ),
    spread AS (
      SELECT
        product_id,
        count(*)::int AS line_count,
        count(DISTINCT unit_cost)::int AS distinct_count,
        min(unit_cost) AS low_unit_cost,
        max(unit_cost) AS high_unit_cost
      FROM priced_lines
      WHERE unit_cost IS NOT NULL
      GROUP BY product_id
    )
    SELECT
      p."shortcode" AS id,
      p."name" AS name,
      ${productBrandNameSql(sql`p."brandId"`)} AS "brandName",
      s.line_count AS "lineCount",
      round(s.distinct_count::numeric / s.line_count, 2)::float8 AS "distinctPriceFraction",
      s.low_unit_cost::float8 AS "lowUnitCost",
      s.high_unit_cost::float8 AS "highUnitCost",
      i."shortcode" AS "ingredientId"
    FROM spread s
    INNER JOIN ${product} p ON p.id = s.product_id AND ${notDeleted("p")}
    LEFT JOIN ${ingredient} i
      ON i.id = p."ingredientId" AND ${notDeleted("i")}
    WHERE s.line_count >= 3
      AND s.low_unit_cost > 0
      AND s.high_unit_cost / s.low_unit_cost >= 2
      AND s.distinct_count::numeric / s.line_count >= 0.75
      AND NOT EXISTS (
        SELECT 1 FROM ${productUnitMappings} m
        WHERE m."productId" = p.id AND ${notDeleted("m")}
      )
    ORDER BY s.line_count DESC, p."name" ASC
  `);

  return res.rows.map((row) => ({
    id: parseShortcodeFor("product", row.id),
    name: row.name,
    brandName: row.brandName,
    lineCount: row.lineCount,
    distinctPriceFraction: row.distinctPriceFraction,
    lowUnitCost: row.lowUnitCost,
    highUnitCost: row.highUnitCost,
    ingredientId:
      row.ingredientId === null
        ? null
        : parseShortcodeFor("ingredient", row.ingredientId),
  }));
};

/** Ownership comes only from `ExternalSource.vendorId`; unowned legacy slugs
 * are never attributed to a Vendor by spelling. */
export const findProductIdentifiersOutsideIssuer = async (
  db: Database,
): Promise<ProblemItem<"productIdentifiersOutsideIssuer">[]> => {
  const rows = await getDb(db).execute<{
    vendorId: string;
    vendorName: string;
    source: string;
    issuer: string | null;
    identifierCount: number;
    kinds: string[];
  }>(sql`
    SELECT v.shortcode AS "vendorId", v.name AS "vendorName", s.slug AS source,
      (SELECT i.slug FROM "ExternalSource" i
        WHERE i."vendorId" = v.id AND i.issuer) AS issuer,
      count(*)::int AS "identifierCount",
      array_agg(DISTINCT e.kind ORDER BY e.kind) AS kinds
    FROM "EntityExternalId" e
    JOIN "ExternalSource" s ON s.slug = e.source
    JOIN "Vendor" v ON v.id = s."vendorId" AND ${notDeleted("v")}
    WHERE e."entityKind" = ${entitySchema.enum.product} AND ${notDeleted("e")} AND NOT s.issuer
    GROUP BY v.id, v.shortcode, v.name, s.slug
    ORDER BY v.name, s.slug
  `);
  return rows.rows.map((row) =>
    problemDetectors.productIdentifiersOutsideIssuer.item.parse(row),
  );
};
