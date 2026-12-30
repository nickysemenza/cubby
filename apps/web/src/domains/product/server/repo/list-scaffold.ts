import { entityRefKey } from "@cubby/schemas/entity";
import { GTIN_SOURCE } from "@cubby/schemas/external-id";
import type { LocationId, ProductId } from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import { isServiceProductCategory } from "@cubby/schemas/product-category-fields";
import type { RawProductCategorySummary } from "@cubby/schemas/product-category-fields";
import {
  productExpectedQuantitySign,
  productQuantityVarianceState,
} from "@cubby/schemas/product-fields";
import {
  type ProductRatingProfileKey,
  ratingProfileFor,
} from "@cubby/schemas/product-rating-profiles";
import {
  rawProductDetail,
  rawProductList,
} from "@cubby/schemas/product-raw-read";
import { productReadFacts } from "@cubby/schemas/product-read-fields";
import { foodSummary } from "@cubby/schemas/usda-food";
import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { uniq } from "es-toolkit";
import { z } from "zod";

import { emailProductLinesRows } from "~/domains/email/server/repo/email-purchase-lines";
import { loadImageAnalysisSummaries } from "~/domains/image/server/repo/image-analysis-summary";
import { productHasDisplayableImageSql } from "~/domains/image/server/repo/image-displayability";
import { loadIngredientRecipeUsages } from "~/domains/ingredient/server/repo/recipe-usages";
import { productOwnerFilterSql } from "~/domains/inventory/server/repo/ownership";
import { loadStoredInventoryValuations } from "~/domains/inventory/server/repo/valuation";
import { parseLocationType } from "~/domains/location/server/repo/parse-type";
import {
  loadLocationAncestorsWithIds,
  locationBreadcrumb,
} from "~/domains/location/server/repo/tree";
import { currentProductConversionCoverageCondition } from "~/domains/product/server/repo/conversion-coverage";
import { productHasAnyGtin } from "~/domains/product/server/repo/gtin";
import { projectProductUnitPriceBatch } from "~/domains/product/server/repo/list-enrichment";
import { productListFactsOrLiveSql } from "~/domains/product/server/repo/list-facts";
import { buildNutritionDisplay } from "~/domains/product/server/repo/nutrition-display";
import { productSellerMembershipsSql } from "~/domains/product/server/repo/product-counterparties";
import { productSpendingEvidenceSql } from "~/domains/product/server/repo/product-spending";
import { productSearch as productSearchRead } from "~/domains/product/server/repo/search-read-product";
import { serviceCategorySql } from "~/domains/product/server/repo/service-category";
import { productRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.product.gen";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import {
  productAcquisitionDateFilterSql,
  productExpenseCountFilterSql,
  productExpenseTotalFilterSql,
} from "~/server/db/computed/expense-aggregate-sql";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import {
  type CategoryDecision,
  categorySummarySql,
  categoryDecisionSql,
} from "~/server/db/computed/product-category-sql";
import { productClassificationEvidenceSql } from "~/server/db/computed/product-classification-evidence";
import {
  databaseForTransaction,
  isTransaction,
  unwrapDb,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { rankOf } from "~/server/db/helpers/related";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import {
  artist,
  cookbook,
  entityAttachment,
  entityExternalId,
  entityLink,
  expense,
  ingredient,
  inventoryEntry,
  location,
  product,
  productCategory,
  productConversionCoverage,
  productUnitMappings,
} from "~/server/db/schema";
import {
  attributesLabel,
  externalIdsLabel,
} from "~/server/entity-kernel/repo/detail-display-labels";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import {
  loadProductComponentEvidence,
  loadProductExpenseEvidence,
} from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  expectedQuantityLabel,
  quantityVarianceLabel,
  unitPriceLabel,
} from "~/server/generic/list/repo/list-display-labels";
import { liveAliasSqlText } from "~/server/lib/live-row";

import {
  splitProductImages,
  mapProductExternalIds,
  mapProductUnitMappings,
  mapProductListInventoryEntries,
  primaryGtinOf,
  mapDbProductIngredient,
  productFieldResolutions,
  productImageShortcodesOf,
} from "./mappers";
import {
  productReadPriceSql,
  productReadCostSql,
  resolveProductPricing,
} from "./pricing";
import { storedEffectivePrice } from "./pricing";
import { productGroupFoldConfig } from "./product-group-fold";
import {
  expectedQuantitySql,
  fullyExitedQuantitySql,
  productsWithKnownExits,
  quantityVarianceSql,
} from "./quantity-ledger";
import { loadProductStockFacts } from "./stock-facts";
import { productWorkFactsSql } from "./work-facts-sql";

const qb = new QueryBuilder();

