import type { ActorContext } from "@cubby/schemas/context";
import {
  type ProductCreateInput,
  type ProductUpdateInput,
} from "@cubby/schemas/entities/product";
/**
 * Product Orchestration Service
 *
 * Handles multi-step product workflows that go beyond simple CRUD:
 * - UPC cascade lookup (DB → USDA → UPC worker → create with defaults)
 * - Batch UPC image backfill
 *
 * Creates never wait for a catalog cover: they record a durable
 * `ProductCoverLookup` request in their own transaction and the
 * `product.cover-lookup` Pass fetches and publishes it later. Only the explicit
 * "apply UPC data" action still imports a cover inline.
 */
import { displayGtin } from "@cubby/schemas/external-id";
import {
  type IngredientId,
  type IngredientShortcode,
  type ProductId,
  type ProductShortcode,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { isDisplayableImageFile } from "@cubby/schemas/image";
import {
  EMPTY_MUTATION_SIDE_EFFECTS,
  type MutationSideEffects,
  mutationSideEffectsWithWarnings,
} from "@cubby/schemas/mutation-side-effects";
import { isServiceProductCategory } from "@cubby/schemas/product-category-fields";
import type {
  RawProductDetail,
  RawProductOutput,
} from "@cubby/schemas/product-raw-read";
import type { ScanAtLocationCode } from "@cubby/schemas/scan";
import { UNSPECIFIED_MANUFACTURER } from "@cubby/schemas/values/constants";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { round2 } from "@cubby/schemas/values/money";
import { isGtin } from "@cubby/schemas/values/upc";
import { uniq } from "es-toolkit";

import { importImageFromUPC } from "~/domains/image/server/repo/image-import";
import { findProductsWithNoImages } from "~/domains/product/server/repo/analytics";
import { findUnbarcodedBookByTitle } from "~/domains/product/server/repo/book-title-match";
import { requestProductCoverLookup } from "~/domains/product/server/repo/cover-lookup";
import {
  readProduct,
  quickCreateProductRecord,
  recordOffer,
  updateProduct,
} from "~/domains/product/server/repo/crud";
import { findProductByGtin } from "~/domains/product/server/repo/lookup";
import { loadEffectiveProductPricesById } from "~/domains/product/server/repo/pricing";
import { readCachedUpcLookups } from "~/domains/product/server/repo/upc-lookup-cache";
import {
  type ResolvedProductCode,
  resolveProductScan,
} from "~/domains/product/server/repo/write/scan-code";
import type { UpcLookupPort } from "~/domains/product/server/service/upc-lookup";
import { resolveProductBrandName } from "~/domains/vendor/server/repo/product-brand";
import { barcodeForLookup } from "~/lib/barcode";
import { isUnknownBrandName } from "~/lib/brand-name-utils";
import { wasm } from "~/lib/wasm";
import type { UsdaFoodLookupPort } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import type { RecipeCostingPort } from "~/server/entity-kernel/ports";
import { AppError, createAppError } from "~/server/errors/app-error";
import {
  isUniqueViolation,
  runWithConflictRecovery,
} from "~/server/errors/db-errors";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createLogger } from "~/server/observability/log";

import type {
  ProductWriteActions,
  ProductMutationSnapshot,
} from "./product-writes";

const log = createLogger("product-orchestration");

const isProductCodeConflict = (error: unknown) =>
  isUniqueViolation(error) ||
  (error instanceof AppError && error.reason === "PRODUCT_ALREADY_EXISTS");

interface ProductWriteServices<
  TOutput extends ProductMutationSnapshot = RawProductDetail,
> {
  db: Database;
  product: ProductWriteActions<TOutput>;
  recipeCosting: RecipeCostingPort;
}

type RawProductDetailWithSideEffects = RawProductDetail & {
  sideEffects: MutationSideEffects;
};

type UpcProductUpdate = Pick<ProductUpdateInput["data"], "brandId">;

/** A median of current offers, so it is an estimate with no one seller. */
const barcodeOffer = (price: number | null) =>
  price === null || !Number.isFinite(price) || price <= 0 || round2(price) <= 0
    ? null
    : {
        price,
        estimated: true,
        note: "Typical price from the barcode lookup.",
      };

