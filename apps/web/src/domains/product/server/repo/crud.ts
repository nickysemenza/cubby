import type { EntityRelationPageInput } from "@cubby/schemas/common";
import type { ActorContext } from "@cubby/schemas/context";
import type {
  ProductCreateInput,
  ProductUpdateInput,
} from "@cubby/schemas/entities/product";
import {
  isCollectionPatch,
  type ValueCollectionPatch,
} from "@cubby/schemas/entity-collection";
import type { ImageRawOut as RawImageOutput } from "@cubby/schemas/entity-contracts/image";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { EntityLinkKind } from "@cubby/schemas/entity-link-catalog";
import {
  displayGtin,
  type ExternalIdInput,
  type ExternalIdKind,
  type ExternalIdPatch,
  GTIN_KIND,
  GTIN_SOURCE,
  storedExternalIdUrl,
} from "@cubby/schemas/external-id";
import type {
  IngredientId,
  PlantId,
  ProductId,
  ProductCategoryId,
  VendorId,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { productImagePurpose } from "@cubby/schemas/image-summary";
import type { PaginationParams, SortParams } from "@cubby/schemas/pagination";
import type { ProductFilters } from "@cubby/schemas/product";
import { impliedProductFeature } from "@cubby/schemas/product";
import type { ProductAttributes } from "@cubby/schemas/product-rating-profiles";
import type { RawProductPickerItem } from "@cubby/schemas/product-raw-read";
import { rawProductDetail } from "@cubby/schemas/product-raw-read";
import {
  type RawProductOutput,
  rawProductOutput,
} from "@cubby/schemas/product-raw-read";
import { round2 } from "@cubby/schemas/values/money";
import { and, asc, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { isEqual, uniq } from "es-toolkit";
import { z } from "zod";

import { validateLiveInheritedPolicies } from "~/domains/expense/server/repo/inheritance-validation";
import { hydrateImageReadProjection } from "~/domains/image/server/repo/image-read-projection";
import { assertNoInventoryShelfRemindersForDeletion } from "~/domains/inventory/server/repo/inventory-shelf-care";
import { convergeOpenPhotoProposalsForProductsAfterCommit } from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import { recordPrice } from "~/domains/price/server/repo/price";
import { categoryFeatureInSql } from "~/domains/product-category/server/repo/category-feature";
import {
  resolveProductCategory,
  loadCategorySummaries,
} from "~/domains/product-category/server/repo/product-category";
import {
  requestCatalogLookup,
  requestCatalogLookups,
} from "~/domains/product/server/repo/catalog-requests";
import type { ExternalIdPair } from "~/domains/product/server/repo/find-by-external-ids";
import {
  loadPrimaryGtins,
  productHasGtin,
  productMatchesGtinTerm,
} from "~/domains/product/server/repo/gtin";
import { lockProductIdentifierParents } from "~/domains/product/server/repo/identifier-locks";
import {
  assertObservedProductCreationProof,
  assertProductCreationProof,
  type IdentityGuardFacts,
  type ObservedProductCreationProof,
  type PendingOwner,
} from "~/domains/product/server/repo/identity-guard";
import { isProductVariant } from "~/domains/product/server/repo/identity-peer";
import { originalProductReferencesSql } from "~/domains/product/server/repo/original-product-references";
import { assertProductIdentifierIssuerSources } from "~/domains/product/server/repo/product-identifier-source";
import { reconsiderRetainedImportProductsForProductsAfterCommit } from "~/domains/purchase-import/server/repo/retained-product-reconsideration-runner";
import { resolveProductBrand } from "~/domains/vendor/server/repo/product-brand";
import { householdLocalDate } from "~/lib/household-date";
import { referenceName } from "~/lib/produce-reference";
import {
  appendDecisions,
  type DirectDecision,
} from "~/server/ai/fields/repo/append-decisions";
import {
  assignmentsInForceByRecord,
  enqueueFieldFillAfterCommit,
  holdFieldsValues,
} from "~/server/ai/fields/repo/field-decisions";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import {
  productBrandNameSql,
  productBrandCodeSql,
} from "~/server/db/computed/product-brand-sql";
import {
  databaseForTransaction,
  getDb,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  associateUploadedImages,
  galleryBinding,
  updateLiveAndReturn,
} from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  assertNoDependents,
  formatSearchTerm,
  textArrayMatches,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { requestedRows } from "~/server/db/helpers/requested";
import { mapImages } from "~/server/db/helpers/transform";
import { acquireMoneyScope } from "~/server/db/money-lock";
import { getRelationalDb } from "~/server/db/relational";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import {
  cookbook,
  entityAttachment,
  entityExternalId,
  entityLink,
  expense,
  image,
  inventoryEntry,
  location,
  mealFoodEntry,
  planting,
  product,
  productExperience,
  productFit,
  productUse,
  productUnitMappings,
  task,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { createEntityReader } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/generated/declared-edges.gen";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { resolveAllPresent } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { proposeSizeFromTitle } from "~/server/lib/title-unit-size";

import { assertProductCategoryChange } from "./classification";
import type { ProductRetainingEdgeKey } from "./edge-roles";
import {
  readerDatabase,
  liveProductAttachments,
  liveProductExternalIds,
  productScaffold,
  getProductCoverImageUrlsByProductIds,
} from "./list-scaffold";
import { dbProductToPickerItemAPI } from "./mappers";
import { storedEffectivePrice } from "./pricing";
import { approvedRawReference } from "./produce-reference";
import { loadProductDisplay } from "./stock-facts";
import { unitMappingColumns } from "./unit-mappings";
import {
  assertNoCanonicalPriceMapping,
  ensureSlotPrimaries,
  externalIdsContainIsbn,
  foldGtinIntoExternalIds,
  requireCanonicalGtin,
  applyProductImagePurposes,
  resolvePrimaryProductCodeInput,
  syncProductExternalIds,
  syncProductImages,
  productGallerySnapshot,
  productGalleryIntent,
  syncProductUnitMappings,
} from "./update-helpers";

const labelPurpose = sqlEnumConstant(
  productImagePurpose,
  productImagePurpose.enum.label,
);
const packagingPurpose = sqlEnumConstant(
  productImagePurpose,
  productImagePurpose.enum.packaging,
);

const productListOrderBy = (sorts: SortParams[], filters?: ProductFilters) =>
  productScaffold.orderBy(
    sorts,
    { tieBreaker: sql`${product.name} ASC, ${product.shortcode} ASC` },
    filters,
  );

const productReader = createEntityReader({
  entity: "product",
  scaffold: productScaffold,
  output: rawProductDetail,
});
/** One live Product by internal id; throws `PRODUCT_NOT_FOUND`. */
export const readProductById = productReader.getByID;
/** One live Product by public code, or null. */
export const readProduct = productReader.getByShortcode;
/** Live Products by public code through the declared read. */
export const readProducts = async (
  db: Database | DrizzleTransaction,
  shortcodes: readonly string[],
) => {
  if (shortcodes.length === 0) return [];
  // Callers pass member-typed shortcodes; stored shortcodes are uppercase.
  const { data } = await productScaffold.get(
    db,
    shortcodes.map((code) => code.toUpperCase()),
  );
  return data.map((row) => rawProductDetail.parse(row));
};

/** The record a writer returns, read back through the declared read. */
const readWrittenProduct = async (
  db: Database | DrizzleTransaction,
  id: ProductId,
): Promise<RawProductOutput> => {
  const [row] = (await productScaffold.getByIds(db, [id])).data;
  return rawProductOutput.parse(row);
};

export const getProductsForFoodLookup = async (
  db: Database,
  ids: ProductId[],
) => {
  if (ids.length === 0) return [];
  const rows = await getDb(db)
    .select({ id: product.id, fdc_id: product.fdc_id })
    .from(product)
    .where(and(inArray(product.id, ids), notDeleted(product)));
  const gtins = await loadPrimaryGtins(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    ...row,
    primaryGtin: gtins.get(row.id) ?? null,
  }));
};

export const getProductImagesByProductIds = async (
  db: Database,
  ids: ProductId[],
): Promise<Record<string, RawImageOutput[]>> => {
  const uniqueIds = uniq(ids);
  const result: Record<string, RawImageOutput[]> = Object.fromEntries(
    uniqueIds.map((id) => [id, []]),
  );
  if (uniqueIds.length === 0) return result;

  const rows = await getDb(db)
    .select({
      productId: entityAttachment.entityId,
      image,
    })
    .from(entityAttachment)
    .innerJoin(image, eq(entityAttachment.imageId, image.id))
    .where(
      and(
        inArray(entityAttachment.entityId, uniqueIds),
        notDeleted(entityAttachment),
        sql`${entityAttachment.purpose} IS DISTINCT FROM ${labelPurpose}`,
        notDeleted(image),
      ),
    )
    .orderBy(
      sql`CASE WHEN ${entityAttachment.purpose} = ${packagingPurpose} THEN 1 ELSE 0 END ASC`,
      asc(entityAttachment.sortOrder),
      asc(entityAttachment.createdAt),
    );

  for (const row of rows) {
    const [mapped] = mapImages([row.image]);
    if (mapped) result[row.productId]?.push(mapped);
  }

  return hydrateImageReadProjection(db, result);
};

/** Narrow root-table projection for relation paging; the scaffold owns the count. */
export function pageProductRelationTargets(
  db: Database,
  where: SQL | undefined,
  orderBy: SQL[],
  input: Pick<EntityRelationPageInput, "offset" | "limit">,
) {
  return productScaffold.raw(
    db,
    {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: input.limit },
      projection: [],
    },
    {
      where,
      orderBy,
      select: (page) =>
        getDb(db)
          .select({ id: product.id, code: product.shortcode })
          .from(product)
          .where(page.where)
          .orderBy(...page.orderBy)
          .limit(page.limit)
          .offset(input.offset),
    },
  );
}

