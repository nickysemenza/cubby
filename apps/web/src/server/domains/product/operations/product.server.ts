import type { IngredientId } from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { imageOut } from "@cubby/schemas/image";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import {
  buildPaginatedResponse,
  normalizeSorts,
} from "@cubby/schemas/pagination";
import { productSummariesOut } from "@cubby/schemas/product";
import { productPickerItemOut } from "@cubby/schemas/product";
import {
  productListInventoryEntryOut,
  productExternalIdCollisionsOut,
} from "@cubby/schemas/product";
import type {
  ProductListInventoryEntryOut,
  ProductQuantitySummaryOut,
  productApplyUpcInput,
  productCreateManyInput,
  productDiscardInput,
  productInventoryEntriesBatchInput,
  productMarkUsdaUnavailableManyInput,
  productQuantitySummaryBatchInput,
  productQuickCreatePayload,
  productSummariesInput,
} from "@cubby/schemas/product";
import { productCategorySummary } from "@cubby/schemas/product-category-fields";
import {
  type CreateManyProductResult,
  productSearchInput,
} from "@cubby/schemas/product-workflow";
import type { productProjectUsesSetInput } from "@cubby/schemas/project";
import { getErrorMessage } from "@cubby/shared";
import type { z } from "zod";

import {
  productContract,
  productStreamsContract,
} from "~/contracts/product.contract";
import { recomputeRecipesForPriceAffectedProducts } from "~/server/domains/expense/repo/price-affected-recipes";
import { verifyProductImages } from "~/server/domains/image/service/image-verification.service";
import { previewProductAddToInventory } from "~/server/domains/product/repo/add-to-inventory-preview";
import {
  getCategoryDistribution,
  getProductExternalIdSourceOptions,
} from "~/server/domains/product/repo/analytics";
import { createProductWithInventory } from "~/server/domains/product/repo/capture";
import {
  getProductPickerItemsByIds,
  readProducts,
  productSearch,
  quickCreateProductRecord,
} from "~/server/domains/product/repo/crud";
import {
  discardProductUnits,
  previewProductDiscard,
} from "~/server/domains/product/repo/discard";
import { findProductExternalIdCollisions } from "~/server/domains/product/repo/external-id-collisions";
import { loadProductInventoryEntries } from "~/server/domains/product/repo/lookup";
import { previewProductMergeDecisions } from "~/server/domains/product/repo/merge";
import {
  listKitComponentRows,
  listKitMembership,
  listProductComponents,
} from "~/server/domains/product/repo/product-components";
import { loadProductQuantitySummaries } from "~/server/domains/product/repo/quantity-ledger";
import { resolveProductNames } from "~/server/domains/product/repo/resolve-names";
import {
  applyUpcDataWithSideEffects,
  findOrCreateByCode,
  findOrCreateByUPC,
  importUpcImageBackfillCandidate,
  lookupUPC,
  selectUpcImageBackfill,
  summarizeUpcImageBackfill,
} from "~/server/domains/product/repo/write/product-orchestration";
import {
  createProductWithFood,
  createProductWriteActions,
  getProductSummaries,
  getProductWithFood,
  updateProductWithFood,
} from "~/server/domains/product/repo/write/product-writes";
import {
  listProductProjectUses,
  setProductProjectUses,
} from "~/server/domains/project/repo/tools";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  readPublicEntityRow,
  readPublicEntityRows,
} from "~/server/generic/derived/service/public-read";
import { semanticProductCandidates } from "~/server/generic/embedding/service/semantic-search.service";
import { shouldUseSemanticComboboxFallback } from "~/server/generic/embedding/service/semantic/combobox-fallback";
import { SEMANTIC_MATCH_MIN_SIMILARITY } from "~/server/generic/embedding/service/semantic/constants";
import {
  bindShortcodeResolver,
  resolveLiveShortcode,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { requireActor } from "~/server/http/request-context";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { implementSubscriptionDomain } from "~/server/operation-runtime/subscription-domain.server";
import { workflow } from "~/server/workflows/runtime/builder";
import {
  bindBulkWorkflow,
  defineBulkWorkflow,
  type BulkWorkflowSummary,
} from "~/server/workflows/runtime/bulk";
import { bindWorkflow } from "~/server/workflows/runtime/operation";

export type ProductWorkflowContext = ReturnType<typeof requireActor>;

const productShortcodes = bindShortcodeResolver("product");
const locationShortcodes = bindShortcodeResolver("location");
const projectShortcodes = bindShortcodeResolver("project");
const inventoryShortcodes = bindShortcodeResolver("inventory");

export { productSearchInput };

export async function searchProducts(
  context: ProductWorkflowContext,
  input: z.output<typeof productSearchInput>,
) {
  const { filters, pagination } = input;
  const lexical = await productSearch(
    context.db,
    {
      nameFilter: filters.nameFilter,
      brandFilter: filters.brandFilter,
      upcFilter: filters.upcFilter,
      categoryFilter: filters.categoryFilter,
    },
    normalizeSorts(input.sort),
    pagination,
  );
  const nameQuery = filters.nameFilter?.trim() ?? "";
  if (
    !shouldUseSemanticComboboxFallback({
      lexicalCount: lexical.data.length,
      query: nameQuery,
      hasStructuredFilters: Boolean(
        filters.brandFilter || filters.upcFilter || filters.categoryFilter,
      ),
    })
  ) {
    return buildPaginatedResponse(
      pagination,
      await publicFieldEnvelopeRows({
        db: context.db,
        entity: "product",
        schema: productPickerItemOut,
        rows: lexical.data,
      }),
      lexical.count,
    );
  }
  const semantic = await semanticProductCandidates(context.db, nameQuery, 5);
  const semanticIds = (Array.isArray(semantic) ? semantic : [])
    .filter(
      (candidate) => candidate.similarity >= SEMANTIC_MATCH_MIN_SIMILARITY,
    )
    .map((candidate) => parseEntityId("product", candidate.item.entityId));
  const semanticItems = (
    await getProductPickerItemsByIds(context.db, semanticIds)
  ).filter(
    (item) => !lexical.data.some((lexicalItem) => lexicalItem.id === item.id),
  );
  const data = [...lexical.data, ...semanticItems].slice(
    0,
    pagination.pageSize,
  );
  return {
    ...buildPaginatedResponse(
      pagination,
      await publicFieldEnvelopeRows({
        db: context.db,
        entity: "product",
        schema: productPickerItemOut,
        rows: data,
      }),
      Math.max(lexical.count, lexical.data.length + semanticItems.length),
    ),
    ...(!Array.isArray(semantic) ? { semanticUnavailable: semantic } : {}),
  };
}

async function applyProductUpcData(
  context: ProductWorkflowContext,
  input: z.output<typeof productApplyUpcInput>,
) {
  const id = await productShortcodes.one(context.db, input.id);
  const result = await applyUpcDataWithSideEffects(
    {
      db: context.db,
      product: createProductWriteActions(context.db, context.usdaClient),
      recipeCosting: context.services.recipeCosting,
      upcLookupClient: context.upcLookupClient,
    },
    { ...input, id },
    context.actorContext,
  );
  const product = await readPublicEntityRow({
    db: context.db,
    entity: "product",
    projection: "detail",
    row: result,
  });
  return { ...product, sideEffects: result.sideEffects };
}

export const getProductSummariesWorkflow = async (
  context: ProductWorkflowContext,
  input: z.output<typeof productSummariesInput>,
) => {
  const summaries = await getProductSummaries(
    context.db,
    context.usdaClient,
    input.ids,
    input.include,
  );
  if (!summaries.images) return productSummariesOut.parse(summaries);
  const groups = Object.entries(summaries.images);
  const images = await publicFieldEnvelopeRows({
    db: context.db,
    entity: "image",
    schema: imageOut,
    rows: groups.flatMap(([, rows]) => rows),
  });
  let offset = 0;
  return productSummariesOut.parse({
    ...summaries,
    images: Object.fromEntries(
      groups.map(([id, rows]) => {
        const selected = images.slice(offset, offset + rows.length);
        offset += rows.length;
        return [id, selected];
      }),
    ),
  });
};

async function getProductQuantitySummaries(
  context: ProductWorkflowContext,
  input: z.output<typeof productQuantitySummaryBatchInput>,
) {
  const ids = await productShortcodes.all(context.db, input.ids);
  const byId = await loadProductQuantitySummaries(context.db, ids);
  const summaries: Record<string, ProductQuantitySummaryOut> = {};
  for (const [index, shortcode] of input.ids.entries())
    summaries[shortcode] = byId.get(ids[index]!)!;
  return summaries;
}

export async function getProductInventoryEntriesWorkflow(
  context: ProductWorkflowContext,
  input: z.output<typeof productInventoryEntriesBatchInput>,
) {
  if (input.ids.length === 0) return {};
  const ids = await productShortcodes.all(context.db, input.ids);
  const byId = await loadProductInventoryEntries(context.db, ids);
  const groups = input.ids.map((_, index) => byId.get(ids[index]!) ?? []);
  const rows = await publicFieldEnvelopeRows({
    db: context.db,
    entity: "inventory",
    schema: productListInventoryEntryOut,
    rows: groups.flat(),
  });
  const entries: Record<string, ProductListInventoryEntryOut[]> = {};
  let offset = 0;
  for (const [index, shortcode] of input.ids.entries()) {
    const length = groups[index]?.length ?? 0;
    entries[shortcode] = rows.slice(offset, offset + length);
    offset += length;
  }
  return entries;
}

export async function quickCreateProductWorkflow(
  context: ProductWorkflowContext,
  input: z.output<typeof productQuickCreatePayload>,
) {
  const { output: product } = await quickCreateProductRecord(
    context.db,
    {
      name: input.name,
      brandId: input.brandId ?? null,
      barcode: input.barcode,
      expectedQuantity: input.expectedQuantity ?? null,
      model: input.model ?? null,
      price: input.price ?? null,
      categoryId:
        input.categoryId == null
          ? null
          : await resolveLiveShortcode(
              context.db,
              input.categoryId,
              "productCategory",
            ),
    },
    context.actorContext,
  );

  return readPublicEntityRow({
    db: context.db,
    entity: "product",
    projection: "output",
    row: product,
  });
}

async function setProjectUses(
  context: ProductWorkflowContext,
  input: z.output<typeof productProjectUsesSetInput>,
) {
  const [productId, projectIds] = await Promise.all([
    productShortcodes.one(context.db, input.productId),
    projectShortcodes.all(context.db, input.projectIds),
  ]);
  return setProductProjectUses(
    context.db,
    productId,
    projectIds,
    context.actorContext,
  );
}

export const discardProductWorkflow = bindWorkflow(
  workflow<ProductWorkflowContext, z.output<typeof productDiscardInput>>(
    "product.discard",
  )
    .call("resolved", async ({ context }, { input }) => ({
      productId: await productShortcodes.one(context.db, input.productId),
      inventoryEntryId:
        input.adjustInventory && input.inventoryEntryId
          ? await inventoryShortcodes.one(context.db, input.inventoryEntryId)
          : null,
    }))
    .commit("result", async ({ context }, { input, resolved }) =>
      discardProductUnits(
        context.db,
        {
          productId: resolved.productId,
          quantity: input.quantity,
          trade: input.trade,
          date: input.date,
          reason: input.reason,
          inventoryEntryId: resolved.inventoryEntryId,
          adjustInventory: input.adjustInventory,
        },
        context.actorContext,
      ),
    )
    .effect("recipesRecomputed", async ({ context }, { result }) =>
      recomputeRecipesForPriceAffectedProducts(
        context.db,
        context.services.recipeCosting,
        result.priceAffectedProductIds,
        "product.discard",
      ),
    )
    .output(({ result }) => ({
      expenseId: parseShortcodeFor("expense", result.expenseShortcode),
      storedQuantity: result.storedQuantity,
      inventory: result.inventory
        ? {
            entryId: parseShortcodeFor(
              "inventory",
              result.inventory.entryShortcode,
            ),
            removed: result.inventory.removed,
            remainingValue: result.inventory.remainingValue,
          }
        : null,
      sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
    })),
);

type CreateProductItem = z.output<typeof productCreateManyInput>[number];
const createManyProductsDefinition = defineBulkWorkflow({
  name: "product.createMany",
  items: workflow<ProductWorkflowContext, CreateProductItem[]>(
    "product.createMany.items",
  ).output(({ input }) => input),
  item: workflow<ProductWorkflowContext, CreateProductItem>(
    "product.createMany.item",
  )
    .commit("created", async ({ context }, { input }) =>
      createProductWithFood(
        context.db,
        context.usdaClient,
        input,
        context.actorContext,
      ),
    )
    .effect("ingredientId", async ({ context }, { created }) => {
      if (!created.output.ingredient?.id) return null;
      const id = await resolveLiveShortcode(
        context.db,
        created.output.ingredient.id,
        "ingredient",
      );
      return id ? parseEntityId("ingredient", id) : null;
    })
    .output(({ ingredientId }) => ingredientId),
  finalize: workflow<
    ProductWorkflowContext,
    BulkWorkflowSummary<CreateProductItem, IngredientId | null>
  >("product.createMany.finalize")
    .commit("recipesRecomputed", async ({ context }, { input }) =>
      context.services.recipeCosting.recomputeForIngredients(
        input.succeeded.flatMap(({ result }) => (result ? [result] : [])),
        { source: "product.createMany" },
      ),
    )
    .output(({ input }): CreateManyProductResult => ({
      created: input.succeeded.length,
      sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      failed: input.failed.map(({ index, item, error }) => ({
        index,
        name: item.name,
        error: getErrorMessage(error),
      })),
    })),
  onItemError: "continue",
  progress: () => undefined,
});
export const createManyProductsWorkflow = bindBulkWorkflow(
  createManyProductsDefinition,
  (
    context: ProductWorkflowContext,
    input: z.output<typeof productCreateManyInput>,
    signal: AbortSignal = new AbortController().signal,
  ) => ({ context, input, signal }),
);

const markProductsUsdaUnavailableDefinition = defineBulkWorkflow({
  name: "product.markUsdaUnavailableMany",
  items: workflow<
    ProductWorkflowContext,
    z.output<typeof productMarkUsdaUnavailableManyInput>
  >("product.markUsdaUnavailableMany.items").output(({ input }) => input.ids),
  item: workflow<
    ProductWorkflowContext,
    z.output<typeof productMarkUsdaUnavailableManyInput>["ids"][number]
  >("product.markUsdaUnavailableMany.item")
    .call("id", async ({ context }, { input }) =>
      productShortcodes.one(context.db, input),
    )
    .commit("updated", async ({ context }, { id }) =>
      updateProductWithFood(
        context.db,
        context.usdaClient,
        id,
        { usdaUnavailable: true },
        context.actorContext,
      ),
    )
    .output(() => undefined),
  finalize: workflow<
    ProductWorkflowContext,
    BulkWorkflowSummary<
      z.output<typeof productMarkUsdaUnavailableManyInput>["ids"][number],
      undefined
    >
  >("product.markUsdaUnavailableMany.finalize").output(({ input }) => ({
    updated: input.succeeded.length,
  })),
  onItemError: "stop",
  progress: () => undefined,
});
export const markProductsUsdaUnavailableWorkflow = bindBulkWorkflow(
  markProductsUsdaUnavailableDefinition,
  (
    context: ProductWorkflowContext,
    input: z.output<typeof productMarkUsdaUnavailableManyInput>,
    signal: AbortSignal = new AbortController().signal,
  ) => ({ context, input, signal }),
);

const backfillProductUpcImagesDefinition = defineBulkWorkflow({
  name: "product.backfillUPCImages",
  items: workflow<ProductWorkflowContext, undefined>(
    "product.backfillUPCImages.select",
  )
    .call("candidates", async ({ context }) =>
      selectUpcImageBackfill(context.db),
    )
    .output(({ candidates }) => candidates),
  item: workflow<
    ProductWorkflowContext,
    Awaited<ReturnType<typeof selectUpcImageBackfill>>[number]
  >("product.backfillUPCImages.item")
    .commit("result", async ({ context }, { input }) =>
      importUpcImageBackfillCandidate(
        context.db,
        context.upcLookupClient,
        input,
      ),
    )
    .output(({ result }) => result),
  finalize: workflow<
    ProductWorkflowContext,
    BulkWorkflowSummary<
      Awaited<ReturnType<typeof selectUpcImageBackfill>>[number],
      Awaited<ReturnType<typeof importUpcImageBackfillCandidate>>
    >
  >("product.backfillUPCImages.finalize").output(({ input }) => {
    const summary = summarizeUpcImageBackfill(
      input.succeeded.map(({ result }) => result),
    );
    return {
      found: summary.found,
      imported: summary.imported,
      failed: summary.failed,
      skipped: summary.skipped,
    };
  }),
  concurrency: 10,
  progressCadence: "window",
  onItemError: "stop",
  progress: () => undefined,
});
export const backfillProductUpcImagesWorkflow = bindBulkWorkflow(
  backfillProductUpcImagesDefinition,
  (context: ProductWorkflowContext, signal?: AbortSignal) => ({
    context,
    input: undefined,
    signal,
  }),
);

export const productHandlers = implementOperationDomain(productContract, {
  createWithInventory: createProductWithInventory,
  search: searchProducts,
  resolveNames: (context, input) => resolveProductNames(context.db, input),
  summaries: getProductSummariesWorkflow,
  quantitySummaries: getProductQuantitySummaries,
  inventoryEntriesByIds: getProductInventoryEntriesWorkflow,
  quickCreate: quickCreateProductWorkflow,
  applyUpcData: applyProductUpcData,
  findOrCreateByUPC: async (context, input) => {
    const result = await findOrCreateByUPC(
      context.db,
      context.usdaClient,
      context.upcLookupClient,
      input.upc,
      input.defaultName,
      context.actorContext,
    );
    return {
      ...result,
      product: await readPublicEntityRow({
        db: context.db,
        entity: "product",
        projection: "output",
        row: result.product,
      }),
    };
  },
  findOrCreateByCode: async (context, input) => {
    const result = await findOrCreateByCode(
      context.db,
      context.usdaClient,
      context.upcLookupClient,
      input,
      context.actorContext,
    );
    return {
      ...result,
      product: await readPublicEntityRow({
        db: context.db,
        entity: "product",
        projection: "output",
        row: result.product,
      }),
    };
  },
  categoryDistribution: async (context) => {
    const distribution = await getCategoryDistribution(context.db);
    const categories = await publicFieldEnvelopeRows({
      db: context.db,
      entity: "productCategory",
      schema: productCategorySummary,
      rows: distribution.flatMap((row) => (row.category ? [row.category] : [])),
    });
    let index = 0;
    return distribution.map((row) => {
      if (!row.category) return { ...row, category: null };
      const category = categories[index++];
      if (!category)
        throw new Error("Missing category distribution projection");
      return { ...row, category };
    });
  },
  externalIdSourceOptions: (context) =>
    getProductExternalIdSourceOptions(context.db),
  getByShortcodes: async (context, input) =>
    readPublicEntityRows({
      db: context.db,
      entity: "product",
      projection: "output",
      rows: await readProducts(context.db, input.shortcodes),
    }),
  mergePreview: async (context, input) => {
    const [keepId, mergeId] = await Promise.all([
      productShortcodes.one(context.db, input.keepId),
      productShortcodes.one(context.db, input.mergeId),
    ]);
    return previewProductMergeDecisions(context.db, { keepId, mergeId });
  },
  projectUses: async (context, input) =>
    listProductProjectUses(
      context.db,
      await productShortcodes.one(context.db, input.productId),
    ),
  components: async (context, input) =>
    listProductComponents(
      context.db,
      await productShortcodes.one(context.db, input.parentProductId),
    ),
  kitComponentRows: async (context, input) => {
    const rows = await listKitComponentRows(
      context.db,
      await productShortcodes.all(context.db, input.parentProductIds),
    );
    const products = await readPublicEntityRows({
      db: context.db,
      entity: "product",
      projection: "list",
      rows: rows.map((row) => row.product),
    });
    return rows.map((row, index) => {
      const product = products[index];
      if (!product) throw new Error("Missing serialized kit component Product");
      return { ...row, product };
    });
  },
  kitMembership: async (context, input) =>
    listKitMembership(
      context.db,
      await productShortcodes.one(context.db, input.productId),
    ),
  setProjectUses,
  discard: discardProductWorkflow,
  addToInventoryPreview: async (context, input) =>
    previewProductAddToInventory(
      context.db,
      await productShortcodes.one(context.db, input.productId),
      input.locationId
        ? await locationShortcodes.one(context.db, input.locationId)
        : null,
    ),
  discardPreview: async (context, input) =>
    previewProductDiscard(
      context.db,
      await productShortcodes.one(context.db, input.productId),
      input,
    ),
  lookupUpc: async (context, input) => {
    const result = await lookupUPC(
      context.db,
      context.usdaClient,
      context.upcLookupClient,
      input.upc,
    );
    return {
      ...result,
      localProduct: result.localProduct
        ? await readPublicEntityRow({
            db: context.db,
            entity: "product",
            projection: "output",
            row: result.localProduct,
          })
        : null,
    };
  },
  externalIdCollisions: async (context, input) =>
    productExternalIdCollisionsOut.parse(
      await findProductExternalIdCollisions(context.db, input),
    ),
  verifyImages: async (context, input) => {
    const id = await productShortcodes.one(context.db, input.id);
    const verified = await verifyProductImages(context.db, id);
    const runId = context.actorContext.runId;
    if (
      runId &&
      verified.length &&
      verified.every((row) => row.storageStatus === "available")
    ) {
      const { withImageVerificationScope } =
        await import("~/server/domains/image/repo/image");
      const { getDb } = await import("~/server/db/helpers/core");
      const { insertOperation } =
        await import("~/server/domains/run/repo/run-operation");
      const { sha256Hex } = await import("@cubby/shared/sha256");
      const fingerprint = await sha256Hex(JSON.stringify(verified));
      await withImageVerificationScope(context.db, async (tx, delegated) => {
        if (delegated)
          await insertOperation(
            getDb(tx),
            {
              runId,
              operationId: `outcome:verify-images:${id}:${fingerprint}`,
              kind: "member_session_evidence",
              inputFingerprint: fingerprint,
              state: "completed",
              result: {
                target: {
                  entityId: id,
                  entityKind: "product",
                  state: "completed",
                },
              },
            },
            { ifAbsent: true },
          );
      });
    }
    return readPublicEntityRow({
      db: context.db,
      entity: "product",
      projection: "detail",
      row: await getProductWithFood(context.db, context.usdaClient, id),
    });
  },
});

export const productStreamHandlers = implementSubscriptionDomain(
  productStreamsContract,
  {
    createMany: (context, input, signal) =>
      createManyProductsWorkflow(context, input, signal),
    markUsdaUnavailableMany: (context, input, signal) =>
      markProductsUsdaUnavailableWorkflow(context, input, signal),
    backfillUPCImages: (context, _input, signal) =>
      backfillProductUpcImagesWorkflow(context, signal),
  },
);