const resolveIngredientEntityId = async (
  db: Database,
  shortcode: IngredientShortcode,
): Promise<IngredientId> => {
  const id = await resolveLiveShortcode(db, shortcode, "ingredient");
  if (!id) throw new Error(`Ingredient ${shortcode} could not be resolved`);
  return parseEntityId("ingredient", id);
};

/**
 * A scan create commits its Product and, when the provider named an image,
 * the cover request together; the image itself arrives in the background.
 */
const createWithCoverRequest = (
  db: Database,
  data: Parameters<typeof quickCreateProductRecord>[1],
  coverLookupCode: string | null,
  actor: ActorContext,
) =>
  repositoryTransactionDatabase(db, async (tx) => {
    const created = await quickCreateProductRecord(tx, data, actor);
    if (coverLookupCode)
      await requestProductCoverLookup(tx, created.entityId, coverLookupCode);
    return created;
  });

/**
 * The explicit "apply UPC data" cover photo is best-effort: the product write
 * has already succeeded, so a failed import becomes a caller-visible warning
 * (raw diagnostics, credential-scrubbed) instead of failing the write.
 */
async function importCoverPhoto(
  db: Database,
  upcLookupClient: UpcLookupPort,
  code: string,
  productId: ProductId,
  source: string,
): Promise<string[]> {
  try {
    await importImageFromUPC(db, upcLookupClient, code, productId);
    return [];
  } catch (error) {
    log.error(`[${source}] Image import failed`, { error });
    return [`Cover photo import for ${code} failed: ${getErrorMessage(error)}`];
  }
}

export const createProductWithSideEffects = (
  services: ProductWriteServices,
  input: ProductCreateInput,
  actor: ActorContext,
): Promise<{ output: RawProductDetailWithSideEffects; entityId: ProductId }> =>
  createProductWithReadSideEffects(services, input, actor);

export const updateProductWithSideEffects = (
  services: ProductWriteServices,
  id: ProductId,
  data: ProductUpdateInput["data"],
  actor: ActorContext,
): Promise<RawProductDetailWithSideEffects> =>
  updateProductWithReadSideEffects(services, id, data, actor);

export async function createProductWithReadSideEffects<
  TOutput extends ProductMutationSnapshot,
>(
  services: ProductWriteServices<TOutput>,
  input: ProductCreateInput,
  actor: ActorContext,
): Promise<{
  output: TOutput & { sideEffects: MutationSideEffects };
  entityId: ProductId;
}> {
  const { output: product, entityId } = await services.product.createProduct(
    input,
    actor,
  );

  if (input.barcode)
    await requestProductCoverLookup(
      services.db,
      entityId,
      barcodeForLookup(input.barcode),
    );

  const ingredientId = product.ingredient?.id;
  if (ingredientId) {
    await services.recipeCosting.recomputeForIngredient(
      await resolveIngredientEntityId(services.db, ingredientId),
      {
        source: "product.create",
        entity: { entityKind: "product", entityId },
      },
    );
  }

  return {
    output: { ...product, sideEffects: EMPTY_MUTATION_SIDE_EFFECTS },
    entityId,
  };
}

export async function updateProductWithReadSideEffects<
  TOutput extends ProductMutationSnapshot,
>(
  services: ProductWriteServices<TOutput>,
  id: ProductId,
  data: ProductUpdateInput["data"],
  actor: ActorContext,
): Promise<TOutput & { sideEffects: MutationSideEffects }> {
  const previous =
    data.ingredientId !== undefined
      ? await services.product.getProductMutationSnapshot(id)
      : null;
  const { output: result } = await services.product.updateProduct(
    id,
    data,
    actor,
  );

  const ingredientShortcodes = uniq(
    [previous?.ingredient?.id, result.ingredient?.id].filter(
      (ingredientId): ingredientId is NonNullable<typeof ingredientId> =>
        ingredientId != null,
    ),
  );
  if (ingredientShortcodes.length > 0) {
    await services.recipeCosting.recomputeForIngredients(
      await Promise.all(
        ingredientShortcodes.map((shortcode) =>
          resolveIngredientEntityId(services.db, shortcode),
        ),
      ),
      {
        source: "product.update",
        entity: { entityKind: "product", entityId: id },
      },
    );
  }

  return {
    ...result,
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  };
}