const productBrandExtras = {
  brandName: (table: PgTable) =>
    relationalSql(table, productBrandNameSql(product.brandId).as("brandName")),
  brandCode: (table: PgTable) =>
    relationalSql(table, productBrandCodeSql(product.brandId).as("brandCode")),
};

const hydrateProductPickerItems = async (
  db: Database,
  rows: ReadonlyArray<{
    id: ProductId;
    shortcode: string;
    name: string;
    brandId: VendorId | null;
    brandName: string | null;
    brandCode: VendorShortcode | null;
    categoryId: ProductCategoryId | null;
  }>,
): Promise<RawProductPickerItem[]> => {
  if (!rows.length) return [];
  const rowIds = rows.map((row) => row.id);
  const [categories, display, coverImageUrls] = await Promise.all([
    loadCategorySummaries(db),
    loadProductDisplay(db, rowIds),
    getProductCoverImageUrlsByProductIds(db, rowIds),
  ]);
  return rows.map((row) => {
    const category = row.categoryId
      ? (categories.get(row.categoryId) ?? null)
      : null;
    const fact = display.facts.get(row.id);
    return dbProductToPickerItemAPI({
      ...row,
      category,
      quantityLedger: fact?.value?.quantityLedger ?? null,
      onHand: fact?.value?.pickerOnHand ?? { state: "unavailable" },
      displayFacts: {
        available: fact?.value != null,
        stale: fact?.stale ?? false,
      },
      price: storedEffectivePrice(display.stored, { id: row.id, category }),
      coverImageUrl: coverImageUrls.get(row.id) ?? null,
    });
  });
};

/**
 * Lightweight product search for typeahead/picker comboboxes.
 *
 * Returns the product picker shape only — it deliberately skips the inventory /
 * ingredient / unit-mapping / external-id relation graph that `productScaffold`
 * reads. Pickers get identity, compact quantity evidence, and one batched cover
 * URL without pretending to carry full product rows.
 */
export const productSearch = async (
  db: Database,
  filters: ProductFilters,
  sorts: SortParams[],
  pagination: PaginationParams,
): Promise<{ data: RawProductPickerItem[]; count: number }> => {
  const { nameFilter: name, upcFilter, ...declared } = filters;
  // Structured filters compile from the same declarations the list applies
  // (#2276). Two picker exceptions stay: the name search also reads notes and
  // aliases, and a UPC matches any GTIN-14 identifier, not only `gtin` ones.
  const context = await productScaffold.context(db, { filters, sorts }, [], {
    projection: false,
  });
  const whereClause = and(
    productScaffold.where(declared, { context }),
    name !== undefined && name.trim() !== ""
      ? or(
          formatSearchTerm(product.name, name),
          formatSearchTerm(product.notes, name),
          textArrayMatches(product.aliases, name),
        )
      : undefined,
    upcFilter ? productMatchesGtinTerm(upcFilter) : undefined,
  );

  const page = await productScaffold.raw(
    db,
    { filters, sorts, pagination },
    {
      context,
      where: whereClause,
      orderBy: productListOrderBy(sorts, filters),
      load: (where) =>
        getRelationalDb(db).query.product.findMany({
          where: { RAW: (table: PgTable) => relationalSql(table, where) },
          extras: productBrandExtras,
        }),
    },
  );
  const count = z.number().parse(page.count);
  return {
    ...page,
    count,
    data: await hydrateProductPickerItems(db, page.data),
  };
};

export const getProductPickerItemsByIds = async (
  db: Database,
  ids: ProductId[],
): Promise<RawProductPickerItem[]> => {
  if (ids.length === 0) return [];
  const rows = await getRelationalDb(db).query.product.findMany({
    // `inArray`, NOT sql`col = ANY(${arr})`: drizzle expands a JS array in a
    // template into a row constructor (`ANY(($1, $2))`), which postgres rejects.
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(inArray(product.id, ids), notDeleted(product)),
        ),
    },
    extras: productBrandExtras,
    columns: {
      id: true,
      shortcode: true,
      name: true,
      brandId: true,
      categoryId: true,
    },
  });
  const items = await hydrateProductPickerItems(db, rows);
  const byId = new Map(rows.map((row, index) => [row.id, items[index]!]));
  return ids.flatMap((id) => {
    const item = byId.get(id);
    return item ? [item] : [];
  });
};

/**
 * Translate a Product unique-constraint violation into a clear, actionable
 * CONFLICT error (naming the conflicting product/ingredient where possible).
 * No-op if the error isn't a unique violation, so callers can rethrow.
 */
async function throwIfDuplicateProduct<TError>(
  db: Database,
  data: {
    name: string;
    brandId: string | null;
    size?: string | null;
    attributes?: ProductAttributes;
    upc?: string | null;
  },
  error: TError,
): Promise<void> {
  const violation = findPgError(error);
  if (violation?.code !== "23505") return;
  const constraint = violation.constraint ?? "";

  // Retargeted from `Product_upc_key` to the identifier table's global unique,
  // which is now what stops two live products claiming one barcode. This is not
  // redundant with `assertExternalIdsAvailable` — that is a pre-check, and this
  // is the backstop `findOrCreateByGtin` recovers a concurrent scan on. It also
  // catches strictly more: the old index compared 12 digits to 13, so two
  // encodings of one barcode both got through.
  const upc = data.upc;
  if (constraint.includes("source_kind_externalId") && upc) {
    const [existing] = await getDb(db)
      .select({ name: product.name, shortcode: product.shortcode })
      .from(product)
      .where(and(productHasGtin(upc), notDeleted(product)))
      .limit(1);
    throw createAppError(
      "PRODUCT_ALREADY_EXISTS",
      `Barcode ${displayGtin(upc)} is already used by ${
        existing
          ? `${existing.shortcode} “${existing.name}”`
          : "another product"
      }.`,
      error,
    );
  }

  if (constraint.includes("name_brandId")) {
    // Re-read the blocker rather than echoing the input back. Without this the
    // message says only that *something* named this exists, and the next step
    // is always a list/search call to find out what — so name it here. The
    // conflicting row is what the caller needs to merge into, rename, or skip.
    const [existing] = await getDb(db)
      .select({ name: product.name, shortcode: product.shortcode })
      .from(product)
      .where(
        and(
          eq(product.name, data.name),
          data.brandId === null
            ? sql`${product.brandId} IS NULL`
            : sql`(${product.brandId}::text = ${data.brandId} OR ${productBrandCodeSql(product.brandId)} = ${data.brandId})`,
          isProductVariant(data),
          notDeleted(product),
        ),
      )
      .limit(1);
    throw createAppError(
      "PRODUCT_ALREADY_EXISTS",
      existing
        ? `A product named “${data.name}” by “${data.brandId ?? "unknown brand"}” already exists: ${existing.shortcode}.`
        : `A product named “${data.name}” by “${data.brandId ?? "unknown brand"}” already exists.`,
      error,
    );
  }

  // Unknown unique violation — still clearer than the raw SQL dump.
  throw createAppError(
    "PRODUCT_ALREADY_EXISTS",
    `This product duplicates an existing one${
      constraint ? ` (constraint ${constraint})` : ""
    }.`,
    error,
  );
}