// Cross-entity filters stay uncorrelated id-set subqueries.
const productIdsWithLiveInventory = qb
  .select({ productId: inventoryEntry.productId })
  .from(inventoryEntry)
  .innerJoin(
    location,
    and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
  )
  .where(notDeleted(inventoryEntry));

// Products a Location IS an instance of. `onHandUnitsSql` counts them, so the
// variance gate unions them with live inventory.
const productIdsServingAsLocations = qb
  .select({ productId: location.productId })
  .from(location)
  .where(and(notDeleted(location), isNotNull(location.productId)));

const productHasPlacement = sql`(
  ${product.id} IN (${productIdsWithLiveInventory})
  OR ${product.id} IN (${productIdsServingAsLocations})
)`;

const productIdsWithExpenses = qb
  .select({ productId: expense.productId })
  .from(expense)
  .where(and(notDeleted(expense), isNotNull(expense.productId)));

const productIdsWithConversionCoverage = (condition: SQL) =>
  inArray(
    product.id,
    qb
      .select({ id: productConversionCoverage.productId })
      .from(productConversionCoverage)
      .where(and(currentProductConversionCoverageCondition(), condition)),
  );

// Mirrors `foodLookupParamFromProduct` returning a key (an explicit fdc_id or
// a barcode to auto-match), or a label nutrition override, which supersedes
// the USDA lookup outright. SQL cannot know whether the USDA worker resolves a
// food for that key, which is why the filter is labelled "USDA key".
const productHasUsdaKey = sql`(${product.fdc_id} IS NOT NULL OR ${product.labelNutrition} IS NOT NULL OR ${productHasAnyGtin()})`;

/** The declared read's row: stored columns plus the helper columns bindings read. */
type ProductReadRow = typeof product.$inferSelect & {
  readonly categorySummary: RawProductCategorySummary | null;
  readonly categoryStockTrackingValue: CategoryDecision | null;
  readonly [key: string]: unknown;
};

export const readerDatabase = (db: Database | DrizzleTransaction): Database =>
  isTransaction(db) ? databaseForTransaction(db) : db;

export const liveProductAttachments = (
  client: DrizzleClient | DrizzleTransaction,
  ids: readonly ProductId[],
) =>
  getRelationalDb(client).query.entityAttachment.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(
            inArray(entityAttachment.entityId, [...ids]),
            notDeleted(entityAttachment),
          ),
        ),
    },
    orderBy: (table: PgTable) =>
      [asc(entityAttachment.sortOrder), asc(entityAttachment.createdAt)].map(
        (value) => relationalSql(table, value),
      ),
    with: { image: true },
  });

export const liveProductExternalIds = (
  client: DrizzleClient | DrizzleTransaction,
  ids: readonly ProductId[],
) =>
  client
    .select()
    .from(entityExternalId)
    .where(
      and(
        inArray(entityExternalId.entityId, [...ids]),
        notDeleted(entityExternalId),
      ),
    );

/**
 * The Product read, stated once: list pages, selected projections, totals and
 * the single-record read all select through it.
 */
const ledgerExpectedQuantity = sql.raw(expectedQuantitySql('"Product"'));

export const productScaffold = listScaffold<
  "product",
  typeof product,
  ProductReadRow