export async function applyUpcDataWithSideEffects(
  services: ProductWriteServices & { upcLookupClient: UpcLookupPort },
  input: { id: ProductId; upc: string },
  actor: ActorContext,
): Promise<RawProductDetailWithSideEffects> {
  const current = await services.product.getProductByID(input.id);
  const lookups = await readCachedUpcLookups(services.db, [input.upc], (upcs) =>
    services.upcLookupClient.lookupBatch(upcs),
  );
  const lookup = lookups.get(input.upc) ?? null;

  const data: UpcProductUpdate = {};
  const lookupManufacturer = lookup?.brand ?? lookup?.manufacturer ?? null;
  if (
    lookupManufacturer != null &&
    current.brandId === null &&
    !isUnknownBrandName(lookupManufacturer)
  ) {
    data.brandId = await resolveProductBrandName(
      services.db,
      lookupManufacturer,
    );
  }
  // Purchase history already beats a saved Price, and a Price the member saved
  // is better evidence than a barcode median, so this fills only a blank.
  // Services have no valuation price, so an advisory median never lands on them.
  let offer: ReturnType<typeof barcodeOffer> = null;
  if (
    lookup?.priceDollars != null &&
    !isServiceProductCategory(current.category)
  ) {
    // A pending display publication is not proof that purchase history has no
    // price. This write decision compares authoritative inputs instead.
    const prices = await loadEffectiveProductPricesById(services.db, [
      input.id,
    ]);
    if (prices.get(input.id) == null) offer = barcodeOffer(lookup.priceDollars);
  }

  if (Object.keys(data).length > 0) {
    await services.product.updateProduct(input.id, data, actor);
  }
  if (offer) await recordOffer(services.db, current.id, offer, actor);

  // PDF manuals share the images relation — a manual-only product still has
  // no displayable image and should get the UPC-lookup photo.
  const hasDisplayableImage = current.images.some(isDisplayableImageFile);
  const warnings =
    !hasDisplayableImage && lookup?.imageUrl
      ? await importCoverPhoto(
          services.db,
          services.upcLookupClient,
          input.upc,
          input.id,
          "product.applyUpcData",
        )
      : [];

  const result = await services.product.getProductByID(input.id);
  const ingredientId = result.ingredient?.id;
  if (offer && ingredientId) {
    await services.recipeCosting.recomputeForIngredient(
      await resolveIngredientEntityId(services.db, ingredientId),
      {
        source: "product.applyUpcData",
        entity: { entityKind: "product", entityId: input.id },
      },
    );
  }
  return {
    ...result,
    sideEffects: mutationSideEffectsWithWarnings(warnings),
  };
}

/**
 * The result of a UPC find-or-create. `created` distinguishes a brand-new
 * product from a match against an existing one — the scan UI uses it to prompt
 * "link an ingredient?" only for genuinely-new products (a new UPC product
 * lands with no ingredient link / mappings, invisible to recipe costing).
 */
export interface FindOrCreateByUPCResult {
  product: RawProductOutput;
  created: boolean;
  sideEffects: MutationSideEffects;
}

const matched = (product: RawProductOutput): FindOrCreateByUPCResult => ({
  product,
  created: false,
  sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
});

/**
 * The identity a USDA food would give a product created from this barcode.
 * Shared with {@link lookupUPC} so the read-only answer is exactly what a
 * create would have written, rather than a second opinion that can drift.
 */
const usdaIdentity = (food: NonNullable<UsdaFoodByUpc>) => ({
  name: food.foodInfo.description,
  brandName:
    food.brandedFoodInfo?.brand_name?.trim() ||
    food.brandedFoodInfo?.brand_owner?.trim() ||
    UNSPECIFIED_MANUFACTURER,
});