const assertExternalIdsAvailable = async (
  tx: DrizzleTransaction,
  entries: readonly {
    source: string;
    kind: ExternalIdKind;
    externalId: string;
  }[],
  exceptProductId?: ProductId,
): Promise<void> => {
  if (entries.length === 0) return;
  const wanted = requestedRows(
    entries,
    { source: "text", kind: "text", externalId: "text" },
    "wanted",
  );
  const [owner] = await tx
    .select({
      productId: product.id,
      productShortcode: product.shortcode,
      productName: product.name,
      source: entityExternalId.source,
      kind: entityExternalId.kind,
      externalId: entityExternalId.externalId,
    })
    .from(entityExternalId)
    .innerJoin(
      product,
      and(eq(product.id, entityExternalId.entityId), notDeleted(product)),
    )
    .where(
      and(
        notDeleted(entityExternalId),
        exceptProductId
          ? ne(entityExternalId.entityId, exceptProductId)
          : undefined,
        sql`EXISTS (SELECT 1 FROM ${wanted.from} WHERE wanted.source = ${entityExternalId.source} AND wanted.kind = ${entityExternalId.kind} AND wanted."externalId" = ${entityExternalId.externalId})`,
      ),
    )
    .limit(1);
  if (!owner) return;
  throw createAppError(
    "PRODUCT_ALREADY_EXISTS",
    `${owner.source}/${owner.kind}/${owner.externalId} already belongs to ${owner.productShortcode} “${owner.productName}”.`,
  );
};

/**
 * The reads `createProduct` performs inside its own transaction after the
 * insert. A real port rather than a module seam so a test can make one fail
 * and prove the insert rolls back with it.
 */
export type ProductCreateReads = {
  readWrittenProduct: typeof readWrittenProduct;
};
const defaultProductCreateReads: ProductCreateReads = {
  readWrittenProduct,
};

type InsertProductData = Partial<
  Omit<ProductRepoCreateInput, "name" | "brandId">
> & {
  name: string;
  brandId?: ProductRepoCreateInput["brandId"];
  shortcode?: string;
  createdAt?: Date;
  updatedAt?: Date;
};

type ProductCreationProof =
  | { kind: "manual" | "scan" }
  | ObservedProductCreationProof
  | {
      kind: "order";
      entry: { name: string; identifiers: readonly ExternalIdPair[] };
      facts: IdentityGuardFacts;
      pending: readonly PendingOwner[];
      distinctFrom: readonly { productId: string }[];
    };

function assertDistinctGarmentColors(
  primary: string | null | undefined,
  secondary: string | null | undefined,
) {
  if (primary != null && primary === secondary)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Choose a secondary color family different from the primary color family.",
    );
}

export async function createProvenProduct(
  tx: DrizzleTransaction,
  data: InsertProductData,
  proof: ProductCreationProof,
  actor: ActorContext,
  options?: { enqueueFieldFill?: boolean },
): Promise<typeof product.$inferSelect> {
  assertDistinctGarmentColors(data.colorFamily, data.secondaryColorFamily);
  const {
    ingredientId,
    unitMappings,
    externalIds,
    pendingImageIds,
    pendingImagePurposes,
    shortcode,
    barcode,
    ...columnData
  } = data;

  // Per-each price is the scalar `productData.price` column; a canonical
  // "1 each = $X" mapping would duplicate it (per-measure money mappings are OK).
  if (unitMappings) assertNoCanonicalPriceMapping(unitMappings);

  const incomingGtin = resolvePrimaryProductCodeInput(barcode);

  // A bare barcode becomes a GTIN identifier row rather than a column, and
  // is folded into the payload so it cannot be lost to (or lose to) an
  // explicit `externalIds` on the same call.
  const desiredExternalIds =
    incomingGtin === undefined || incomingGtin === null
      ? (externalIds ?? [])
      : foldGtinIntoExternalIds(externalIds ?? [], incomingGtin);
  if (proof.kind === "order")
    assertProductCreationProof(
      proof.entry,
      proof.facts,
      proof.distinctFrom,
      proof.pending,
    );
  else if (proof.kind === "photo" || proof.kind === "vision")
    await assertObservedProductCreationProof(
      tx,
      {
        name: data.name,
        size: data.size,
        sizeSystem: data.sizeSystem,
        model: data.model,
        color: data.color,
        categoryId: data.categoryId,
        identifiers: desiredExternalIds,
      },
      proof,
    );
  const categoryId = await resolveProductCategory(
    tx,
    data.categoryId ?? null,
    impliedProductFeature({
      fdc_id: data.fdc_id,
      ingredientId,
      hasIsbn: externalIdsContainIsbn(desiredExternalIds),
    }),
  );
  await assertExternalIdsAvailable(tx, desiredExternalIds);
  const reference =
    ingredientId &&
    !shortcode &&
    !Object.values(pendingImagePurposes ?? {}).includes("label") &&
    !data.labelNutrition &&
    data.fdc_id == null &&
    !desiredExternalIds.some(
      (id) => id.kind === "gtin_14" || id.source === "gtin",
    ) &&
    referenceName(data.name, data.name)
      ? await approvedRawReference(readerDatabase(tx), ingredientId, data.name)
      : undefined;
  const fields = holdFieldsValues(
    "product",
    {
      ...columnData,
      ...(reference ? { fdc_id: reference } : {}),
      brandId: await resolveProductBrand(tx, data.brandId),
      categoryId,
      ingredientId: ingredientId ?? null,
    },
    "create",
    ["colorFamily", "secondaryColorFamily", "garmentType"],
  );
  // An explicit `shortcode` only comes from the import/restore path, which
  // replays an existing code; everything else mints one through
  // `insertWithShortcode` so it gets collision retry.
  const newProduct = shortcode
    ? await insertPayloadWithIdentity(tx, product, "product", {
        ...fields.values,
        shortcode,
      })
    : await insertWithShortcode(tx, "product", fields.values);
  await fields.settle(tx, actor, newProduct, undefined, undefined, {
    enqueueFill: options?.enqueueFieldFill,
  });
  await lockProductIdentifierParents(tx, [
    { entityId: newProduct.id, entityKind: "product" },
  ]);

  if (unitMappings && unitMappings.length > 0) {
    await tx.insert(productUnitMappings).values(
      unitMappings.map((mapping) => ({
        productId: newProduct.id,
        ...unitMappingColumns(mapping),
        source: mapping.source,
      })),
    );
  } else {
    const titleSize = proposeSizeFromTitle(newProduct.name);
    if (titleSize) {
      let consumable =
        ingredientId != null ||
        data.fdc_id != null ||
        data.labelNutrition != null ||
        data.kind === "consumable";
      if (!consumable && data.kind !== "durable" && categoryId != null) {
        const { rows } = await unwrapDb(tx).execute<{ matches: boolean }>(
          sql`SELECT coalesce(${categoryFeatureInSql(sql`${categoryId}::uuid`, [
            "food",
            "tool-consumables",
            "supplies",
            "planting",
          ])}, false) AS matches`,
        );
        consumable = Boolean(rows[0]?.matches);
      }
      if (consumable) {
        await tx.insert(productUnitMappings).values({
          productId: newProduct.id,
          ...unitMappingColumns({
            a: { value: 1, unit: "each" },
            b: titleSize.amount,
          }),
          source: `title: ${JSON.stringify(titleSize.token)}`,
        });
      }
    }
  }

  if (desiredExternalIds.length > 0) {
    const normalizedIds = desiredExternalIds.map((eid) => ({
      eid,
      source: eid.source.trim().toLowerCase(),
    }));
    const sources = normalizedIds.map(({ source }) => source);
    await assertProductIdentifierIssuerSources(tx, sources);
    await ensureExternalSources(tx, sources);
    await tx.insert(entityExternalId).values(
      normalizedIds.map(({ eid, source }) => ({
        entityId: newProduct.id,
        entityKind: "product" as const,
        source,
        kind: eid.kind,
        externalId: eid.externalId,
        url: storedExternalIdUrl(eid),
        isPrimary: eid.isPrimary ?? true,
      })),
    );
  }

  const hasIdentitySignal =
    desiredExternalIds.length > 0 ||
    (newProduct.aliases?.length ?? 0) > 0 ||
    Boolean(
      newProduct.model ||
      newProduct.size ||
      newProduct.color ||
      newProduct.brandId,
    );
  if (hasIdentitySignal) {
    if (actor.agentId !== "catalog:shopify")
      await requestCatalogLookup(
        databaseForTransaction(tx),
        newProduct.id,
        "created",
      );
    await reconsiderRetainedImportProductsForProductsAfterCommit(tx, actor, [
      newProduct.id,
    ]);
    await convergeOpenPhotoProposalsForProductsAfterCommit(tx, [newProduct.id]);
  }

  if (pendingImageIds && pendingImageIds.length > 0) {
    // `pendingImageIds` are public `IMG-` codes; both the join-table write
    // and the read-back below key on `Image.id`, so resolve once and use
    // the uuids for both.
    const resolvedImageIds = await resolveAllPresent(
      tx,
      "image",
      pendingImageIds,
    );

    await associateUploadedImages(
      tx,
      galleryBinding("product"),
      newProduct.id,
      resolvedImageIds,
    );
  }
  if (pendingImagePurposes) {
    await applyProductImagePurposes(
      tx,
      newProduct.id,
      Object.keys(pendingImagePurposes),
      pendingImagePurposes,
    );
  }

  await logAuditEntry(tx, actor, {
    entityKind: "product",
    entityId: newProduct.id,
    action: "create",
    ...(proof.kind === "order" && newProduct.notes
      ? { changes: { notes: { from: null, to: newProduct.notes } } }
      : {}),
  });
  return newProduct;
}

