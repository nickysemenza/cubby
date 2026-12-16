import type { ActorContext } from "@cubby/schemas/context";
import type { Entity } from "@cubby/schemas/entity";
import type { AttachableImageEntity } from "@cubby/schemas/image";
import type { ProductCategoryFeature } from "@cubby/schemas/product-category-fields";
import { sql, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";

import {
  defineEntityServerPlugin,
  type EntityReadBindingEntry,
  type EntityReportBindingRecord,
  type EntityServerPlugin,
  type EntityServerPluginLoader,
  type LoadedKernelBinding,
} from "./plugin-types";

type PluginLoaderMap = {
  readonly [E in EntityKernelEntity]: EntityServerPluginLoader<E>;
};

const pluginFromBinding = <const E extends EntityKernelEntity>(
  entity: E,
  binding: LoadedKernelBinding,
): EntityServerPlugin<E> =>
  defineEntityServerPlugin({
    entity,
    binding,
    scaffold: binding.repository.scaffold,
  });

/**
 * Sanctioned lazy server plugin registry for all kernel entities.
 *
 * Every domain module is loaded behind `() => import(...)` so importing this
 * module pulls zero domain repositories and zero Drizzle schemas into the
 * Cloudflare Worker entry, browser-dispatch, or first-request closures.
 */
const ENTITY_SERVER_PLUGIN_LOADERS = {
  product: {
    titleSql: '"Product"."name"::text',
    load: async () =>
      pluginFromBinding(
        "product",
        (await import("~/server/domains/product/repo/repository"))
          .productRepository,
      ),
    reports: () =>
      import("~/server/domains/product/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  recipe: {
    titleSql: '"Recipe"."name"::text',
    load: async () =>
      pluginFromBinding(
        "recipe",
        (await import("~/server/domains/recipe/repo/repository"))
          .recipeRepository,
      ),
    reports: () =>
      import("~/server/domains/recipe/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  ingredient: {
    titleSql: '"Ingredient"."name"::text',
    load: async () =>
      pluginFromBinding(
        "ingredient",
        (await import("~/server/domains/ingredient/repo/repository"))
          .ingredientRepository,
      ),
    reports: () =>
      import("~/server/domains/ingredient/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  cookbook: {
    titleSql: '"Cookbook"."name"::text',
    load: async () =>
      pluginFromBinding(
        "cookbook",
        (await import("~/server/domains/cookbook/repo/cookbook.repository"))
          .cookbookRepository,
      ),
    reports: () =>
      import("~/server/domains/cookbook/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  location: {
    titleSql: '"Location"."name"::text',
    load: async () =>
      pluginFromBinding(
        "location",
        (await import("~/server/domains/location/repo/repository"))
          .locationRepository,
      ),
    reports: () =>
      import("~/server/domains/location/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  inventory: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "inventory",
        (await import("~/server/domains/inventory/repo/repository"))
          .inventoryRepository,
      ),
  },
  meal: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "meal",
        (await import("~/server/domains/meal/repo/repository")).mealRepository,
      ),
    reports: () =>
      import("~/server/domains/meal/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  ledgerParty: {
    titleSql: '"LedgerParty"."name"::text',
    load: async () =>
      pluginFromBinding(
        "ledgerParty",
        (
          await import("~/server/domains/ledger-party/repo/ledger-party.repository")
        ).ledgerPartyRepository,
      ),
    reports: () =>
      import("~/server/domains/ledger-party/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  ledgerTransfer: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "ledgerTransfer",
        (await import("~/server/domains/ledger-transfer/repo/ledger-transfer"))
          .ledgerTransferRepository,
      ),
  },
  project: {
    titleSql: '"Project"."name"::text',
    load: async () =>
      pluginFromBinding(
        "project",
        (await import("~/server/domains/project/repo/repository"))
          .projectRepository,
      ),
    reports: () =>
      import("~/server/domains/project/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  task: {
    titleSql: '"Task"."name"::text',
    load: async () =>
      pluginFromBinding(
        "task",
        (await import("~/server/domains/task/repo/repository")).taskRepository,
      ),
    reports: () =>
      import("~/server/domains/task/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  vendor: {
    titleSql: '"Vendor"."name"::text',
    load: async () =>
      pluginFromBinding(
        "vendor",
        (await import("~/server/domains/vendor/repo/vendor.repository"))
          .vendorRepository,
      ),
    reports: () =>
      import("~/server/domains/vendor/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  purchase: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "purchase",
        (await import("~/server/domains/purchase/repo/purchase.repository"))
          .purchaseRepository,
      ),
    reports: () =>
      import("~/server/domains/purchase/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  financialAccount: {
    titleSql: '"FinancialAccount"."name"::text',
    load: async () =>
      pluginFromBinding(
        "financialAccount",
        (
          await import("~/server/domains/financial-account/repo/financial-account")
        ).financialAccountRepository,
      ),
    reports: () =>
      import("~/server/domains/financial-account/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  financialTransaction: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "financialTransaction",
        (
          await import("~/server/domains/financial-transaction/repo/financial-transaction")
        ).financialTransactionRepository,
      ),
    reports: () =>
      import("~/server/domains/financial-transaction/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  expense: {
    titleSql: '"Expense"."name"::text',
    load: async () =>
      pluginFromBinding(
        "expense",
        (await import("~/server/domains/expense/repo/repository"))
          .expenseRepository,
      ),
    reports: () =>
      import("~/server/domains/expense/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  image: {
    titleSql: '"Image"."filename"::text',
    load: async () =>
      pluginFromBinding(
        "image",
        (await import("~/server/domains/image/repo/image.repository"))
          .imageRepository,
      ),
    reports: () =>
      import("~/server/domains/image/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  planting: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "planting",
        (await import("~/server/domains/garden/repo/repository"))
          .plantingRepository,
      ),
  },
  gardenEntry: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "gardenEntry",
        (await import("~/server/domains/garden/repo/repository"))
          .gardenEntryRepository,
      ),
  },
  vendorAccount: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "vendorAccount",
        (await import("~/server/domains/vendor-account/repo/vendor-account"))
          .vendorAccountRepository,
      ),
    reports: () =>
      import("~/server/domains/vendor-account/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  productCategory: {
    titleSql: '"ProductCategory"."name"::text',
    load: async () =>
      pluginFromBinding(
        "productCategory",
        (
          await import("~/server/domains/product-category/repo/product-category")
        ).productCategoryRepository,
      ),
  },
  run: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "run",
        (await import("~/server/domains/run/repo/run")).runRepository,
      ),
    reports: () =>
      import("~/server/domains/run/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  device: {
    titleSql: '"Device"."name"::text',
    load: async () =>
      pluginFromBinding(
        "device",
        (await import("~/server/domains/device/repo/device")).deviceRepository,
      ),
  },
  deviceInstall: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "deviceInstall",
        (await import("~/server/domains/device/repo/device-install"))
          .deviceInstallRepository,
      ),
    reports: () =>
      import("~/server/domains/device/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  plant: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "plant",
        (await import("~/server/domains/plant/repo/plant.repository"))
          .plantRepository,
      ),
  },
  spendingCategory: {
    titleSql: '"SpendingCategory"."name"::text',
    load: async () =>
      pluginFromBinding(
        "spendingCategory",
        (
          await import("~/server/domains/spending-category/repo/spending-category")
        ).spendingCategoryRepository,
      ),
  },
  email: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "email",
        (await import("~/server/domains/email/repo/email")).emailRepository,
      ),
    reports: () =>
      import("~/server/domains/email/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  imageJob: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "imageJob",
        (await import("~/server/domains/image-job/repo")).imageJobRepository,
      ),
    reports: () =>
      import("~/server/domains/image-job/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  sourceTransactionRecord: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "sourceTransactionRecord",
        (
          await import("~/server/domains/transaction-import/repo/source-transaction-record")
        ).sourceTransactionRecordRepository,
      ),
    reports: () =>
      import("~/server/domains/transaction-import/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  transactionImport: {
    titleSql: '"TransactionImport"."label"::text',
    load: async () =>
      pluginFromBinding(
        "transactionImport",
        (
          await import("~/server/domains/transaction-import/repo/entity-repositories")
        ).transactionImportRepository,
      ),
    reports: () =>
      import("~/server/domains/transaction-import/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  shipment: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "shipment",
        (await import("~/server/domains/shipment/repo/entity-repository"))
          .shipmentRepository,
      ),
    reports: () =>
      import("~/server/domains/shipment/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  shopOrder: {
    titleSql: '"ShopOrder"."displayName"::text',
    load: async () =>
      pluginFromBinding(
        "shopOrder",
        (await import("~/server/domains/shop/repo/shop-order-read"))
          .shopOrderRepository,
      ),
    reports: () =>
      import("~/server/domains/shop/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
} as const satisfies PluginLoaderMap;

const loadedPlugins = new Map<string, Promise<EntityServerPlugin>>();

/** Lazily load and memoize one entity's server plugin. */
function loadEntityServerPlugin<E extends EntityKernelEntity>(
  entity: E,
): Promise<EntityServerPlugin<E>> {
  let pending = loadedPlugins.get(entity);
  if (!pending) {
    pending = ENTITY_SERVER_PLUGIN_LOADERS[entity].load().catch((error) => {
      loadedPlugins.delete(entity);
      throw error;
    });
    loadedPlugins.set(entity, pending);
  }
  // SAFETY: `entity` indexes its exact entry in `ENTITY_SERVER_PLUGIN_LOADERS`.
  return pending as Promise<EntityServerPlugin<E>>;
}

/** Lazily load one entity's list scaffold without loading sibling repositories. */
export async function loadEntityScaffold<E extends EntityKernelEntity>(
  entity: E,
) {
  return (await loadEntityServerPlugin(entity)).scaffold;
}

// SAFETY: `ENTITY_SERVER_PLUGIN_LOADERS` satisfies `PluginLoaderMap` whose keys are `EntityKernelEntity`.
const PLUGIN_ENTITIES = Object.keys(
  ENTITY_SERVER_PLUGIN_LOADERS,
) as EntityKernelEntity[];

const readBindingEntries = new Map<string, EntityReadBindingEntry>(
  PLUGIN_ENTITIES.map((entity) => {
    const loader = ENTITY_SERVER_PLUGIN_LOADERS[entity];
    const loadPlugin = () => loadEntityServerPlugin(entity);
    return [
      entity,
      {
        load: () => loadPlugin().then(({ binding }) => binding),
        title:
          loader.titleSql === null
            ? async () => (await loadPlugin()).scaffold.title()
            : () => sql.raw(loader.titleSql),
        fieldReads: async (db, codes, keys) =>
          (await loadPlugin()).scaffold.fieldReads(db, codes, keys),
      } satisfies EntityReadBindingEntry,
    ];
  }),
);

/** Lazy per-entity repository read binding lookup backed by `ENTITY_SERVER_PLUGIN_LOADERS`. */
export function repositoryReadBinding(entity: Entity): EntityReadBindingEntry {
  const binding = readBindingEntries.get(entity);
  if (!binding) throw new Error(`No repository read binding for ${entity}`);
  return binding;
}

/** Lazy per-entity report binding loaders backed by `ENTITY_SERVER_PLUGIN_LOADERS`. */
export const ENTITY_REPORT_BINDINGS: Readonly<
  Partial<Record<EntityKernelEntity, () => Promise<EntityReportBindingRecord>>>
> = Object.fromEntries(
  Object.entries(ENTITY_SERVER_PLUGIN_LOADERS).flatMap(([entity, loader]) =>
    "reports" in loader && loader.reports
      ? [[entity, loader.reports] as const]
      : [],
  ),
);

/* -------------------------------------------------------------------------- */
/* Lazy domain hooks for server core (`entity-kernel/` and `generic/`)        */
/* -------------------------------------------------------------------------- */

/** Resolve the authenticated actor's linked member LedgerParty lazily. */
export async function resolveCurrentMemberLedgerParty(
  db: Database | DrizzleTransaction,
  actorContext: ActorContext,
) {
  const { currentMemberLedgerParty } =
    await import("~/server/domains/ledger-party/repo/current-member-party");
  return currentMemberLedgerParty(db, actorContext);
}

/** Promote staged R2 uploads before a gallery write transaction opens. */
export async function runWithStagedUploads<T>(
  db: Database,
  pendingImageIds: readonly string[],
  target: { entityKind: AttachableImageEntity; folder: string },
  write: (adopt: (transactionDb: Database) => Promise<void>) => Promise<T>,
): Promise<T> {
  const { withStagedUploads } =
    await import("~/server/domains/image/repo/staged-upload-promotion");
  return withStagedUploads(db, pendingImageIds, target, write);
}

/** Lazy loader for domain gallery sync used by ordinary repository writers. */
export async function loadImageWriteHooks() {
  const { syncEntityImages } =
    await import("~/server/domains/image/repo/entity-image-sync");
  return { syncEntityImages };
}

/** Lazy loader for product-category feature hierarchy SQL predicate. */
export async function loadCategoryFeatureInSql(): Promise<
  (
    categoryIdExpr: SQL,
    features: readonly ProductCategoryFeature[],
  ) => SQL<boolean>
> {
  const { categoryFeatureInSql } =
    await import("~/server/domains/product-category/repo/category-feature");
  return categoryFeatureInSql;
}

/** Lazy loader for domain hooks consumed by entity display-image resolution. */
export async function loadDisplayImageDomainHooks() {
  const [
    { effectiveExpenseProjectSql },
    { sourceTransactionDisplayImages },
    { loadImageRepresentations },
    { hydrateImageReadProjection },
  ] = await Promise.all([
    import("~/server/domains/expense/repo/expense-inheritance"),
    import("~/server/domains/transaction-import/repo/display-image-source"),
    import("~/server/domains/image-processing/repo/image-processing"),
    import("~/server/domains/image/repo/image-read-projection"),
  ]);
  return {
    effectiveExpenseProjectSql,
    sourceTransactionDisplayImages,
    loadImageRepresentations,
    hydrateImageReadProjection,
  };
}

/** Lazy loader for image read projection hydration (shared with list projections). */
export async function loadImageReadHooks() {
  const { hydrateImageReadProjection } =
    await import("~/server/domains/image/repo/image-read-projection");
  return { hydrateImageReadProjection };
}

/** Lazy loader for generic server-core domain hooks (detail, removal, list, search, reporting, activity). */
export async function loadExpenseAnalyticsHooks() {
  const { expenseMonthlySummary } =
    await import("~/server/domains/expense/repo/analytics");
  return { expenseMonthlySummary };
}

export async function loadRemovalDomainHooks() {
  const [
    { mergePhotoRunImages },
    { imageJoinColumnFor, reapUnreferencedImages },
  ] = await Promise.all([
    import("~/server/domains/run/repo/run-target-merge"),
    import("~/server/domains/image/repo/image"),
  ]);
  return { mergePhotoRunImages, imageJoinColumnFor, reapUnreferencedImages };
}

export async function loadLocationTreeHooks() {
  const { loadLocationAncestors } =
    await import("~/server/domains/location/repo/tree");
  return { loadLocationAncestors };
}

export async function loadSearchDomainHooks() {
  const { loadSelectedDescriptions } =
    await import("~/server/domains/image/repo/image-description-selection");
  return { loadSelectedDescriptions };
}

export async function loadRunDetailHooks() {
  const { readRunSteps } = await import("~/server/domains/run/repo/run-step");
  return { readRunSteps };
}

export async function loadImageExecutionReceiptHooks() {
  const [{ appendExecutionReceipt }, { latestImageExecutionReceipt }] =
    await Promise.all([
      import("~/server/domains/image-processing/repo/execution-receipt-write"),
      import("~/server/domains/image-processing/repo/execution-receipts"),
    ]);
  return { appendExecutionReceipt, latestImageExecutionReceipt };
}

export async function loadAuditDigestHooks() {
  const { readActivitySince } =
    await import("~/server/domains/observability/repo/activity-digest");
  return { readActivitySince };
}

export async function loadDerivedCatchUpDomainHooks() {
  const {
    MEAL_RECIPE_DECISION_TOTALS_COMPUTE,
    enumerateStaleMealRecipeDecisionTotals,
  } = await import("~/server/domains/meal/repo/decision-totals");
  return {
    MEAL_RECIPE_DECISION_TOTALS_COMPUTE,
    enumerateStaleMealRecipeDecisionTotals,
  };
}

export async function loadPhotoEmbeddingDomainHooks() {
  const { fetchAnalysisRendition } =
    await import("~/server/domains/image/repo/analysis-rendition");
  return { fetchAnalysisRendition };
}

export async function loadEntityReportDomainHooks() {
  const [
    { getPreferredImageDescriptions },
    { readImageById },
    { readImageIdentification },
    { getRecipeUsagesForIngredient },
    { readLocationAiDescription },
    { listRunTargetOutcomes },
    { productSellerPurchasesSql },
  ] = await Promise.all([
    import("~/server/domains/image-processing/repo/image-processing"),
    import("~/server/domains/image/repo/image"),
    import("~/server/domains/image/repo/image-identification"),
    import("~/server/domains/ingredient/repo/recipe-usages"),
    import("~/server/domains/location/repo/ai-description"),
    import("~/server/domains/run/repo/run-target"),
    import("~/server/domains/product/repo/product-counterparties"),
  ]);
  return {
    getPreferredImageDescriptions,
    readImageById,
    readImageIdentification,
    getRecipeUsagesForIngredient,
    readLocationAiDescription,
    listRunTargetOutcomes,
    productSellerPurchasesSql,
  };
}

export async function loadConversionCoverageHooks() {
  const {
    getProductConversionCoverageFreshness,
    loadProductConversionCoverageProjection,
    writeProductConversionCoverageProjection,
  } = await import("~/server/domains/product/repo/conversion-coverage");
  return {
    getProductConversionCoverageFreshness,
    loadProductConversionCoverageProjection,
    writeProductConversionCoverageProjection,
  };
}

export async function loadProblemDiagnosticHooks() {
  const [{ readCachedUpcLookups }, { projectAttention }] = await Promise.all([
    import("~/server/domains/product/repo/upc-lookup-cache"),
    import("~/server/domains/project/repo/lookup"),
  ]);
  return { readCachedUpcLookups, projectAttention };
}

export async function loadProblemServiceHooks() {
  const [
    { countCullablePendingImages },
    { findOrCreateIngredient },
    { countProductsWithNoImagesWithGtin },
    { foodLookupParamFromProduct },
    { countStaleRecipeTotals },
    { batchEnrichWithFood },
  ] = await Promise.all([
    import("~/server/domains/image/repo/image"),
    import("~/server/domains/ingredient/repo/crud"),
    import("~/server/domains/product/repo/analytics"),
    import("~/server/domains/product/repo/helpers"),
    import("~/server/domains/recipe/repo/totals"),
    import("~/server/domains/usda-food/repo/usda-helpers"),
  ]);
  return {
    countCullablePendingImages,
    findOrCreateIngredient,
    countProductsWithNoImagesWithGtin,
    foodLookupParamFromProduct,
    countStaleRecipeTotals,
    batchEnrichWithFood,
  };
}

export async function loadProblemWorkflowHooks() {
  const [{ deleteIngredients }, { deleteProducts }] = await Promise.all([
    import("~/server/domains/ingredient/repo/deletion"),
    import("~/server/domains/product/repo/crud"),
  ]);
  return { deleteIngredients, deleteProducts };
}

export async function loadFinancialProblemHooks() {
  const { incompleteTransactionImportsSql } =
    await import("~/server/domains/transaction-import/repo/incomplete-imports");
  return { incompleteTransactionImportsSql };
}

export async function loadIntegrityProblemHooks() {
  const { emailLinkDecisionsForPurchasesSql } =
    await import("~/server/domains/email/repo/email-decision-sql");
  return { emailLinkDecisionsForPurchasesSql };
}

export async function loadVendorDuplicateProblemHooks() {
  const { readDistinctVendorPairs, vendorPair } =
    await import("~/server/domains/vendor/repo/vendor-name-match");
  return { readDistinctVendorPairs, vendorPair };
}

export async function loadProductProblemHooks() {
  const [
    { categoryFeatureSql },
    { loadAllGtins, loadPrimaryGtins, productHasAnyGtin },
    { loadProductOwnershipTimelines },
    { loadProductPricing },
    { unitMappingSides },
    { loadProjectDateWindows },
    { buildTimelineGates },
  ] = await Promise.all([
    import("~/server/domains/product-category/repo/category-feature"),
    import("~/server/domains/product/repo/gtin"),
    import("~/server/domains/product/repo/ownership"),
    import("~/server/domains/product/repo/pricing"),
    import("~/server/domains/product/repo/unit-mappings"),
    import("~/server/domains/project/repo/subtree"),
    import("~/server/domains/project/repo/tools"),
  ]);
  return {
    categoryFeatureSql,
    loadAllGtins,
    loadPrimaryGtins,
    productHasAnyGtin,
    loadProductOwnershipTimelines,
    loadProductPricing,
    unitMappingSides,
    loadProjectDateWindows,
    buildTimelineGates,
  };
}

export async function loadRelatedViewDomainHooks() {
  const { expenseDerivedReadSql, expenseProjectCandidateIdsSql } =
    await import("~/server/domains/expense/repo/expense-derived-read");
  return { expenseDerivedReadSql, expenseProjectCandidateIdsSql };
}

export async function loadDataQualityExceptionHooks() {
  const [
    { upsertNeedsYouQuestion },
    { verifyMemberSessionRun },
    { insertOperation, readOperation },
  ] = await Promise.all([
    import("~/server/domains/needs-you/repo/needs-you"),
    import("~/server/domains/run/repo/member-session"),
    import("~/server/domains/run/repo/run-operation"),
  ]);
  return {
    upsertNeedsYouQuestion,
    verifyMemberSessionRun,
    insertOperation,
    readOperation,
  };
}

export async function loadProvenanceAdapter(
  entity: "product" | "purchase" | "expense" | "inventory",
) {
  switch (entity) {
    case "product":
      return (await import("~/server/domains/product/repo/provenance"))
        .loadProductProvenance;
    case "purchase":
      return (await import("~/server/domains/purchase/repo/provenance"))
        .loadPurchaseProvenance;
    case "expense":
      return (await import("~/server/domains/expense/repo/provenance"))
        .loadExpenseProvenance;
    case "inventory":
      return (await import("~/server/domains/inventory/repo/provenance"))
        .loadInventoryProvenance;
  }
}

export async function loadFieldExplanationEvidenceHooks() {
  const { cookbookSourceRecipeCountSql } =
    await import("~/server/domains/cookbook/repo/cookbook-source-count");
  return { cookbookSourceRecipeCountSql };
}

export async function loadResetSourceDomainHooks() {
  const [
    { readExpenseById },
    { expenseSpendingCategoryResolutionSql },
    { resolveDraftExpenseFields },
    {
      inventoryAcquisitionPurchaseResetResolution,
      inventoryOwnerResetResolution,
    },
    { effectiveProductPriceSql },
    {
      financialTransactionEvidenceFieldResolutionsSql,
      purchaseEvidenceFieldResolutionsSql,
      vendorEvidenceFieldResolutionsSql,
    },
    { effectiveRecipeServingsSql },
  ] = await Promise.all([
    import("~/server/domains/expense/repo/crud"),
    import("~/server/domains/expense/repo/expense-category-resolution"),
    import("~/server/domains/expense/repo/expense-inheritance"),
    import("~/server/domains/inventory/repo/ownership"),
    import("~/server/domains/product/repo/pricing"),
    import("~/server/domains/purchase/repo/purchase-evidence-policy"),
    import("~/server/domains/recipe/repo/servings"),
  ]);
  return {
    readExpenseById,
    expenseSpendingCategoryResolutionSql,
    resolveDraftExpenseFields,
    inventoryAcquisitionPurchaseResetResolution,
    inventoryOwnerResetResolution,
    effectiveProductPriceSql,
    financialTransactionEvidenceFieldResolutionsSql,
    purchaseEvidenceFieldResolutionsSql,
    vendorEvidenceFieldResolutionsSql,
    effectiveRecipeServingsSql,
  };
}

export async function loadResolutionContributorHooks() {
  const [
    { readExpense },
    { loadExpenseSpendingCategoryEvidence },
    { effectiveExpenseProjectSql },
    { expenseJointAllocationSql },
    {
      inventoryAcquisitionPurchaseResolution,
      loadInheritedProductSteps,
      loadInventoryOwnershipTraces,
      inventoryOwnerResolution,
    },
    { kitAncestorCteSql },
    {
      linkedPurchaseItemizationExpectationSql,
      linkedPurchaseItemizationSourceSql,
      purchaseEvidenceFieldResolutionsSql,
      vendorItemizationPolicySql,
    },
  ] = await Promise.all([
    import("~/server/domains/expense/repo/crud"),
    import("~/server/domains/expense/repo/expense-category-resolution"),
    import("~/server/domains/expense/repo/expense-inheritance"),
    import("~/server/domains/expense/repo/expense-project-allocation"),
    import("~/server/domains/inventory/repo/ownership"),
    import("~/server/domains/product/repo/kit-projection"),
    import("~/server/domains/purchase/repo/purchase-evidence-policy"),
  ]);
  return {
    readExpense,
    loadExpenseSpendingCategoryEvidence,
    effectiveExpenseProjectSql,
    expenseJointAllocationSql,
    inventoryAcquisitionPurchaseResolution,
    loadInheritedProductSteps,
    loadInventoryOwnershipTraces,
    inventoryOwnerResolution,
    kitAncestorCteSql,
    linkedPurchaseItemizationExpectationSql,
    linkedPurchaseItemizationSourceSql,
    purchaseEvidenceFieldResolutionsSql,
    vendorItemizationPolicySql,
  };
}

export async function loadMcpAuthHooks() {
  const { PURCHASE_AGENT_OAUTH_CLIENT_ID, verifyPurchaseAgentDelegation } =
    await import("~/server/domains/run/repo/agent-auth");
  return { PURCHASE_AGENT_OAUTH_CLIENT_ID, verifyPurchaseAgentDelegation };
}

export async function loadMcpPiControlHooks() {
  const { assertPiControl } =
    await import("~/server/domains/run/repo/agent-capabilities");
  return { assertPiControl };
}

export async function loadMcpKernelActionHooks() {
  const [
    { previewFinancialTransactionMerge },
    { resolveWithProductCandidatesWorkflow },
    { resolveOrCreatePlants },
    { resolveProductNames },
    { previewVendorMerge, resolveVendorNames },
  ] = await Promise.all([
    import("~/server/domains/financial-transaction/repo/merge-financial-transactions"),
    import("~/server/domains/ingredient/repo/resolve-with-candidates"),
    import("~/server/domains/plant/repo/plant"),
    import("~/server/domains/product/repo/resolve-names"),
    import("~/server/domains/vendor/repo/vendor"),
  ]);
  return {
    previewFinancialTransactionMerge,
    resolveWithProductCandidatesWorkflow,
    resolveOrCreatePlants,
    resolveProductNames,
    previewVendorMerge,
    resolveVendorNames,
  };
}

export async function loadPurchaseAgentProtocolHooks() {
  const { completeOperation, failOperation, insertOperation, readOperation } =
    await import("~/server/domains/run/repo/run-operation");
  return { completeOperation, failOperation, insertOperation, readOperation };
}

export async function loadEmailQualityCheckHooks() {
  const { emailLinkedSql, historyHeldEmailSql } =
    await import("~/server/domains/email/repo/email-sql");
  return { emailLinkedSql, historyHeldEmailSql };
}

export async function loadExpenseQualityCheckHooks() {
  const [{ expenseDerivedReadSql }, { expenseProductExpectedSql }] =
    await Promise.all([
      import("~/server/domains/expense/repo/expense-derived-read"),
      import("~/server/domains/purchase/repo/purchase-evidence-policy"),
    ]);
  return { expenseDerivedReadSql, expenseProductExpectedSql };
}

export async function loadFinancialTransactionQualityCheckHooks() {
  const [
    { allocationIntegrityDefectSql },
    {
      financialTransactionBookingSql,
      financialTransactionCoverageAxisSql,
      financialTransactionItemizationExpectationSql,
      financialTransactionRequiresBookingSql,
    },
  ] = await Promise.all([
    import("~/server/domains/financial-transaction/repo/financial-allocation-integrity"),
    import("~/server/domains/purchase/repo/purchase-evidence-policy"),
  ]);
  return {
    allocationIntegrityDefectSql,
    financialTransactionBookingSql,
    financialTransactionCoverageAxisSql,
    financialTransactionItemizationExpectationSql,
    financialTransactionRequiresBookingSql,
  };
}

export async function loadIngredientQualityCheckHooks() {
  const [{ loadProductPricing }, { getProductUnitMappingsByProductIds }] =
    await Promise.all([
      import("~/server/domains/product/repo/pricing"),
      import("~/server/domains/product/repo/unit-mappings"),
    ]);
  return { loadProductPricing, getProductUnitMappingsByProductIds };
}

export async function loadProductCategoryQualityCheckHooks() {
  const { categoryMappingSql } =
    await import("~/server/domains/product-category/repo/category-connections");
  return { categoryMappingSql };
}

export async function loadPurchaseQualityCheckHooks() {
  const [
    { emailLinkDecisionsForPurchasesSql },
    {
      hasExplainedPartialSettlement,
      partialSettlementProofTotalSql,
      allocationIntegrityDefectSql,
      postedRefundPredicate,
      settlementReferencePredicate,
      vendorExpenseAggregate,
    },
    {
      purchaseMailMembersFromPartiesSql,
      purchaseMembersSql,
      purchasePayingAccountIdsSql,
      settlementPartyConflictSql,
    },
    { acceptedOrdersBoundToSql },
    {
      purchaseItemizationExpectationSql,
      purchaseHasItemizationSql,
      purchaseHasPrimaryDocumentSql,
    },
  ] = await Promise.all([
    import("~/server/domains/email/repo/email-decision-sql"),
    import("~/server/domains/financial-transaction/repo/financial-reconciliation"),
    import("~/server/domains/financial-transaction/repo/settlement-conflicts"),
    import("~/server/domains/purchase-money/repo/accepted-order-read"),
    import("~/server/domains/purchase/repo/purchase-evidence-policy"),
  ]);
  return {
    emailLinkDecisionsForPurchasesSql,
    hasExplainedPartialSettlement,
    partialSettlementProofTotalSql,
    allocationIntegrityDefectSql,
    postedRefundPredicate,
    settlementReferencePredicate,
    vendorExpenseAggregate,
    purchaseMailMembersFromPartiesSql,
    purchaseMembersSql,
    purchasePayingAccountIdsSql,
    settlementPartyConflictSql,
    acceptedOrdersBoundToSql,
    purchaseItemizationExpectationSql,
    purchaseHasItemizationSql,
    purchaseHasPrimaryDocumentSql,
  };
}

export async function loadShipmentQualityCheckHooks() {
  const {
    reconcileShipmentTimeline,
    shipmentEventSummary,
    shipmentMilestones,
  } = await import("~/server/domains/shipment/repo/timeline");
  return {
    reconcileShipmentTimeline,
    shipmentEventSummary,
    shipmentMilestones,
  };
}

export async function loadProductQualityCheckHooks() {
  const [
    { orphanedProductCondition },
    { loadProductPricing },
    { getProductUnitMappingsByProductIds },
  ] = await Promise.all([
    import("~/server/domains/product/repo/orphan-condition"),
    import("~/server/domains/product/repo/pricing"),
    import("~/server/domains/product/repo/unit-mappings"),
  ]);
  return {
    orphanedProductCondition,
    loadProductPricing,
    getProductUnitMappingsByProductIds,
  };
}

export async function loadRunQualityCheckHooks() {
  const { acceptedOrderLinesForObservationsSql } =
    await import("~/server/domains/purchase-money/repo/accepted-order-read");
  return { acceptedOrderLinesForObservationsSql };
}

export async function loadPiWriteScopeAuthHooks() {
  const { findActivePurchaseAgentGrant } =
    await import("~/server/domains/run/repo/agent-auth");
  return { findActivePurchaseAgentGrant };
}

export async function loadPiWriteScopeMailHooks() {
  const [
    { readEmailPurchaseAssociations },
    { RETAINED_MAIL_PROVIDERS },
    { normalizeOrderKey },
    { resolveOrderShipmentTargets },
  ] = await Promise.all([
    import("~/server/domains/email/repo/email-purchase-associations"),
    import("~/server/domains/mail/repo/retained-mail"),
    import("~/server/domains/purchase-money/policy/order-identity"),
    import("~/server/domains/shipment/repo/delivery-state"),
  ]);
  return {
    readEmailPurchaseAssociations,
    RETAINED_MAIL_PROVIDERS,
    normalizeOrderKey,
    resolveOrderShipmentTargets,
  };
}

export async function loadPiWriteScopePhotoHooks() {
  const [{ readRemainingPhotoRunContext }, { readOfferedPhotoPage }] =
    await Promise.all([
      import("~/server/domains/photo-import/repo/run/proposals"),
      import("~/server/domains/photo-import/repo/run/run-state"),
    ]);
  return { readRemainingPhotoRunContext, readOfferedPhotoPage };
}

export async function loadPiWriteScopeProductMergeHooks() {
  const [
    { readEmailAcceptedSourceOrders },
    { previewMergeProducts },
    { loadProductIdentifierClaims },
  ] = await Promise.all([
    import("~/server/domains/email/repo/email-purchase-associations"),
    import("~/server/domains/product/repo/merge"),
    import("~/server/domains/product/repo/product-identity-claims"),
  ]);
  return {
    readEmailAcceptedSourceOrders,
    previewMergeProducts,
    loadProductIdentifierClaims,
  };
}

export async function loadPiWriteScopeSettlementHooks() {
  const [{ readEmailAcceptedSourceOrders }, { provenEmailSettlement }] =
    await Promise.all([
      import("~/server/domains/email/repo/email-purchase-associations"),
      import("~/server/domains/purchase-money/repo/settlement-proof"),
    ]);
  return { readEmailAcceptedSourceOrders, provenEmailSettlement };
}

export async function loadPiWriteScopeCommitHooks() {
  const [
    { externalIdKey, findProductsByExternalIds },
    { lookupProductIdentifierSources },
    { loadSellerVendor, proveOrderLine },
    { lineIdentifierRequests },
  ] = await Promise.all([
    import("~/server/domains/product/repo/find-by-external-ids"),
    import("~/server/domains/product/repo/product-identifier-source"),
    import("~/server/domains/purchase-import/repo/order-line-proof"),
    import("~/server/domains/purchase-money/repo/writer-decisions"),
  ]);
  return {
    externalIdKey,
    findProductsByExternalIds,
    lookupProductIdentifierSources,
    loadSellerVendor,
    proveOrderLine,
    lineIdentifierRequests,
  };
}

export async function loadReceiptProductAutoCreateHooks() {
  const { ensureReceiptLineProducts } =
    await import("~/server/domains/purchase-import/repo/receipt-product-auto-create");
  return { ensureReceiptLineProducts };
}