>("product", product, {
  readSchema: productRepositoryReadSchema,
  fold: productGroupFoldConfig,
  rows: {
    emailPurchaseLines: emailProductLinesRows,
    sellerMemberships: productSellerMembershipsSql,
    spendingEvidence: productSpendingEvidenceSql,
  },
  derived: {
    location: productListFactsOrLiveSql(
      sql`"Product"."id"`,
      sql`prs."locationName"`,
      sql.raw(
        `(SELECT min(l."name") FROM "InventoryEntry" ie ` +
          `JOIN "Location" l ON l."id" = ie."locationId" AND ${liveAliasSqlText("l")} ` +
          `WHERE ie."productId" = "Product"."id" AND ${liveAliasSqlText("ie")})`,
      ),
    ),
    brandId: productBrandNameSql(product.brandId),
    // Ranked once over categories: the path summary per Product was ~600 ms.
    categoryId: rankOf(
      productCategory,
      (id) => sql`${categorySummarySql(id)}::jsonb->'path'`,
      sql`${product.categoryId}`,
    ),
    // Stored (ADR 0021): the kit walk per row made price sorts ~300 ms.
    price: productReadPriceSql,
    priced: sql`CASE WHEN ${serviceCategorySql(sql`${product.categoryId}`)} THEN false
      WHEN ${productReadPriceSql} IS NOT NULL THEN true END`,
    cost: productReadCostSql,
    primaryGtin: productListFactsOrLiveSql(
      sql`"Product"."id"`,
      sql`prs."primaryGtin"`,
      sql.raw(
        `(SELECT pei."externalId" FROM "EntityExternalId" pei ` +
          `WHERE pei."entityId" = "Product"."id" AND (pei."source" = 'gtin' OR pei."kind" = 'gtin_14') AND ${liveAliasSqlText("pei")} ` +
          `ORDER BY (pei."source" = 'gtin') DESC, pei."isPrimary" DESC, pei."createdAt", pei."id" LIMIT 1)`,
      ),
    ),
    expenseTotal: productListFactsOrLiveSql(
      sql`"Product"."id"`,
      sql`(COALESCE(prs."expenseTotalCents", 0) / 100.0)::double precision`,
      productExpenseTotalFilterSql(product.id),
    ),
    // `expenses` is the COLUMN id; `expenseCount` is the row field. See the
    // note on the column in app/products/productlist.tsx for why the id is
    // the half that cannot move.
    expenseCount: productListFactsOrLiveSql(
      sql`"Product"."id"`,
      sql`prs."expenseCount"`,
      productExpenseCountFilterSql(product.id),
    ),
    // Ledger sorts and filters read live Expense and Inventory rows, so a
    // member's own write moves the row at once.
    ledgerExpectedQuantity: {
      sql: ledgerExpectedQuantity,
      match: (selection) =>
        "max" in selection && selection.max !== undefined && selection.max < 0
          ? sql`CASE WHEN ${product.id} IN (${productsWithKnownExits})
              THEN ${ledgerExpectedQuantity} <= ${selection.max}
                ${selection.min === undefined ? sql`` : sql`AND ${ledgerExpectedQuantity} >= ${selection.min}`}
              ELSE false END`
          : undefined,
    },
    ledgerExpectedQuantitySign: {
      sql: sql<string>`CASE
        WHEN ${product.id} IN (${productsWithKnownExits}) AND ${ledgerExpectedQuantity} < 0 THEN ${productExpectedQuantitySign.enum.negative}::text
        WHEN ${ledgerExpectedQuantity} > 0 THEN ${productExpectedQuantitySign.enum.positive}::text
        ELSE ${productExpectedQuantitySign.enum.zero}::text
      END`,
      match: (selection) => {
        if (!("options" in selection) || selection.options.length !== 1)
          return undefined;
        const [sign] = selection.options;
        if (sign === productExpectedQuantitySign.enum.negative)
          return sql`CASE WHEN ${product.id} IN (${productsWithKnownExits})
            THEN ${ledgerExpectedQuantity} < 0 ELSE false END`;
        if (sign === productExpectedQuantitySign.enum.positive)
          return sql`${ledgerExpectedQuantity} > 0`;
        if (sign === productExpectedQuantitySign.enum.zero)
          return sql`${ledgerExpectedQuantity} = 0`;
        return undefined;
      },
    },
    quantityVariance: sql.raw(quantityVarianceSql('"Product"')),
    // Live stock/direct-Expense gates; null variance (incomparable
    // quantities) has no state.
    quantityVarianceState: productListFactsOrLiveSql(
      sql`"Product"."id"`,
      sql`prs."quantityVarianceState"`,
      sql`CASE WHEN ${and(
        productHasPlacement,
        inArray(product.id, productIdsWithExpenses),
      )} THEN CASE ${sql.raw(quantityVarianceSql('"Product"'))} = 0
        WHEN true THEN ${productQuantityVarianceState.enum.matched}::text
        WHEN false THEN ${productQuantityVarianceState.enum.mismatched}::text END END`,
    ),
    ...productWorkFactsSql('"Product"', productHasPlacement),
    // Same fragment the cell renders (relations.ts) and both filters use.
    purchaseDate: productListFactsOrLiveSql(
      sql`"Product"."id"`,
      sql`prs."latestPurchaseDate"::date`,
      productAcquisitionDateFilterSql(product.id),
    ),
    upcPresence: inArray(
      product.id,
      qb
        .select({ productId: entityExternalId.entityId })
        .from(entityExternalId)
        .where(
          and(
            notDeleted(entityExternalId),
            eq(entityExternalId.source, GTIN_SOURCE),
          ),
        ),
    ),
    usdaKey: productHasUsdaKey,
    // The shared displayable-image definition: what the thumbnail cell renders.
    image: productHasDisplayableImageSql(product.id),
    excludeFullyExited: sql<boolean>`CASE WHEN ${product.id} IN (${productsWithKnownExits})
      THEN NOT ${sql.raw(fullyExitedQuantitySql('"Product"'))}
      ELSE true END`,
    // Surfaces both singleton products (`expectedQuantity = 1`) recorded more
    // than once across any placements (`stock` + `installed`, or multiple rows
    // within a placement) AND any product recorded under multiple active
    // placements at the same location (e.g. duplicate `installed`+`stock` pairs).
    inventoryMultiplicity: sql`((${product.expectedQuantity} IS NOT DISTINCT FROM 1 AND ${inArray(
      product.id,
      qb
        .select({ productId: inventoryEntry.productId })
        .from(inventoryEntry)
        .innerJoin(
          location,
          and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
        )
        .where(notDeleted(inventoryEntry))
        .groupBy(inventoryEntry.productId)
        .having(sql`count(*) > 1`),
    )}) OR ${inArray(
      product.id,
      qb
        .select({ productId: inventoryEntry.productId })
        .from(inventoryEntry)
        .innerJoin(
          location,
          and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
        )
        .where(notDeleted(inventoryEntry))
        .groupBy(inventoryEntry.productId, inventoryEntry.locationId)
        .having(sql`count(*) > 1`),
    )})`,
    conversionCoverage: productIdsWithConversionCoverage(
      eq(productConversionCoverage.coverageTier, "partial"),
    ),
    conversionTopology: productIdsWithConversionCoverage(
      sql`${productConversionCoverage.islandCount} >= 2`,
    ),
    unitMappingQuality: inArray(
      product.id,
      qb
        .select({ productId: productUnitMappings.productId })
        .from(productUnitMappings)
        .where(notDeleted(productUnitMappings)),
    ),
    // ADR 0013: the undecided worklist reads the effective decision, so a
    // category default takes its members out of it.
    stockTrackedDecided: sql`${effectiveFieldSql("product", "stockTracked")} IS NOT NULL`,
    miscBucket: sql`lower(${product.name}) LIKE 'misc:%'`,
    effectiveOwner: (value) =>
      productOwnerFilterSql(value.values, value.presence),
  },
  read: {
    search: productSearchRead,
    fencedSuggestionInputs: ["classificationEvidence"],
    breadcrumb: {
      value: (db, value) => {
        const placement = z
          .object({ locationId: z.string() })
          .nullish()
          .parse(value);
        return placement
          ? locationBreadcrumb(db, placement.locationId)
          : Promise.resolve([]);
      },
    },
    optionDetail: { kind: [{ value: productBrandNameSql(product.brandId) }] },
    evidence: {
      componentCount: loadProductComponentEvidence,
      expenseCount: loadProductExpenseEvidence,
    },
    columns: {
      // Derived `brandId`, `categoryId`, `price` and `cost` are sort values;
      // the read keeps the stored brand reference, and `price`/`cost` are
      // published from stored derived values, never from the retired column.
      brandId: product.brandId,
      price: sql<null>`NULL`,
      cost: sql<null>`NULL`,
      expenseCount: sql<number>`(${productListFactsOrLiveSql(
        sql`"Product"."id"`,
        sql`prs."expenseCount"`,
        productExpenseCountFilterSql(product.id),
      )})::int`,
      // Same live-edge predicate as the kit filter and the detail hero.
      componentCount: sql<number>`(${productListFactsOrLiveSql(
        sql`"Product"."id"`,
        sql`prs."componentCount"`,
        sql`(SELECT count(*)::int FROM ${entityLink}
          WHERE ${entityLink.fromEntityId} = ${product.id}
            AND ${liveLinks("productComponent")})`,
      )})::int`,
      classificationEvidence: productClassificationEvidenceSql(
        sql`${product.id}`,
      ),
      // Helper columns the category and stock bindings read on every page.
      categorySummary: categorySummarySql(sql`${product.categoryId}`),
      categoryStockTrackingValue: categoryDecisionSql(
        "stockTracked",
        sql`${product.categoryId}`,
      ),
    },
    media: true,
    bindings: (bind) => {
      const productIds = (ids: readonly string[]) =>
        uniq(ids.map((id) => parseEntityId("product", id)));
      const grouped = <Row extends object>(
        ids: readonly string[],
        rows: readonly Row[],
        key: (row: Row) => string,
      ) => {
        const result = new Map<ProductId, Row[]>(
          productIds(ids).map((id) => [id, []]),
        );
        for (const row of rows)
          result.get(parseEntityId("product", key(row)))?.push(row);
        return result;
      };
      const attachments = bind.ids(async ({ db, ids }) =>
        grouped(
          ids,
          await liveProductAttachments(unwrapDb(db), productIds(ids)),
          (row) => row.entityId,
        ),
      );
      const externalIds = bind.ids(async ({ db, ids }) =>
        grouped(
          ids,
          await liveProductExternalIds(unwrapDb(db), productIds(ids)),
          (row) => row.entityId,
        ),
      );
      const unitMappings = bind.ids(async ({ db, ids }) =>
        grouped(
          ids,
          await unwrapDb(db)
            .select()
            .from(productUnitMappings)
            .where(
              and(
                inArray(productUnitMappings.productId, productIds(ids)),
                notDeleted(productUnitMappings),
              ),
            ),
          (row) => row.productId,
        ),
      );
      const inventory = bind.ids(async ({ db, ids }) => {
        const entries = await getRelationalDb(db).query.inventoryEntry.findMany(
          {
            where: {
              RAW: (table: PgTable) =>
                relationalSql(
                  table,
                  and(
                    inArray(inventoryEntry.productId, productIds(ids)),
                    notDeleted(inventoryEntry),
                  ),
                ),
            },
            orderBy: (table: PgTable) => [
              relationalSql(table, inventoryEntry.createdAt),
            ],
            with: { location: true },
          },
        );
        const valuations = await loadStoredInventoryValuations(
          db,
          entries.map((row) => row.id),
        );
        const byProduct = grouped(
          ids,
          entries.map((row) => ({
            ...row,
            valuation: valuations.get(row.id) ?? null,
          })),
          (row) => row.productId,
        );
        return new Map(
          [...byProduct].map(([id, rows]) => [
            id,
            mapProductListInventoryEntries(rows),
          ]),
        );
      });
      const stored = bind.ids((page) => page.stored);
      const requireStoredRead = (
        published: Awaited<ReturnType<typeof stored.load>>,
        id: string,
        key: string,
      ) => {
        const read = published.get(id)?.get(key);
        if (!read)
          throw new Error(`Product stored input was not loaded: ${key}`);
        return read;
      };
      const priceFacts = bind.ids(async (page) => {
        const published = await stored.load(page);
        return new Map(
          page.ids.map((id) => {
            const read = requireStoredRead(published, id, "readFacts");
            return [
              id,
              read.resultExists ? productReadFacts.parse(read.value) : null,
            ];
          }),
        );
      });
      // Stock is read live so a member's own Expense or Inventory write shows
      // at once; only price facts come from the hourly publication.
      const facts = bind.ids(({ db, ids }) =>
        loadProductStockFacts(db, productIds(ids)),
      );
      const pricing = bind.batch(async (page) => {
        const published = await stored.load(page.idPage);
        const snapshots = await priceFacts.load(page.idPage);
        return new Map(
          page.rows.map((row) => {
            const saved =
              snapshots.get(row.id)?.pricing ?? resolveProductPricing();
            requireStoredRead(published, row.id, "price");
            const effectivePrice = storedEffectivePrice(published, {
              id: row.id,
              category: row.categorySummary,
            });
            const measuredPrices = isServiceProductCategory(row.categorySummary)
              ? []
              : (saved.measuredPrices ?? []);
            const selected = {
              ...saved,
              measuredPrices,
              effectivePrice,
              source: effectivePrice === null ? "none" : "derived",
            } satisfies typeof saved;
            return [row.id, selected];
          }),
        );
      });
      const stock = bind.batch(async (page) => ({
        facts: await facts.load(page.idPage),
        prices: await pricing.load(page),
      }));
      const ingredients = bind.batch(async ({ db, rows }) => {
        const ids = uniq(
          rows.flatMap((row) => (row.ingredientId ? [row.ingredientId] : [])),
        );
        const loaded =
          ids.length === 0
            ? []
            : await unwrapDb(db)
                .select()
                .from(ingredient)
                .where(
                  and(inArray(ingredient.id, ids), notDeleted(ingredient)),
                );
        return new Map(loaded.map((row) => [row.id, row]));
      });
      const ratingProfiles = bind.batch(async ({ db, rows }) => {
        const ids = uniq(
          rows.flatMap((row) =>
            row.categoryId && Object.keys(row.attributes).length > 0
              ? [row.categoryId]
              : [],
          ),
        );
        const loaded =
          ids.length === 0
            ? []
            : await unwrapDb(db)
                .select({
                  id: productCategory.id,
                  profile: effectiveFieldSql<ProductRatingProfileKey | null>(
                    "productCategory",
                    "ratingProfile",
                  ),
                })
                .from(productCategory)
                .where(inArray(productCategory.id, ids));
        return new Map(loaded.map((row) => [row.id, row.profile]));
      });
      // Read the published USDA facts; request readers never call the release DO.
      const food = bind.batch(async (page) => {
        const identities = await externalIds.load(page.idPage);
        const mappings = await unitMappings.load(page.idPage);
        const prices = await pricing.load(page);
        const published = await stored.load(page.idPage);
        const prepared = page.rows.map((row) => {
          const id = parseShortcodeFor("product", row.shortcode);
          const price = prices.get(row.id);
          if (!price) throw new Error("Product food binding requires pricing");
          const read = requireStoredRead(published, row.id, "food");
          const food = read.resultExists
            ? foodSummary.nullable().parse(read.value)
            : null;
          const seed = {
            id,
            primaryGtin: primaryGtinOf(identities.get(row.id)),
            fdc_id: row.fdc_id,
            price: price.effectivePrice,
            pricing: price,
            labelNutrition: row.labelNutrition,
            unitMappings: mapProductUnitMappings(
              id,
              mappings.get(row.id) ?? [],
            ),
          };
          return {
            rowId: row.id,
            seed,
            food,
            service: isServiceProductCategory(row.categorySummary),
          };
        });
        const projections = projectProductUnitPriceBatch(
          prepared.map(({ seed, food, service }) => ({
            product: { ...seed, food },
            price: seed.pricing.effectivePrice,
            measuredPrices: seed.pricing.measuredPrices ?? [],
            service,
          })),
        );
        return new Map(
          prepared.map(({ rowId, food }, index) => {
            const projection = projections[index];
            if (!projection)
              throw new Error("Product display batch omitted a selected row");
            return [
              rowId,
              {
                food,
                unitPriceMappings: projection.unitPriceMappings,
                ...projection.values,
              },
            ];
          }),
        );
      });
      const analyses = bind.ids(async (page) => {
        const loaded = await attachments.load(page);
        return {
          attachments: loaded,
          summaries: await loadImageAnalysisSummaries(
            page.db,
            [...loaded.values()].flatMap((rows) =>
              productImageShortcodesOf(rows),
            ),
          ),
        };
      });
      const foodOf = (
        loaded: Awaited<ReturnType<typeof food.load>>,
        id: ProductId,
      ) => {
        const value = loaded.get(id);
        if (!value)
          throw new Error("Product food binding omitted a selected row");
        return value;
      };
      const covers = bind.ids(async ({ db, ids, projection }) =>
        // Full media already resolves the same ranked cover before bindings run.
        ["displayImages", "images", "labelImages"].some((key) =>
          projection.includes(key),
        )
          ? undefined
          : getProductCoverImageUrlsByProductIds(db, productIds(ids)),
      );
      const servingAsLocations = bind.ids(async ({ db, ids }) => {
        const rows = await unwrapDb(db)
          .select()
          .from(location)
          .where(
            and(
              inArray(location.productId, productIds(ids)),
              notDeleted(location),
            ),
          );
        const database = readerDatabase(db);
        const ancestorsById = await loadLocationAncestorsWithIds(
          database,
          rows.map((row) => row.id),
        );
        const displayImages = await resolveEntityDisplayImages(
          db,
          uniq([
            ...rows.map((row) => row.id),
            ...[...ancestorsById.values()].flatMap((chain) =>
              chain.map((rung) => rung.locationId),
            ),
          ]).map((entityId) => ({ entityKind: "location" as const, entityId })),
        );
        const displayImageOf = (id: LocationId) =>
          displayImages.get(entityRefKey("location", id)) ?? null;
        return grouped(
          ids,
          rows.map((row) => ({
            id: parseShortcodeFor("location", row.shortcode),
            name: row.name,
            type: parseLocationType(row.type),
            displayImage: displayImageOf(row.id),
            ancestors: (ancestorsById.get(row.id) ?? []).map(
              ({ locationId, ...rung }) => ({
                ...rung,
                displayImage: displayImageOf(locationId),
              }),
            ),
            productId: row.productId ?? "",
          })),
          (row) => row.productId,
        );
      });
      const cookbooks = bind.ids(async ({ db, ids }) =>
        grouped(
          ids,
          await unwrapDb(db)
            .select()
            .from(cookbook)
            .where(
              and(
                inArray(cookbook.productId, productIds(ids)),
                notDeleted(cookbook),
              ),
            )
            .orderBy(asc(cookbook.name)),
          (row) => row.productId ?? "",
        ),
      );
      const linkedArtists = bind.ids(async ({ db, ids }) =>
        grouped(
          ids,
          await unwrapDb(db)
            .select({
              productId: entityLink.fromEntityId,
              shortcode: artist.shortcode,
              name: artist.name,
            })
            .from(entityLink)
            .innerJoin(
              artist,
              and(eq(artist.id, entityLink.toEntityId), notDeleted(artist)),
            )
            .where(
              and(
                liveLinks("productArtist"),
                inArray(entityLink.fromEntityId, productIds(ids)),
              ),
            )
            .orderBy(asc(artist.name), asc(artist.shortcode)),
          (row) => row.productId,
        ),
      );
      const recipeUsages = bind.batch(async (page) => {
        const linked = await ingredients.load(page);
        const database = readerDatabase(page.db);
        const byIngredient = await loadIngredientRecipeUsages(database, [
          ...linked.keys(),
        ]);
        return new Map(
          page.rows.map((row) => [
            row.id,
            row.ingredientId ? (byIngredient.get(row.ingredientId) ?? []) : [],
          ]),
        );
      });
      return [
        bind(
          rawProductList.pick({ modelPresence: true, notesPresence: true }),
          (row) => ({
            modelPresence: Boolean(row.model),
            notesPresence: Boolean(row.notes),
          }),
        ),
        bind(rawProductList.pick({ dataGaps: true }), (_row, { quality }) => {
          if (!quality)
            throw new Error("Product data gaps require loaded quality");
          return {
            dataGaps: rawProductList.shape.dataGaps.parse(
              quality.gaps.map((gap) => gap.check),
            ),
          };
        }),
        bind(
          rawProductList.pick({
            category: true,
            categoryId: true,
            categoryFeature: true,
          }),
          (row) => ({
            category: row.categorySummary,
            categoryId: row.categorySummary?.id ?? null,
            // The category SQL resolves inheritance before the compact projection.
            categoryFeature: row.categorySummary?.feature ?? null,
          }),
        ),
        ingredients.fields(
          rawProductList.pick({ ingredient: true }),
          (row, loaded) => {
            const linked = row.ingredientId
              ? loaded.get(row.ingredientId)
              : undefined;
            return {
              ingredient: linked ? mapDbProductIngredient(linked) : null,
            };
          },
        ),
        inventory.fields(
          rawProductList.pick({ inventoryEntry: true }),
          (row, loaded) => ({ inventoryEntry: loaded.get(row.id) ?? [] }),
        ),
        externalIds.fields(
          rawProductList.pick({ externalIds: true }),
          (row, loaded) => ({
            externalIds: mapProductExternalIds(loaded.get(row.id)),
          }),
        ),
        externalIds.fields(
          rawProductDetail.pick({ externalIdsLabel: true }),
          (row, loaded) => ({
            externalIdsLabel: externalIdsLabel(
              mapProductExternalIds(loaded.get(row.id)),
            ),
          }),
          { scope: "detail" },
        ),
        ratingProfiles.fields(
          rawProductDetail.pick({ attributesLabel: true }),
          (row, loaded) => ({
            attributesLabel: attributesLabel(
              row.attributes,
              ratingProfileFor(row.categoryId && loaded.get(row.categoryId)),
            ),
          }),
          { scope: "detail" },
        ),
        unitMappings.fields(
          rawProductList.pick({ unitMappings: true }),
          (row, loaded) => ({
            unitMappings: mapProductUnitMappings(
              parseShortcodeFor("product", row.shortcode),
              loaded.get(row.id) ?? [],
            ),
          }),
        ),
        attachments.fields(
          rawProductList.pick({
            images: true,
            labelImages: true,
            itemImageCount: true,
            labelImageCount: true,
          }),
          (row, loaded) => {
            const { itemImages, ...groups } = splitProductImages(
              loaded.get(row.id),
            );
            return { ...groups, images: itemImages };
          },
        ),
        // A record read carries each image's analysis summary; a page stays a
        // single attachment query regardless of image count.
        analyses.fields(
          rawProductDetail.pick({ images: true, labelImages: true }),
          (row, loaded) => {
            const { itemImages, labelImages } = splitProductImages(
              loaded.attachments.get(row.id),
              loaded.summaries,
            );
            return { images: itemImages, labelImages };
          },
          { scope: "detail" },
        ),
        pricing.fields(
          rawProductList.pick({ pricing: true }),
          (row, loaded) => {
            const value = loaded.get(row.id);
            if (!value)
              throw new Error("Product pricing binding omitted a selected row");
            return { pricing: value };
          },
          { storedKeys: ["readFacts", "price"] },
        ),
        stock.fields(
          rawProductList.pick({
            fieldResolutions: true,
            quantityLedger: true,
            quantityVariance: true,
            onHandUnits: true,
            primaryPlacement: true,
            stockStatus: true,
            stockStatusItems: true,
            ledgerExpectedQuantityLabel: true,
            quantityVarianceLabel: true,
          }),
          (row, loaded) => {
            const pricing = loaded.prices.get(row.id);
            if (!pricing)
              throw new Error("Product stock binding requires pricing");
            const snapshot = loaded.facts.get(row.id);
            if (!snapshot)
              throw new Error("Product stock binding requires stock facts");
            const service = isServiceProductCategory(row.categorySummary);
            const quantityLedger = snapshot.quantityLedger;
            const fieldResolutions = productFieldResolutions(
              {
                stockTracked: row.stockTracked,
                category: row.categorySummary,
                categoryStockTracking: row.categoryStockTrackingValue,
              },
              pricing,
            );
            return {
              fieldResolutions,
              quantityLedger,
              quantityVariance: snapshot.quantityVariance,
              onHandUnits: snapshot.onHandUnits,
              primaryPlacement: snapshot.primaryPlacement,
              stockStatus: snapshot.stockStatus,
              stockStatusItems: snapshot.stockStatusItems,
              ledgerExpectedQuantityLabel: service
                ? null
                : expectedQuantityLabel(quantityLedger),
              quantityVarianceLabel: quantityVarianceLabel(
                snapshot.quantityVariance,
              ),
            };
          },
          { storedKeys: ["readFacts", "price"] },
        ),
        food.fields(
          rawProductList.pick({
            food: true,
            unitPrice: true,
            unitPriceMappings: true,
            unitPriceLabel: true,
          }),
          (row, loaded) => {
            const value = foodOf(loaded, row.id);
            return {
              food: value.food,
              unitPrice: value.unitPrice,
              unitPriceMappings: value.unitPriceMappings,
              unitPriceLabel: unitPriceLabel(value.unitPrice),
            };
          },
          { storedKeys: ["readFacts", "price", "food"] },
        ),
        food.fields(
          rawProductDetail.pick({
            unitPriceDetailLabel: true,
            nutritionDisplay: true,
          }),
          (row, loaded) => {
            const value = foodOf(loaded, row.id);
            return {
              unitPriceDetailLabel: value.unitPriceDetailLabel,
              nutritionDisplay: buildNutritionDisplay({
                labelNutrition: row.labelNutrition,
                food: value.food,
              }),
            };
          },
          { scope: "detail", storedKeys: ["readFacts", "price", "food"] },
        ),
        facts.fields(
          rawProductDetail.pick({ ownershipEvidence: true }),
          (row, loaded) => {
            const facts = loaded.get(row.id);
            if (!facts)
              throw new Error(
                "Product ownership evidence requires stock facts",
              );
            return { ownershipEvidence: facts.ownershipEvidence };
          },
          { scope: "detail" },
        ),
        covers.fields(
          rawProductDetail.pick({ coverImageUrl: true }),
          (row, loaded, { displayImages }) => {
            if (loaded !== undefined)
              return { coverImageUrl: loaded.get(row.id) ?? null };
            if (displayImages === undefined)
              throw new Error(
                "Product cover requires its resolved display images",
              );
            const cover = displayImages[0];
            return { coverImageUrl: cover ? preferredImageUrl(cover) : null };
          },
          { scope: "detail" },
        ),
        servingAsLocations.fields(
          rawProductDetail.pick({ servingAsLocations: true }),
          (row, loaded) => ({
            servingAsLocations: (loaded.get(row.id) ?? []).map(
              ({ productId: _productId, ...ref }) => ref,
            ),
          }),
          { scope: "detail" },
        ),
        cookbooks.fields(
          rawProductDetail.pick({ cookbooks: true }),
          (row, loaded) => ({
            cookbooks: (loaded.get(row.id) ?? []).map((book) => ({
              id: parseShortcodeFor("cookbook", book.shortcode),
              name: book.name,
            })),
          }),
          { scope: "detail" },
        ),
        linkedArtists.fields(
          rawProductDetail.pick({ linkedArtists: true }),
          (row, loaded) => ({
            linkedArtists: (loaded.get(row.id) ?? []).map((linked) => ({
              id: parseShortcodeFor("artist", linked.shortcode),
              name: linked.name,
            })),
          }),
          { scope: "detail" },
        ),
        recipeUsages.fields(
          rawProductDetail.pick({ recipeUsages: true }),
          (row, loaded) => ({ recipeUsages: loaded.get(row.id) ?? [] }),
          { scope: "detail" },
        ),
      ];
    },
  },
});

/**
 * A product's cover URL for a batch of picker or relationship rows: `[0]` of
 * the shared display-image policy (`resolveEntityDisplayImages`), so a picker
 * row, a list thumbnail and a search hit can never disagree about which photo
 * is the cover. Full image projections still use `getProductImagesByProductIds`.
 */
export const getProductCoverImageUrlsByProductIds = async (
  db: Database | DrizzleTransaction,
  ids: ProductId[],
): Promise<Map<ProductId, string>> => {
  const covers = await resolveEntityDisplayImages(
    db,
    ids.map((entityId) => ({ entityKind: "product", entityId })),
  );
  return new Map(
    ids.flatMap((id) => {
      const cover = covers.get(entityRefKey("product", id));
      return cover ? [[id, preferredImageUrl(cover)]] : [];
    }),
  );
};