async function insertProductRecord<TOutput>(
  db: Database,
  data: InsertProductData,
  actor: ActorContext,
  reads: ProductCreateReads = defaultProductCreateReads,
  readOutput?: (
    tx: DrizzleTransaction,
    row: typeof product.$inferSelect,
  ) => Promise<TOutput>,
  kind: "manual" | "scan" = "manual",
): Promise<{ output: RawProductOutput | TOutput; entityId: ProductId }> {
  // Read inside the transaction so a failed reread rolls back the create.
  try {
    return await withTransaction(db, async (tx) => {
      const row = await createProvenProduct(tx, data, { kind }, actor);
      return {
        output: readOutput
          ? await readOutput(tx, row)
          : await reads.readWrittenProduct(tx, row.id),
        entityId: row.id,
      };
    });
  } catch (error) {
    if (kind === "manual") {
      await throwIfDuplicateProduct(
        db,
        {
          name: data.name,
          brandId: data.brandId ?? null,
          size: data.size,
          attributes: data.attributes,
          upc: resolvePrimaryProductCodeInput(data.barcode) ?? undefined,
        },
        error,
      );
    }
    throw error;
  }
}

export const createProduct = async (
  db: Database,
  data: ProductRepoCreateInput,
  actor: ActorContext,
  reads?: ProductCreateReads,
): Promise<RawProductOutput> =>
  (await createProductRecord(db, data, actor, reads)).output;

/** `createProduct` with the inserted row's id, so a caller never re-resolves the code it just minted. */
export function createProductRecord(
  db: Database,
  data: ProductRepoCreateInput,
  actor: ActorContext,
  reads?: ProductCreateReads,
): Promise<{ output: RawProductOutput; entityId: ProductId }>;
export function createProductRecord<TOutput>(
  db: Database,
  data: ProductRepoCreateInput,
  actor: ActorContext,
  reads: ProductCreateReads | undefined,
  readOutput: (
    tx: DrizzleTransaction,
    row: typeof product.$inferSelect,
  ) => Promise<TOutput>,
): Promise<{ output: TOutput; entityId: ProductId }>;
export async function createProductRecord<TOutput>(
  db: Database,
  data: ProductRepoCreateInput,
  actor: ActorContext,
  reads: ProductCreateReads = defaultProductCreateReads,
  readOutput?: (
    tx: DrizzleTransaction,
    row: typeof product.$inferSelect,
  ) => Promise<TOutput>,
): Promise<{ output: RawProductOutput | TOutput; entityId: ProductId }> {
  return insertProductRecord(db, data, actor, reads, readOutput);
}

/** The entity kernel resolves text-collection patches before a repository sees them. */
const resolvedTextCollection = (
  field: string,
  value: string[] | ValueCollectionPatch | undefined,
): string[] | undefined => {
  if (value === undefined || !isCollectionPatch(value)) return value;
  throw new Error(`Product ${field} patch reached the repository unresolved`);
};

const isExternalIdPatch = (
  value: ExternalIdInput[] | ExternalIdPatch,
): value is ExternalIdPatch => isCollectionPatch(value);

export const productAuditFields = [
  ...entityFieldModels.product.audit,
  "notes",
  "externalIds",
] as const;

/**
 * Facts photo review edits and a merge carries into blanks. Cubby never
 * suggests them, so `holdFieldsValues` records no assignment for them.
 */
const CLEARABLE_FACTS = [
  "model",
  "size",
  "sizeSystem",
  "color",
  "fit",
  "materialComposition",
  "careInstructions",
] as const;
type ClearableFact = (typeof CLEARABLE_FACTS)[number];

const isBlankFact = (value: unknown) =>
  value == null || (typeof value === "string" && !value.trim());

/**
 * Record an emptied fact as `none`, so a merge or photo import does not
 * refill it. A value entered later supersedes that `none`.
 */
async function recordFactClears(
  tx: DrizzleTransaction,
  actor: ActorContext,
  edits: readonly {
    id: ProductId;
    patch: Readonly<Record<string, unknown>>;
    facts: readonly ClearableFact[];
  }[],
) {
  const db = databaseForTransaction(tx);
  const entered = edits.flatMap(({ id, patch, facts }) =>
    facts.flatMap((field) =>
      isBlankFact(patch[field]) ? [] : [{ id, field }],
    ),
  );
  const held = await assignmentsInForceByRecord(
    db,
    "product",
    entered.map(({ id }) => id),
    [...new Set(entered.map(({ field }) => field))],
  );
  const decisions: DirectDecision[] = [];
  for (const { id, patch, facts } of edits) {
    const subject = recordScopeKey("product", id);
    // One batch can clear a fact and enter it again, so track its own clears.
    const inForce = held.get(id) ?? new Map();
    held.set(id, inForce);
    for (const field of facts) {
      const blank = isBlankFact(patch[field]);
      if (!blank && inForce.get(field)?.kind !== "none") continue;
      const entry = blank
        ? { kind: "none" as const, value: null }
        : { kind: "set" as const, value: z.string().parse(patch[field]) };
      inForce.set(field, entry);
      decisions.push({ channel: "assignment", subject, field, ...entry });
    }
  }
  await appendDecisions(db, actor, decisions);
}