const externalIdentity = (hit: UPCLookupHit) => ({
  name: hit.name,
  brandName:
    hit.brand?.trim() || hit.manufacturer?.trim() || UNSPECIFIED_MANUFACTURER,
  price: hit.priceDollars ?? null,
});

type UsdaFoodByUpc = Awaited<ReturnType<UsdaFoodLookupPort["findFood"]>>;
type UPCLookupHit = NonNullable<Awaited<ReturnType<UpcLookupPort["lookup"]>>>;

export interface LookupUPCResult {
  upc: string;
  localProduct: RawProductOutput | null;
  usdaFood: (ReturnType<typeof usdaIdentity> & { fdc_id: number }) | null;
  externalLookup:
    | (ReturnType<typeof externalIdentity> & {
        source: UPCLookupHit["source"];
        category: string | null;
        description: string | null;
        imageUrl: string | null;
      })
    | null;
}

/**
 * Answer "what is this barcode?" without creating anything.
 *
 * Deliberately queries all three sources in PARALLEL rather than reusing
 * `findOrCreateByUPC`'s short-circuiting cascade. The cascade exists to avoid
 * paying for network lookups it will not use once it has enough to create a
 * product; this question is the opposite — a local product that claims a
 * barcode is precisely when you most want to see what the brandName and the
 * UPC database say about it, because that is how a kit masquerading as a bare
 * tool gets caught. Both clients swallow their own errors and return null, so a
 * dead source degrades one field rather than the call.
 */
export async function lookupUPC(
  db: Database,
  usdaClient: UsdaFoodLookupPort,
  upcLookupClient: UpcLookupPort,
  upc: string,
): Promise<LookupUPCResult> {
  const [localProduct, food, external] = await Promise.all([
    findProductByGtin(db, upc),
    usdaClient.findFood({ kind: "upc", gtin_upc: upc }),
    upcLookupClient.lookup(upc),
  ]);

  return {
    upc,
    localProduct,
    usdaFood: food ? { ...usdaIdentity(food), fdc_id: food.fdc_id } : null,
    externalLookup: external
      ? {
          ...externalIdentity(external),
          source: external.source,
          category: external.category ?? null,
          description: external.description ?? null,
          imageUrl: external.imageUrl ?? null,
        }
      : null,
  };
}

/**
 * Find or create a product by UPC code.
 * Cascade: local DB → USDA → UPC worker → create with defaults.
 */
export async function findOrCreateByUPC(
  db: Database,
  usdaClient: UsdaFoodLookupPort,
  upcLookupClient: UpcLookupPort,
  upc: string,
  defaultName: string | undefined,
  actor: ActorContext,
): Promise<FindOrCreateByUPCResult> {
  const existing = await findProductByGtin(db, upc);
  if (existing) return matched(existing);

  const emitCreated = async ({
    output: product,
  }: {
    output: RawProductOutput;
    entityId: ProductId;
  }): Promise<FindOrCreateByUPCResult> => ({
    product,
    created: true,
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  });

  // Cascade create with cross-request race recovery. Each quickCreateProduct is
  // a single product INSERT, so a concurrent creator of the same UPC makes the
  // loser's INSERT throw a (raw) unique violation with nothing committed.
  // runWithConflictRecovery re-SELECTs the committed winner by UPC instead of
  // 500ing; a non-UPC duplicate (e.g. name+brandName) finds no UPC row and
  // is re-thrown unchanged.
  return runWithConflictRecovery(
    async () => {
      const food = await usdaClient.findFood({
        kind: "upc",
        gtin_upc: upc,
      });

      if (food) {
        return await emitCreated(
          await quickCreateProductRecord(
            db,
            {
              name: usdaIdentity(food).name,
              brandId: await resolveProductBrandName(
                db,
                usdaIdentity(food).brandName,
              ),
              barcode: upc,
              expectedQuantity: null,
              model: null,
            },
            actor,
          ),
        );
      }

      const upcLookup = await upcLookupClient.lookup(upc);

      if (upcLookup) {
        const brandId = await resolveProductBrandName(
          db,
          externalIdentity(upcLookup).brandName,
        );
        return await emitCreated(
          await createWithCoverRequest(
            db,
            {
              name: externalIdentity(upcLookup).name,
              offer: barcodeOffer(externalIdentity(upcLookup).price),
              brandId,
              barcode: upc,
              expectedQuantity: null,
              model: null,
            },
            upcLookup.imageUrl ? upc : null,
            actor,
          ),
        );
      }

      // 4. Nothing found anywhere - create with defaults
      return await emitCreated(
        await quickCreateProductRecord(
          db,
          {
            name: defaultName ?? `Product ${upc}`,
            brandId: null,
            barcode: upc,
            expectedQuantity: null,
            model: null,
          },
          actor,
        ),
      );
    },
    async (error) => {
      const winner = await findProductByGtin(db, upc);
      if (!winner) throw error;
      return matched(winner);
    },
    isProductCodeConflict,
  );
}

