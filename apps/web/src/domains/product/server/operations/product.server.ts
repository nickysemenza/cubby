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
  productDiscardInput,
  productInventoryEntriesBatchInput,
  productQuantitySummaryBatchInput,
  productQuickCreatePayload,
  productSummariesInput,
} from "@cubby/schemas/product";
import { productCategorySummary } from "@cubby/schemas/product-category-fields";
import { productSearchInput } from "@cubby/schemas/product-workflow";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { z } from "zod";

import { recomputeRecipesForPriceAffectedProducts } from "~/domains/expense/server/repo/price-affected-recipes";
import { withImageVerificationScope } from "~/domains/image/server/repo/image";
import { verifyProductImages } from "~/domains/image/server/service/image-verification.service";
import {
  productContract,
  productStreamsContract,
} from "~/domains/product/product.contract";
import { previewProductAddToInventory } from "~/domains/product/server/repo/add-to-inventory-preview";
import {
  getCategoryDistribution,
  getKitchenEquipmentProducts,
  getProductExternalIdSourceOptions,
} from "~/domains/product/server/repo/analytics";
import { lookupBulkProductCandidates } from "~/domains/product/server/repo/bulk-candidates";
import { createProductWithInventory } from "~/domains/product/server/repo/capture";
import {
  readProductCatalog,
  readProductCatalogHome,
} from "~/domains/product/server/repo/catalog-tables";
import {
  getProductPickerItemsByIds,
  readProducts,
  productSearch,
  quickCreateProductRecord,
} from "~/domains/product/server/repo/crud";
import {
  discardProductUnits,
  previewProductDiscard,
} from "~/domains/product/server/repo/discard";
import { findProductExternalIdCollisions } from "~/domains/product/server/repo/external-id-collisions";
import { loadProductInventoryEntries } from "~/domains/product/server/repo/lookup";
import { previewProductMergeDecisions } from "~/domains/product/server/repo/merge";
import { loadProductPaidPrices } from "~/domains/product/server/repo/pricing";
import {
  listKitComponentRows,
  listKitMembership,
  listProductComponents,
} from "~/domains/product/server/repo/product-components";
import {
  readProductGroup,
  readProductGroups,
  readProductVersions,
} from "~/domains/product/server/repo/product-group-read";
import { correctProductGroup } from "~/domains/product/server/repo/product-groups";
import {
  fetchProductPageMarkdownForProduct,
  productShopIdentifiers,
} from "~/domains/product/server/repo/public-urls";
import { loadProductQuantitySummaries } from "~/domains/product/server/repo/quantity-ledger";
import { resolveProductNames } from "~/domains/product/server/repo/resolve-names";
import {
  applyUpcDataWithSideEffects,
  findOrCreateByCode,
  findOrCreateByUPC,
  importUpcImageBackfillCandidate,
  lookupUPC,
  selectUpcImageBackfill,
  summarizeUpcImageBackfill,
} from "~/domains/product/server/repo/write/product-orchestration";
import {
  createProductWriteActions,
  getProductSummaries,
  getProductWithFood,
} from "~/domains/product/server/repo/write/product-writes";
import { listProductProjectUses } from "~/domains/project/server/repo/tools";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { lookupShopifyVariants } from "~/domains/shop/server/service/catalog";
import { suggestUsdaFoodsForProduct } from "~/domains/usda-food/server/operations/usda.server";
import {
  stageNutritionRepair,
  previewNutritionRepair,
  approveNutritionRepair,
} from "~/domains/work/server/repo/nutrition-repair";
import {
  previewNutritionCatalogPage,
  stageNutritionCatalogPage,
} from "~/domains/work/server/repo/nutrition-repair-discovery";
import { abortError } from "~/lib/concurrency-limiter";
import { fetchPageMarkdownWithBrowserFallback } from "~/server/clients/scraper";
import { getDb } from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  readPublicEntityRow,
  readPublicEntityRows,
} from "~/server/generic/derived/service/public-read";
import { semanticProductCandidates } from "~/server/generic/embedding/service/semantic-search.service";
import { shouldUseSemanticComboboxFallback } from "~/server/generic/embedding/service/semantic/combobox-fallback";
import {
  SEMANTIC_MATCH_MIN_SIMILARITY,
  SEMANTIC_RERANK_MIN_SCORE,
} from "~/server/generic/embedding/service/semantic/constants";
import {
  bindShortcodeResolver,
  resolveLiveShortcode,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { boundedPageMarkdownFetch } from "~/server/generic/web-fetch/service/page-markdown-guard";
import type { requireActor } from "~/server/http/request-context";
import { streamBulk } from "~/server/lib/bulk-stream";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { implementSubscriptionDomain } from "~/server/operation-runtime/subscription-domain.server";

export type ProductWorkflowContext = ReturnType<typeof requireActor>;

const productShortcodes = bindShortcodeResolver("product");
const categoryShortcodes = bindShortcodeResolver("productCategory");
const locationShortcodes = bindShortcodeResolver("location");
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
    .filter((candidate) =>
      candidate.reranked
        ? candidate.similarity >= SEMANTIC_RERANK_MIN_SCORE
        : candidate.similarity >= SEMANTIC_MATCH_MIN_SIMILARITY,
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
      offer:
        input.price == null
          ? null
          : {
              price: input.price,
              estimated: true,
              note: "Entered when the product was added.",
            },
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

export async function discardProductWorkflow(
  context: ProductWorkflowContext,
  input: z.output<typeof productDiscardInput>,
) {
  const productId = await productShortcodes.one(context.db, input.productId);
  const inventoryEntryId = input.inventoryEntryId
    ? await inventoryShortcodes.one(context.db, input.inventoryEntryId)
    : null;
  const result = await discardProductUnits(
    context.db,
    {
      productId,
      quantity: input.quantity,
      date: input.date,
      reason: input.reason,
      inventoryEntryId,
      adjustInventory: input.adjustInventory,
    },
    context.actorContext,
  );
  await recomputeRecipesForPriceAffectedProducts(
    context.db,
    context.services.recipeCosting,
    result.priceAffectedProductIds,
    "product.discard",
  );
  return {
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
  };
}

export async function* backfillProductUpcImagesWorkflow(
  context: ProductWorkflowContext,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw abortError();
  const candidates = await selectUpcImageBackfill(context.db);
  yield* streamBulk({
    items: candidates,
    signal,
    concurrency: 10,
    progressCadence: "window",
    onItemError: "stop",
    runItem: (candidate) =>
      importUpcImageBackfillCandidate(
        context.db,
        context.upcLookupClient,
        candidate,
      ),
    finalize: ({ succeeded }) => {
      const summary = summarizeUpcImageBackfill(
        succeeded.map(({ result }) => result),
      );
      return {
        found: summary.found,
        imported: summary.imported,
        failed: summary.failed,
        skipped: summary.skipped,
      };
    },
  });
}

function catalogLookup(
  context: Pick<ProductWorkflowContext, "db" | "usdaClient" | "usdaService">,
) {
  return {
    listFoods: context.usdaClient.listFoods.bind(context.usdaClient),
    findFoodsBatch: context.usdaClient.findFoodsBatch.bind(context.usdaClient),
    suggestForProduct: (code: string) =>
      suggestUsdaFoodsForProduct(context, code),
  };
}
export const productHandlers = implementOperationDomain(productContract, {
  nutritionCatalogPreview: async (context, input) =>
    previewNutritionCatalogPage(context.db, catalogLookup(context), {
      ...input,
      party: (await context.currentParty())?.id,
    }),
  stageNutritionCatalog: async (context, input) =>
    stageNutritionCatalogPage(context.db, catalogLookup(context), {
      ...input,
      party: (await context.currentParty())?.id,
    }),
  stageNutritionRepair: (context, input) =>
    stageNutritionRepair(context.db, input, context.usdaClient),
  nutritionRepairPreview: (context, input) =>
    previewNutritionRepair(context.db, input, context.usdaClient),
  approveNutritionRepair: async (context, input) => {
    const actor = context.actorContext;
    if (
      actor.runId ||
      actor.agentId ||
      actor.channel === "system" ||
      !(await context.currentParty())
    )
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "A member must review these changes directly.",
      );
    return approveNutritionRepair(context.db, actor, input, context.usdaClient);
  },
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
  kitchenEquipment: (context) => getKitchenEquipmentProducts(context.db),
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
  group: async (context, input) => {
    if ("ids" in input) {
      return {
        results: await readProductGroups(
          context.db,
          await productShortcodes.all(context.db, input.ids),
        ),
      };
    }
    return readProductGroup(
      context.db,
      await productShortcodes.one(context.db, input.id),
    );
  },
  versions: async (context) => readProductVersions(context.db),
  catalog: async (context, input) =>
    readProductCatalog(
      context.db,
      await categoryShortcodes.one(context.db, input.categoryId),
      input.groupingScope,
    ),
  catalogHome: async (context) => readProductCatalogHome(context.db),
  correctGroup: async (context, { id: shortcode, correction }) => {
    const id = await productShortcodes.one(context.db, shortcode);
    await correctProductGroup(
      context.db,
      context.actorContext,
      id,
      "productId" in correction
        ? {
            kind: correction.kind,
            productId: await productShortcodes.one(
              context.db,
              correction.productId,
            ),
          }
        : correction,
    );
    return readProductGroup(context.db, id);
  },
  paidPrices: async (context, input) =>
    loadProductPaidPrices(
      context.db,
      await productShortcodes.all(context.db, input.ids),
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
  lookupShopifyVariant: async (context, input) => {
    const ids = [input.variantId, input.gtin, input.url].filter(
      (value): value is string => value !== undefined,
    );
    if (input.productId)
      ids.push(
        ...(await productShopIdentifiers(
          context.db,
          await productShortcodes.one(context.db, input.productId),
        )),
      );
    return lookupShopifyVariants(ids);
  },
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
  bulkProductCandidates: (context, input) =>
    lookupBulkProductCandidates(context.db, input),
  fetchPageMarkdown: async (context, input) => {
    const attribution = {
      caller: "product_enrichment" as const,
      runId: context.actorContext.runId ?? null,
    };
    // One wall-clock budget across every candidate URL and both tiers, with
    // concurrent reads of a page shared and public pages briefly cached.
    const fetchMarkdown = boundedPageMarkdownFetch(
      fetchPageMarkdownWithBrowserFallback,
    );
    if (input.url) {
      return fetchMarkdown(input.url, {
        ...attribution,
        useBrowserFallback: input.useBrowserFallback,
      });
    }
    const id = await productShortcodes.one(context.db, input.productId!);
    return fetchProductPageMarkdownForProduct(context.db, id, fetchMarkdown, {
      ...attribution,
      entityType: "product",
      entityId: id,
      useBrowserFallback: input.useBrowserFallback,
    });
  },
  verifyImages: async (context, input) => {
    const id = await productShortcodes.one(context.db, input.id);
    const verified = await verifyProductImages(context.db, id);
    const runId = context.actorContext.runId;
    if (
      runId &&
      verified.length &&
      verified.every(
        (row) =>
          row.storageStatus === "available" && row.renderStatus !== "failed",
      )
    ) {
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
    backfillUPCImages: (context, _input, signal) =>
      backfillProductUpcImagesWorkflow(context, signal),
  },
);