/** What an identity or photo-relevant edit records and schedules, for one save or a whole batch. */
export async function followUpProductUpdates(
  tx: DrizzleTransaction,
  actor: ActorContext,
  edits: readonly {
    id: ProductId;
    patch: Readonly<Record<string, unknown>>;
    changed: boolean;
    /** Columns whose stored value this write changed. */
    changedFields: readonly string[];
    identifiersRequested?: boolean;
    addedExternalId?: boolean;
  }[],
) {
  await recordFactClears(
    tx,
    actor,
    edits.map(({ id, patch, changedFields }) => ({
      id,
      patch,
      facts: CLEARABLE_FACTS.filter((key) => changedFields.includes(key)),
    })),
  );
  const lookup = new Set<ProductId>();
  const reconsider = new Set<ProductId>();
  const converge = new Set<ProductId>();
  for (const {
    id,
    patch,
    changed,
    identifiersRequested,
    addedExternalId,
  } of edits) {
    const identity = [
      "name",
      "aliases",
      "brandId",
      "model",
      "sizeSystem",
      "size",
      "color",
      "fit",
    ].some((key) => patch[key] !== undefined);
    if (
      (identity || identifiersRequested) &&
      changed &&
      actor.agentId !== "catalog:shopify"
    )
      lookup.add(id);
    if (identity || addedExternalId) reconsider.add(id);
    // Open photo proposals pre-bound to a Product stage only the fields it
    // lacks, so any identity or missing-only field change re-stages them.
    if (
      identity ||
      identifiersRequested ||
      patch.materialComposition !== undefined ||
      patch.careInstructions !== undefined ||
      patch.categoryId !== undefined
    )
      converge.add(id);
  }
  if (lookup.size)
    await requestCatalogLookups(
      databaseForTransaction(tx),
      [...lookup],
      "identity:" + crypto.randomUUID(),
    );
  if (reconsider.size)
    await reconsiderRetainedImportProductsForProductsAfterCommit(tx, actor, [
      ...reconsider,
    ]);
  if (converge.size)
    await convergeOpenPhotoProposalsForProductsAfterCommit(tx, [...converge]);
}

/**
 * `detachedImageKeys` are R2 objects that `removeImageIds` reaped. They have no
 * rollback, so they ride out of the transaction rather than being dropped inside
 * it; `updateProductWithFood` drains them once the commit is real.
 */
export function updateProduct(
  db: Database,
  id: ProductId,
  data: ProductRepoUpdateData,
  actor: ActorContext,
): Promise<{ product: RawProductOutput; detachedImageKeys: string[] }>;
export function updateProduct<TOutput>(
  db: Database,
  id: ProductId,
  data: ProductRepoUpdateData,
  actor: ActorContext,
  readOutput: (
    tx: DrizzleTransaction,
    row: typeof product.$inferSelect,
  ) => Promise<TOutput>,
  options?: {
    /**
     * Skip per-row follow-ups during bulk maintenance batches. Only for writers
     * that fill blanks: an emptied fact would go unrecorded.
     */
    deferConvergence?: boolean;
    /** The caller owns an undo receipt for the resulting Product revision. */
    enqueueFieldFill?: boolean;
    ingredientLinkOnly?: boolean;
  },
): Promise<{ product: TOutput; detachedImageKeys: string[] }>;
export async function updateProduct<TOutput>(
  db: Database,
  id: ProductId,
  data: ProductRepoUpdateData,
  actor: ActorContext,
  readOutput?: (
    tx: DrizzleTransaction,
    row: typeof product.$inferSelect,
  ) => Promise<TOutput>,
  options?: {
    deferConvergence?: boolean;
    enqueueFieldFill?: boolean;
    ingredientLinkOnly?: boolean;
  },
): Promise<{
  product: RawProductOutput | TOutput;
  detachedImageKeys: string[];
}> {
  const {
    ingredientId,
    unitMappings,
    externalIds: externalIdsInput,
    pendingImageIds,
    pendingImagePurposes,
    removeImageIds,
    imageOrder,
    ...productData
  } = data;
  // `externalIds` is a full replacement or a patch list (collection patching).
  const { externalIdPatchItems, externalIds } =
    externalIdsInput !== undefined && isExternalIdPatch(externalIdsInput)
      ? { externalIdPatchItems: externalIdsInput }
      : { externalIds: externalIdsInput };

  const classificationRequested =
    externalIdsInput !== undefined ||
    data.barcode !== undefined ||
    data.categoryId !== undefined ||
    ingredientId !== undefined ||
    data.fdc_id !== undefined;
  let detachedImageKeys: string[] = [];

  // The identity this update lands on, captured inside the transaction for the
  // duplicate handler outside it — a rename collides on the SAME indexes a
  // create does, and used to surface as the generic "a product with that name,
  // brandName already exists" with no way to tell which product that was.
  let effectiveIdentity: {
    name: string;
    brandId: VendorId | null;
    size: string | null;
    attributes: ProductAttributes;
    upc?: string | null;
  } | null = null;

  const prepareUpdate = (
    beforeProduct: typeof product.$inferSelect,
    resolvedBrandId: VendorId | null | undefined,
  ) => {
    if (unitMappings !== undefined) assertNoCanonicalPriceMapping(unitMappings);
    const { barcode, aliases, tags, ...columnData } = productData;
    const incomingGtin = resolvePrimaryProductCodeInput(barcode);
    const desiredExternalIds =
      externalIds === undefined
        ? undefined
        : incomingGtin === undefined
          ? externalIds
          : foldGtinIntoExternalIds(externalIds, incomingGtin);
    effectiveIdentity = {
      name: columnData.name ?? beforeProduct.name,
      brandId:
        resolvedBrandId === undefined ? beforeProduct.brandId : resolvedBrandId,
      size:
        columnData.size === undefined ? beforeProduct.size : columnData.size,
      attributes: columnData.attributes ?? beforeProduct.attributes,
      upc: incomingGtin ?? undefined,
    };
    const updateData: Partial<typeof product.$inferInsert> = {
      ...columnData,
      brandId: resolvedBrandId,
      aliases: resolvedTextCollection("aliases", aliases),
      tags: resolvedTextCollection("tags", tags),
    };
    if (
      columnData.colorFamily !== undefined ||
      columnData.secondaryColorFamily !== undefined
    )
      assertDistinctGarmentColors(
        columnData.colorFamily === undefined
          ? beforeProduct.colorFamily
          : columnData.colorFamily,
        columnData.secondaryColorFamily === undefined
          ? beforeProduct.secondaryColorFamily
          : columnData.secondaryColorFamily,
      );
    // An own shade belongs to the family it was given with.
    if (
      columnData.colorFamily !== undefined &&
      columnData.colorSwatchHex === undefined &&
      columnData.colorFamily !== beforeProduct.colorFamily
    )
      updateData.colorSwatchHex = null;
    if (ingredientId !== undefined) updateData.ingredientId = ingredientId;
    return { desiredExternalIds, incomingGtin, updateData };
  };

  const syncUpdatedIdentifiers = async (
    tx: DrizzleTransaction,
    incomingGtin: string | null | undefined,
    desiredExternalIds: ReturnType<typeof prepareUpdate>["desiredExternalIds"],
  ) => {
    if (desiredExternalIds !== undefined) {
      await assertExternalIdsAvailable(tx, desiredExternalIds, id);
      await syncProductExternalIds(tx, id, desiredExternalIds);
      return;
    }
    if (externalIdPatchItems !== undefined)
      await applyProductExternalIdPatch(tx, id, externalIdPatchItems);
    if (incomingGtin !== undefined)
      await applyPrimaryBarcode(tx, id, incomingGtin);
  };

  // Resolve the requested Brand before locking: an unknown code refuses
  // without waiting, and the live Brand joins the lock scope.
  const requestedBrandId =
    productData.brandId == null
      ? null
      : await resolveOrThrow(db, "vendor", productData.brandId);
  try {
    const updatedProduct = await withTransaction(db, async (tx) => {
      // The money scope comes before every record lock. A Vendor or Product
      // merge holds `cubby:money` exclusively, so it never interleaves with
      // this shared hold; concurrent edits wait only on the same Product.
      await acquireMoneyScope(tx, [
        `product:${id}`,
        ...(requestedBrandId ? [`vendor:${requestedBrandId}`] : []),
      ]);
      // Vendor merge locks identities before their Products. Match that order
      // even when an edit resubmits the Product's current Brand.
      const resolvedBrandId =
        productData.brandId === undefined
          ? undefined
          : await resolveProductBrand(tx, productData.brandId);
      // If a concurrent Vendor merge redirected the Brand between the pre-lock
      // lookup and lock acquisition, refuse with a retryable lock-busy error
      // rather than proceeding without holding `vendor:${resolvedBrandId}`.
      if (resolvedBrandId && resolvedBrandId !== requestedBrandId)
        throw createAppError(
          "DATABASE_WRITE_BUSY",
          "Brand changed concurrently during product update; retry the write.",
        );
      const live = await lockProductIdentifierParents(
        tx,
        [{ entityId: id, entityKind: "product" }],
        { allowMissing: true },
      );
      if (!live)
        throw createAppError("PRODUCT_NOT_FOUND", `Product ${id} not found`);
      const [beforeProduct] = await tx
        .select()
        .from(product)
        .where(and(eq(product.id, id), notDeleted(product)))
        .limit(1);

      if (!beforeProduct) {
        throw createAppError("PRODUCT_NOT_FOUND", `Product ${id} not found`);
      }
      if (
        options?.ingredientLinkOnly &&
        beforeProduct.ingredientId !== null &&
        beforeProduct.ingredientId !== ingredientId
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "This Product is already linked to a different ingredient.",
        );

      const identifiersRequested =
        externalIdsInput !== undefined || data.barcode !== undefined;
      const beforeExternalIds =
        readOutput && !classificationRequested
          ? []
          : await liveProductExternalIds(tx, [id]);

      const { desiredExternalIds, incomingGtin, updateData } = prepareUpdate(
        beforeProduct,
        resolvedBrandId,
      );
      if (identifiersRequested)
        await syncUpdatedIdentifiers(tx, incomingGtin, desiredExternalIds);
      const resultingExternalIds = identifiersRequested
        ? await liveProductExternalIds(tx, [id])
        : beforeExternalIds;
      if (classificationRequested && data.categoryId === undefined) {
        const feature = impliedProductFeature({
          fdc_id:
            updateData.fdc_id === undefined
              ? beforeProduct.fdc_id
              : updateData.fdc_id,
          ingredientId:
            updateData.ingredientId === undefined
              ? beforeProduct.ingredientId
              : updateData.ingredientId,
          hasIsbn: externalIdsContainIsbn(resultingExternalIds),
        });
        if (feature !== null)
          updateData.categoryId = await resolveProductCategory(
            tx,
            beforeProduct.categoryId,
            feature,
          );
      }

      // A caller that only touches a child table — unitMappings, externalIds,
      // pendingImageIds/removeImageIds/imageOrder — leaves no `product` column
      // to set (they're all destructured out of `productData` above). Drizzle's
      // own `.set()` filters out `undefined`-valued entries (mapUpdateSet)
      // before checking for emptiness, so a caller-layer spread that always
      // stamps `growsPlantId: undefined` onto every update (see
      // `updateProductWithFood`) still counts as "nothing to set" here — match
      // that same filter, or `.update(product).set({})` throws "No values to
      // set" rather than no-op-ing. Skip the column update entirely and reuse
      // the row this same transaction already read; nothing else can have
      // changed it since.
      const fields = holdFieldsValues("product", updateData);
      const hasScalarChanges = Object.values(fields.values).some(
        (value) => value !== undefined,
      );
      const updated = hasScalarChanges
        ? await updateLiveAndReturn(tx, product, fields.values, id)
        : beforeProduct;
      await fields.settle(tx, actor, updated, beforeProduct, undefined, {
        enqueueFill: options?.enqueueFieldFill,
      });
      if (updated.categoryId !== beforeProduct.categoryId)
        await validateLiveInheritedPolicies(tx, { kind: "product", ids: [id] });

      // Conversion coverage and inventory valuation are invalidated only after
      // mappings land; both are projections of the resulting conversion graph.
      if (unitMappings !== undefined)
        await syncProductUnitMappings(tx, id, unitMappings);
      const admittedCategoryId = classificationRequested
        ? await assertProductCategoryChange(tx, id, updated.categoryId)
        : updated.categoryId;
      if (admittedCategoryId !== updated.categoryId)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Product classification conflicts with its identity evidence.",
        );
      const galleryRequested = [
        pendingImageIds,
        pendingImagePurposes,
        removeImageIds,
        imageOrder,
      ].some((value) => value !== undefined);
      const beforeGallery = galleryRequested
        ? await productGallerySnapshot(tx, id)
        : [];
      detachedImageKeys = await syncProductImages(
        tx,
        id,
        pendingImageIds,
        pendingImagePurposes,
        removeImageIds,
        imageOrder,
      );
      // Fetch associated images only when gallery intent needs before/after
      // comparison; default output reads via readWrittenProduct.
      const productImages = galleryRequested
        ? await liveProductAttachments(tx, [updated.id])
        : [];

      const currentExternalIdRows = resultingExternalIds;

      const scalarChanges = computeChanges(
        { ...beforeProduct, externalIds: beforeExternalIds },
        { ...updated, externalIds: currentExternalIdRows },
        [...productAuditFields],
      );
      const gallery = galleryRequested
        ? productGalleryIntent(beforeGallery, productImages)
        : null;
      const galleryChanged =
        gallery && !isEqual(gallery.imageOrder.from, gallery.imageOrder.to);
      if (galleryChanged) await enqueueFieldFillAfterCommit(tx, "product", id);
      const changes = gallery
        ? { ...scalarChanges, ...gallery }
        : scalarChanges;

      if (changes) {
        await logAuditEntry(tx, actor, {
          entityKind: "product",
          entityId: updated.id,
          action: "update",
          changes,
        });
      }

      if (!options?.deferConvergence) {
        const beforeIds = new Set(
          beforeExternalIds.map(
            ({ kind, source, externalId }) =>
              `${kind}\0${source}\0${externalId}`,
          ),
        );
        const addedExternalId =
          identifiersRequested &&
          currentExternalIdRows.some(
            ({ kind, source, externalId }) =>
              !beforeIds.has(`${kind}\0${source}\0${externalId}`),
          );
        await followUpProductUpdates(tx, actor, [
          {
            id: updated.id,
            patch: data,
            changed: !!changes,
            changedFields: CLEARABLE_FACTS.filter(
              (key) =>
                updated[key] !== beforeProduct[key] &&
                !(isBlankFact(updated[key]) && isBlankFact(beforeProduct[key])),
            ),
            identifiersRequested,
            addedExternalId,
          },
        ]);
      }
      await recordChange(tx, { kind: "source", categories: ["product"] });

      if (readOutput) return readOutput(tx, updated);
      return readWrittenProduct(tx, updated.id);
    });
    return { product: updatedProduct, detachedImageKeys };
  } catch (error) {
    // Safe on a clean connection: withTransaction has already rolled back, so
    // the lookup inside runs its own statements rather than inheriting a
    // poisoned transaction (same reasoning as createProduct's handler).
    if (effectiveIdentity) {
      await throwIfDuplicateProduct(db, effectiveIdentity, error);
    }
    throw error;
  }
}