/**
 * Find or create the physical-book Product named by an ISBN.
 *
 * ISBNs are EAN barcodes, but they are not food identities: skip USDA and
 * create through `barcode` so the repository both stores the canonical GTIN and
 * applies the `books` category invariant. The general UPC provider can still
 * supply the edition's title, publisher/brandName, price, and cover. When it
 * names a title that exactly matches one barcode-less book already on the
 * shelf, that Product gains the ISBN instead of a duplicate being created.
 */
async function findOrCreateByISBN(
  db: Database,
  upcLookupClient: UpcLookupPort,
  canonicalGtin: string,
  actor: ActorContext,
): Promise<FindOrCreateByUPCResult> {
  const normalized = wasm.isbn_from_gtin(canonicalGtin);
  if (!normalized) {
    throw new Error(`Invalid canonical ISBN: ${canonicalGtin}`);
  }

  const existing = await findProductByGtin(db, canonicalGtin);
  if (existing) return matched(existing);

  const emitCreated = async ({
    output: product,
  }: {
    output: RawProductOutput;
    entityId: ProductId;
  }): Promise<FindOrCreateByUPCResult> => ({
    product,
    created: true,
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  });

  return runWithConflictRecovery(
    async () => {
      const external = await upcLookupClient.lookup(normalized.isbn13);
      // A shelved copy entered by hand before its first scan: attach the ISBN
      // instead of minting a second Product for the same book. Any doubt
      // (no title, none or several matches) falls through to a create.
      const shelved = external
        ? await findUnbarcodedBookByTitle(db, external.name)
        : null;
      if (shelved) {
        const { product: attached } = await updateProduct(
          db,
          shelved,
          { barcode: canonicalGtin },
          actor,
        );

        return matched(attached);
      }
      const identity = external ? externalIdentity(external) : null;
      const product = await createWithCoverRequest(
        db,
        {
          ...(identity
            ? {
                name: identity.name,
                offer: barcodeOffer(identity.price),
                brandId: await resolveProductBrandName(db, identity.brandName),
              }
            : {
                name: `Book ISBN ${normalized.isbn13}`,
                brandId: null,
              }),
          barcode: canonicalGtin,
          expectedQuantity: null,
          model: null,
        },
        external?.imageUrl ? normalized.isbn13 : null,
        actor,
      );

      return await emitCreated(product);
    },
    async (error) => {
      const winner = await findProductByGtin(db, canonicalGtin);
      if (!winner) throw error;
      return matched(winner);
    },
    isProductCodeConflict,
  );
}

/**
 * A raw scanner value, classified with the web scanner's own rules so the
 * refusal copy is the same sentence on every surface. A Cubby label for a
 * non-product entity is refused here too: it names nothing stockable.
 */
const classifyProductScan = (raw: string): ResolvedProductCode => {
  const parsed = resolveProductScan(raw);
  if (!parsed.ok) throw createAppError("SCAN_CODE_UNRECOGNIZED", parsed.error);
  return parsed.value;
};

/**
 * A Cubby product label names a product that already exists — Cubby printed
 * it — so it resolves by lookup and never creates.
 */