type ExternalIdRow = typeof entityExternalId.$inferSelect;
type ExternalIdPatchItem = ExternalIdPatch[number];

/** Source slugs lowercase; barcodes in their one canonical GTIN-14 form. */
const normalizedExternalIdPatch = (patch: ExternalIdPatch) =>
  patch.map((item) => ({
    ...item,
    key: {
      ...item.key,
      source: item.key.source.trim().toLowerCase(),
      externalId:
        item.key.kind === GTIN_KIND
          ? requireCanonicalGtin(item.key.externalId)
          : item.key.externalId,
    },
  }));

const liveExternalIdRow = (
  rows: readonly ExternalIdRow[],
  key: ExternalIdPatchItem["key"],
) =>
  rows.find(
    (row) =>
      row.source === key.source &&
      row.kind === key.kind &&
      row.externalId === key.externalId,
  );

/** Every remove/replace names a live identifier holding what `expect` says. */
const assertExternalIdPatchPreconditions = (
  rows: readonly ExternalIdRow[],
  items: readonly ExternalIdPatchItem[],
) => {
  for (const item of items) {
    if (item.op === "add") continue;
    const { source, kind, externalId } = item.key;
    const row = liveExternalIdRow(rows, item.key);
    const inSlot = rows.filter(
      (candidate) => candidate.source === source && candidate.kind === kind,
    );
    if (!row)
      throw createAppError(
        "PRODUCT_EXTERNAL_ID_PRECONDITION_FAILED",
        inSlot.length > 0
          ? `Product external ID ${source}/${kind} holds ${inSlot
              .map((candidate) => candidate.externalId)
              .join(", ")}, not the expected ${externalId}.`
          : `Product has no live external ID in slot ${source}/${kind}.`,
      );
    const expected = item.expect;
    const primaryDiffers =
      expected?.isPrimary !== undefined && expected.isPrimary !== row.isPrimary;
    const urlDiffers =
      expected?.url !== undefined && (expected.url ?? null) !== row.url;
    if (primaryDiffers || urlDiffers)
      throw createAppError(
        "PRODUCT_EXTERNAL_ID_PRECONDITION_FAILED",
        `Product external ID ${source}/${kind}/${externalId} is ${row.isPrimary ? "primary" : "secondary"} with url ${row.url ?? "none"}, not the expected ${JSON.stringify(expected)}.`,
      );
  }
};