const findProductByLabel = async (
  db: Database,
  shortcode: ProductShortcode,
): Promise<FindOrCreateByUPCResult> => {
  const product = await readProduct(db, shortcode);
  if (!product)
    throw createAppError(
      "PRODUCT_NOT_FOUND",
      `No product found for ${shortcode}.`,
    );
  return matched(product);
};

// `async` so an unrecognized scan rejects instead of throwing synchronously.
export async function findOrCreateByCode(
  db: Database,
  usdaClient: UsdaFoodLookupPort,
  upcLookupClient: UpcLookupPort,
  input: ScanAtLocationCode,
  actor: ActorContext,
): Promise<FindOrCreateByUPCResult> {
  const code = input.kind === "scan" ? classifyProductScan(input.value) : input;
  switch (code.kind) {
    case "product":
      return findProductByLabel(db, code.value);
    case "isbn": {
      // `code.value` is now a raw, unvalidated string — the schema-level
      // `isbn` field became a plain trimmed string (check-digit validation +
      // GTIN-14 normalization moved here) because `packages/schemas` cannot
      // depend on the WASM boundary that validation needs.
      const normalizedIsbn = wasm.normalize_isbn(code.value);
      if (!normalizedIsbn) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "expected a valid ISBN-10 or ISBN-13",
        );
      }
      return findOrCreateByISBN(
        db,
        upcLookupClient,
        normalizedIsbn.gtin14,
        actor,
      );
    }
    case "barcode":
      return findOrCreateByUPC(
        db,
        usdaClient,
        upcLookupClient,
        code.value,
        undefined,
        actor,
      );
  }
}

export interface UpcImageBackfillCandidate {
  readonly productId: ProductId;
  readonly productName: string;
  readonly upc: string;
}

export interface UpcImageBackfillResult extends UpcImageBackfillCandidate {
  status: "imported" | "failed" | "skipped";
  readonly error?: string;
}

export interface UpcImageBackfillSummary {
  readonly found: number;
  readonly imported: number;
  readonly failed: number;
  readonly skipped: number;
  readonly details: readonly UpcImageBackfillResult[];
}

/**
 * Select products that can be looked up by the UPC image provider. The
 * workflow processes this immutable selection with bounded concurrency.
 */
export const selectUpcImageBackfill = async (
  db: Database,
): Promise<UpcImageBackfillCandidate[]> => {
  const allNoImages = await findProductsWithNoImages(db);
  // The provider is keyed by barcode, so a product without one has nothing to
  // look up. `displayGtin` because the provider indexes the printed encoding,
  // not the canonical GTIN-14 the identifier row stores. A legacy barcode
  // failing its check digit would fetch another product's image.
  return allNoImages.flatMap((product) =>
    product.primaryGtin == null || !isGtin(product.primaryGtin)
      ? []
      : [
          {
            productId: product.id,
            productName: product.name,
            upc: displayGtin(product.primaryGtin),
          },
        ],
  );
};

/** A candidate owns an independent import transaction. Lookup failures are
 * returned as data so one dead image URL never stops the backfill. */
export const importUpcImageBackfillCandidate = async (
  db: Database,
  upcLookupClient: UpcLookupPort,
  candidate: UpcImageBackfillCandidate,
): Promise<UpcImageBackfillResult> => {
  try {
    const imported = await importImageFromUPC(
      db,
      upcLookupClient,
      candidate.upc,
      candidate.productId,
    );
    return imported
      ? { ...candidate, status: "imported" }
      : {
          ...candidate,
          status: "skipped",
          error: "No image found in UPC lookup",
        };
  } catch (error) {
    return { ...candidate, status: "failed", error: getErrorMessage(error) };
  }
};

export const summarizeUpcImageBackfill = (
  results: readonly UpcImageBackfillResult[],
): UpcImageBackfillSummary => {
  let imported = 0;
  let failed = 0;
  let skipped = 0;
  for (const result of results) {
    if (result.status === "imported") imported++;
    else if (result.status === "skipped") skipped++;
    else failed++;
  }
  return {
    found: results.length,
    imported,
    failed,
    skipped,
    details: [...results],
  };
};