// Demote BEFORE promoting or inserting: the one-primary partial unique is a
// plain non-deferrable index, so two primaries may never coexist.
const demoteSlotPrimary = (
  tx: DrizzleTransaction,
  id: ProductId,
  source: string,
  kind: ExternalIdKind,
) =>
  tx
    .update(entityExternalId)
    .set({ isPrimary: false, updatedAt: new Date() })
    .where(
      and(
        eq(entityExternalId.entityId, id),
        eq(entityExternalId.source, source),
        eq(entityExternalId.kind, kind),
        eq(entityExternalId.isPrimary, true),
        notDeleted(entityExternalId),
      ),
    );

/** `replace`: change a live identifier's url and/or primary flag in place. */
const replaceExternalIdAttributes = async (
  tx: DrizzleTransaction,
  id: ProductId,
  row: ExternalIdRow,
  item: Extract<ExternalIdPatchItem, { op: "replace" }>,
) => {
  if (item.value.isPrimary === true && !row.isPrimary)
    await demoteSlotPrimary(tx, id, item.key.source, item.key.kind);
  await tx
    .update(entityExternalId)
    .set({
      isPrimary: item.value.isPrimary,
      url:
        item.value.url === undefined
          ? row.url
          : storedExternalIdUrl({ ...item.key, url: item.value.url }),
      updatedAt: new Date(),
    })
    .where(eq(entityExternalId.id, row.id));
};

/** Add learns one identity; only explicit primary intent changes another row's role. */
const addExternalIdToSlot = async (
  tx: DrizzleTransaction,
  id: ProductId,
  item: Extract<ExternalIdPatchItem, { op: "add" }>,
) => {
  const { source, kind, externalId } = item.key;
  const slotRows = await tx
    .select()
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityId, id),
        eq(entityExternalId.source, source),
        eq(entityExternalId.kind, kind),
        notDeleted(entityExternalId),
      ),
    );
  const sameValue = slotRows.find((row) => row.externalId === externalId);
  const isPrimary =
    item.value?.isPrimary ??
    sameValue?.isPrimary ??
    !slotRows.some((row) => row.isPrimary);
  const url =
    item.value?.url === undefined
      ? (sameValue?.url ?? null)
      : storedExternalIdUrl({ ...item.key, url: item.value.url });
  if (sameValue && sameValue.isPrimary === isPrimary && sameValue.url === url)
    return;
  if (isPrimary && !sameValue?.isPrimary)
    await demoteSlotPrimary(tx, id, source, kind);
  if (sameValue) {
    await tx
      .update(entityExternalId)
      .set({ url, isPrimary, updatedAt: new Date() })
      .where(eq(entityExternalId.id, sameValue.id));
  } else {
    await tx.insert(entityExternalId).values({
      entityId: id,
      entityKind: "product",
      source,
      kind,
      externalId,
      url,
      isPrimary,
    });
  }
};

/**
 * The Product repository's `externalIds` collection hook: applies
 * `entity.update` patch items (`externalIdPatch`) inside the update's
 * transaction. Every remove/replace precondition is checked against the live
 * rows before any row changes; global uniqueness is checked before any add.
 * The one-primary-per-slot repair (`ensureSlotPrimaries`) runs last, so
 * removing or demoting a primary promotes the slot's oldest survivor.
 */
const applyProductExternalIdPatch = async (
  tx: DrizzleTransaction,
  id: ProductId,
  patch: ExternalIdPatch,
): Promise<void> => {
  const items = normalizedExternalIdPatch(patch);
  const before = await liveProductExternalIds(tx, [id]);
  assertExternalIdPatchPreconditions(before, items);
  const adds = items.flatMap((item) => (item.op === "add" ? [item] : []));
  const addSources = adds.map((item) => item.key.source);
  await assertExternalIdsAvailable(
    tx,
    adds.map((item) => item.key),
    id,
  );
  await assertProductIdentifierIssuerSources(tx, addSources);
  await ensureExternalSources(tx, addSources);

  for (const item of items) {
    if (item.op !== "remove") continue;
    await tx
      .update(entityExternalId)
      .set({ deletedAt: new Date() })
      .where(eq(entityExternalId.id, liveExternalIdRow(before, item.key)!.id));
  }
  for (const item of items) {
    if (item.op !== "replace") continue;
    await replaceExternalIdAttributes(
      tx,
      id,
      liveExternalIdRow(before, item.key)!,
      item,
    );
  }
  for (const item of adds) await addExternalIdToSlot(tx, id, item);
  // Restore the one-primary-per-slot invariant after every write. See
  // `ensureSlotPrimaries` for why this is a repair keyed on live state rather
  // than promotion logic inside the loops.
  await ensureSlotPrimaries(
    tx,
    id,
    items.map((item) => item.key),
  );
};

/** The entry shortcut uses the same atomic collection mutation as explicit edits. */
const applyPrimaryBarcode = async (
  tx: DrizzleTransaction,
  id: ProductId,
  value: string | null,
) => {
  const primary =
    value === null
      ? (
          await tx
            .select({ externalId: entityExternalId.externalId })
            .from(entityExternalId)
            .where(
              and(
                eq(entityExternalId.entityId, id),
                eq(entityExternalId.source, GTIN_SOURCE),
                eq(entityExternalId.kind, GTIN_KIND),
                eq(entityExternalId.isPrimary, true),
                notDeleted(entityExternalId),
              ),
            )
            .limit(1)
        )[0]
      : undefined;
  const patch: ExternalIdPatch =
    value !== null
      ? [
          {
            op: "add",
            key: { source: GTIN_SOURCE, kind: GTIN_KIND, externalId: value },
            value: { isPrimary: true },
          },
        ]
      : primary
        ? [
            {
              op: "remove",
              key: {
                source: GTIN_SOURCE,
                kind: GTIN_KIND,
                externalId: primary.externalId,
              },
            },
          ]
        : [];
  if (patch.length) await applyProductExternalIdPatch(tx, id, patch);
};

interface QuickCreateProductInput {
  name: string;
  brandId?: import("@cubby/schemas/identifiers").VendorShortcode | null;
  barcode?: string | null;
  expectedQuantity?: number | null;
  model?: string | null;
  fdc_id?: number | null;
  ingredientId?: IngredientId | null;
  /** What it is offered for. Saved as a Price, never on the Product. */
  offer?: { price: number; estimated: boolean; note: string } | null;
  categoryId?: ProductCategoryId | null;
  shortcode?: string; // Optional shortcode from import (preserves sheet shortcodes)
  createdAt?: Date;
  updatedAt?: Date;
}

export const quickCreateProduct = async (
  db: Database,
  data: QuickCreateProductInput,
  actor: ActorContext,
): Promise<RawProductOutput> =>
  (await quickCreateProductRecord(db, data, actor)).output;

/** `quickCreateProduct` with the inserted row's id, so a caller never re-resolves the code it just minted. */
export const quickCreateProductRecord = async (
  db: Database,
  data: QuickCreateProductInput,
  actor: ActorContext,
): Promise<{ output: RawProductOutput; entityId: ProductId }> => {
  const { offer } = data;
  if (offer)
    return repositoryTransactionDatabase(db, async (tx) => {
      const created = await quickCreateProductRecord(
        tx,
        { ...data, offer: null },
        actor,
      );
      await recordOffer(tx, created.output.id, offer, actor);
      return created;
    });
  return insertProductRecord(
    db,
    {
      name: data.name,
      brandId: data.brandId ?? null,
      barcode: data.barcode,
      fdc_id: data.fdc_id ?? null,
      model: data.model ?? null,
      expectedQuantity: data.expectedQuantity ?? null,
      ingredientId: data.ingredientId ?? null,
      categoryId: data.categoryId ?? null,
      ...(data.shortcode ? { shortcode: data.shortcode } : {}),
      ...(data.createdAt ? { createdAt: data.createdAt } : {}),
      ...(data.updatedAt ? { updatedAt: data.updatedAt } : {}),
    },
    actor,
    defaultProductCreateReads,
    undefined,
    "scan",
  );
};

/** Barcode medians can land on half a cent; a Price holds whole cents. */
export const recordOffer = (
  db: Database,
  productId: RawProductOutput["id"],
  { price, ...offer }: NonNullable<QuickCreateProductInput["offer"]>,
  actor: ActorContext,
) => {
  if (!Number.isFinite(price) || price < 0)
    throw new RangeError("Offer price must be a non-negative finite number.");
  return recordPrice(
    db,
    {
      ...offer,
      productId,
      vendorId: null,
      sourceUrl: null,
      seenOn: householdLocalDate(),
      price: round2(price),
      amount: { value: 1, unit: "each" },
    },
    actor,
  );
};

/**
 * Per-retaining-edge dependent fetch for {@link deleteProducts}, keyed off
 * `ProductRetainingEdgeKey` (derived from {@link PRODUCT_EDGE_ROLES}, see
 * `./edge-roles`). `Record` over that type requires an entry for every
 * acquisition/history edge, so adding one to `PRODUCT_EDGE_ROLES` is a
 * compile error here until it's wired up — the same completeness guarantee
 * `DECLARED_EDGE_DELETE_POLICIES.image` gives `deleteImages` in `repo/image.ts`, extended to a
 * shape (a `.query.<table>.findMany` call) a flat disposition string can't
 * express, since each acquisition edge lives on a different table.
 */
type ProductDependentFetcher = (
  tx: DrizzleClient | DrizzleTransaction,
  ids: ProductId[],
) => Promise<Array<{ productId: ProductId | null }>>;

type ProductBlockingEdgeKey = {
  [
    K in ProductRetainingEdgeKey
  ]: (typeof DECLARED_EDGE_DELETE_POLICIES.product)[K]["effect"] extends "block"
    ? K
    : never;
}[ProductRetainingEdgeKey];

/** Live links of `kind` whose given endpoint column is one of the products. */
const liveLinksByEndpoint =
  (
    kind: EntityLinkKind,
    column: typeof entityLink.toEntityId,
  ): ProductDependentFetcher =>
  async (tx, ids) =>
    (
      await tx
        .select({ productId: column })
        .from(entityLink)
        .where(and(inArray(column, ids), liveLinks(kind)))
    ).map((row) => ({ productId: parseEntityId("product", row.productId) }));

const liveColumnDependents = <TTable extends PgTable>(
  table: TTable,
  column: Parameters<typeof inArray>[0],
  liveOnly = true,
): ProductDependentFetcher => {
  const predicate = liveOnly
    ? (ids: ProductId[]) => and(inArray(column, ids), notDeleted(table))
    : (ids: ProductId[]) => inArray(column, ids);
  return async (tx, ids) =>
    (
      await tx
        .select({ productId: sql<ProductId | null>`${column}` })
        .from(table)
        .where(predicate(ids))
    ).flatMap((row) =>
      row.productId
        ? [{ productId: parseEntityId("product", row.productId) }]
        : [],
    );
};

const PRODUCT_RETAINING_DEPENDENTS = {
  "ProductFit.productId": liveColumnDependents(
    productFit,
    productFit.productId,
  ),
  "ProductUse.productId": liveColumnDependents(
    productUse,
    productUse.productId,
  ),
  "ImportSourceProduct.productId": async (tx, ids) => {
    const retained = await tx.execute<{ productId: string }>(sql`
      SELECT DISTINCT original."productId" FROM ${originalProductReferencesSql} original
      WHERE original."productId" = ANY(${uuidArrayParam(ids)})`);
    return retained.rows.map((row) => ({
      productId: parseEntityId("product", row.productId),
    }));
  },
  "Planting.sourceProductId": liveColumnDependents(
    planting,
    planting.sourceProductId,
  ),
  "InventoryEntry.productId": liveColumnDependents(
    inventoryEntry,
    inventoryEntry.productId,
  ),
  "Expense.productId": liveColumnDependents(expense, expense.productId),
  "Task.subjectProductId": liveColumnDependents(task, task.subjectProductId),
  "EntityLink[inventorySetProduct].to": liveLinksByEndpoint(
    "inventorySetProduct",
    entityLink.toEntityId,
  ),
  "EntityLink[projectTool].to": liveLinksByEndpoint(
    "projectTool",
    entityLink.toEntityId,
  ),
  "EntityLink[purchaseProduct].to": liveLinksByEndpoint(
    "purchaseProduct",
    entityLink.toEntityId,
  ),
  "MealFoodEntry.productId": liveColumnDependents(
    mealFoodEntry,
    mealFoodEntry.productId,
  ),
  "Location.productId": liveColumnDependents(location, location.productId),
  "Cookbook.productId": liveColumnDependents(cookbook, cookbook.productId),
  "EntityLink[productComponent].to": liveLinksByEndpoint(
    "productComponent",
    entityLink.toEntityId,
  ),
  "ProductExperience.productId": liveColumnDependents(
    productExperience,
    productExperience.productId,
  ),
} satisfies Record<ProductBlockingEdgeKey, ProductDependentFetcher>;

/**
 * Each block edge's guard is its retaining-dependent fetcher (see
 * `./edge-roles`): some count liveness through a second table, so the FK
 * column alone is not the rule. The decision still keys off the delete
 * policy's own `block` effect.
 */
export const refuseProductDeletion = async (
  tx: DrizzleTransaction,
  ids: ProductId[],
  edge: keyof typeof PRODUCT_RETAINING_DEPENDENTS,
): Promise<void> => {
  const disposition = DECLARED_EDGE_DELETE_POLICIES.product[edge];
  if (disposition.effect !== "block")
    throw new Error(`Not a blocking Product edge: ${edge}`);
  const fetch = PRODUCT_RETAINING_DEPENDENTS[edge];
  await assertNoDependents({
    offendingParentIds: (await fetch(tx, ids)).map((row) => row.productId),
    fetchNames: (failedIds) =>
      tx
        .select({ name: product.name })
        .from(product)
        .where(inArray(product.id, failedIds)),
    reason: disposition.reason,
    message: (count, names) =>
      `Cannot delete ${count} product(s): ${names} have ${disposition.label}. Remove them first.`,
  });
};

/**
 * Product deletes take uuids. Returns the R2 keys of images the cascade
 * reaped, for the caller to drop after this commit, and the ingredients whose
 * product roster changed.
 */
export const deleteProducts = (
  db: Database,
  ids: ProductId[],
  actor: ActorContext,
) =>
  withTransaction(db, async (tx) => {
    const ingredientIds = uniq(
      (
        await tx
          .select({ ingredientId: product.ingredientId })
          .from(product)
          .where(inArray(product.id, ids))
      ).flatMap((row) => row.ingredientId ?? []),
    );
    const removal = await deleteByPolicy(tx, {
      entity: "product",
      ids,
      actor,
      beforeDelete: async (tx, ids) => {
        await assertNoInventoryShelfRemindersForDeletion(tx, {
          kind: "product",
          ids,
        });
        await lockProductIdentifierParents(
          tx,
          ids.map((entityId) => ({ entityId, entityKind: "product" })),
        );
      },
    });
    return { ...removal, ingredientIds };
  });

export type ProductRepoCreateInput = Omit<
  ProductCreateInput,
  "ingredientId" | "growsPlantId" | "categoryId"
> & {
  ingredientId: IngredientId | null;
  growsPlantId?: PlantId | null;
  categoryId?: ProductCategoryId | null;
};

export type ProductRepoUpdateData = Omit<
  ProductUpdateInput["data"],
  "ingredientId" | "growsPlantId" | "categoryId"
> & {
  ingredientId?: IngredientId | null;
  growsPlantId?: PlantId | null;
  categoryId?: ProductCategoryId | null;
  /** Written only with the product's own color family, never by a client. */
  colorSwatchHex?: string | null;
};
