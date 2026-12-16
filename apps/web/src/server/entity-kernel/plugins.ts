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
        (await import("~/domains/product/server/repo/repository"))
          .productRepository,
      ),
    reports: () =>
      import("~/domains/product/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  recipe: {
    titleSql: '"Recipe"."name"::text',
    load: async () =>
      pluginFromBinding(
        "recipe",
        (await import("~/domains/recipe/server/repo/repository"))
          .recipeRepository,
      ),
    reports: () =>
      import("~/domains/recipe/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  ingredient: {
    titleSql: '"Ingredient"."name"::text',
    load: async () =>
      pluginFromBinding(
        "ingredient",
        (await import("~/domains/ingredient/server/repo/repository"))
          .ingredientRepository,
      ),
    reports: () =>
      import("~/domains/ingredient/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  cookbook: {
    titleSql: '"Cookbook"."name"::text',
    load: async () =>
      pluginFromBinding(
        "cookbook",
        (await import("~/domains/cookbook/server/repo/cookbook.repository"))
          .cookbookRepository,
      ),
    reports: () =>
      import("~/domains/cookbook/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  location: {
    titleSql: '"Location"."name"::text',
    load: async () =>
      pluginFromBinding(
        "location",
        (await import("~/domains/location/server/repo/repository"))
          .locationRepository,
      ),
    reports: () =>
      import("~/domains/location/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  inventory: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "inventory",
        (await import("~/domains/inventory/server/repo/repository"))
          .inventoryRepository,
      ),
  },
  meal: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "meal",
        (await import("~/domains/meal/server/repo/repository")).mealRepository,
      ),
    reports: () =>
      import("~/domains/meal/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  ledgerParty: {
    titleSql: '"LedgerParty"."name"::text',
    load: async () =>
      pluginFromBinding(
        "ledgerParty",
        (
          await import("~/domains/ledger-party/server/repo/ledger-party.repository")
        ).ledgerPartyRepository,
      ),
    reports: () =>
      import("~/domains/ledger-party/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  ledgerTransfer: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "ledgerTransfer",
        (await import("~/domains/ledger-transfer/server/repo/ledger-transfer"))
          .ledgerTransferRepository,
      ),
  },
  project: {
    titleSql: '"Project"."name"::text',
    load: async () =>
      pluginFromBinding(
        "project",
        (await import("~/domains/project/server/repo/repository"))
          .projectRepository,
      ),
    reports: () =>
      import("~/domains/project/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  task: {
    titleSql: '"Task"."name"::text',
    load: async () =>
      pluginFromBinding(
        "task",
        (await import("~/domains/task/server/repo/repository")).taskRepository,
      ),
    reports: () =>
      import("~/domains/task/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  vendor: {
    titleSql: '"Vendor"."name"::text',
    load: async () =>
      pluginFromBinding(
        "vendor",
        (await import("~/domains/vendor/server/repo/vendor.repository"))
          .vendorRepository,
      ),
    reports: () =>
      import("~/domains/vendor/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  purchase: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "purchase",
        (await import("~/domains/purchase/server/repo/purchase.repository"))
          .purchaseRepository,
      ),
    reports: () =>
      import("~/domains/purchase/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  financialAccount: {
    titleSql: '"FinancialAccount"."name"::text',
    load: async () =>
      pluginFromBinding(
        "financialAccount",
        (
          await import("~/domains/financial-account/server/repo/financial-account")
        ).financialAccountRepository,
      ),
    reports: () =>
      import("~/domains/financial-account/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  financialTransaction: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "financialTransaction",
        (
          await import("~/domains/financial-transaction/server/repo/financial-transaction")
        ).financialTransactionRepository,
      ),
    reports: () =>
      import("~/domains/financial-transaction/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  expense: {
    titleSql: '"Expense"."name"::text',
    load: async () =>
      pluginFromBinding(
        "expense",
        (await import("~/domains/expense/server/repo/repository"))
          .expenseRepository,
      ),
    reports: () =>
      import("~/domains/expense/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  image: {
    titleSql: '"Image"."filename"::text',
    load: async () =>
      pluginFromBinding(
        "image",
        (await import("~/domains/image/server/repo/image.repository"))
          .imageRepository,
      ),
    reports: () =>
      import("~/domains/image/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  planting: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "planting",
        (await import("~/domains/garden/server/repo/repository"))
          .plantingRepository,
      ),
  },
  gardenEntry: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "gardenEntry",
        (await import("~/domains/garden/server/repo/repository"))
          .gardenEntryRepository,
      ),
  },
  vendorAccount: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "vendorAccount",
        (await import("~/domains/vendor-account/server/repo/vendor-account"))
          .vendorAccountRepository,
      ),
    reports: () =>
      import("~/domains/vendor-account/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  productCategory: {
    titleSql: '"ProductCategory"."name"::text',
    load: async () =>
      pluginFromBinding(
        "productCategory",
        (
          await import("~/domains/product-category/server/repo/product-category")
        ).productCategoryRepository,
      ),
  },
  run: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "run",
        (await import("~/domains/run/server/repo/run")).runRepository,
      ),
    reports: () =>
      import("~/domains/run/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  device: {
    titleSql: '"Device"."name"::text',
    load: async () =>
      pluginFromBinding(
        "device",
        (await import("~/domains/device/server/repo/device")).deviceRepository,
      ),
  },
  deviceInstall: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "deviceInstall",
        (await import("~/domains/device/server/repo/device-install"))
          .deviceInstallRepository,
      ),
    reports: () =>
      import("~/domains/device/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  plant: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "plant",
        (await import("~/domains/plant/server/repo/plant.repository"))
          .plantRepository,
      ),
  },
  spendingCategory: {
    titleSql: '"SpendingCategory"."name"::text',
    load: async () =>
      pluginFromBinding(
        "spendingCategory",
        (
          await import("~/domains/spending-category/server/repo/spending-category")
        ).spendingCategoryRepository,
      ),
  },
  email: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "email",
        (await import("~/domains/email/server/repo/email")).emailRepository,
      ),
    reports: () =>
      import("~/domains/email/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  imageJob: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "imageJob",
        (await import("~/domains/image-job/server/repo")).imageJobRepository,
      ),
    reports: () =>
      import("~/domains/image-job/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  sourceTransactionRecord: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "sourceTransactionRecord",
        (
          await import("~/domains/transaction-import/server/repo/source-transaction-record")
        ).sourceTransactionRecordRepository,
      ),
    reports: () =>
      import("~/domains/transaction-import/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  transactionImport: {
    titleSql: '"TransactionImport"."label"::text',
    load: async () =>
      pluginFromBinding(
        "transactionImport",
        (
          await import("~/domains/transaction-import/server/repo/entity-repositories")
        ).transactionImportRepository,
      ),
    reports: () =>
      import("~/domains/transaction-import/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  shipment: {
    titleSql: null,
    load: async () =>
      pluginFromBinding(
        "shipment",
        (await import("~/domains/shipment/server/repo/entity-repository"))
          .shipmentRepository,
      ),
    reports: () =>
      import("~/domains/shipment/server/repo/report-bindings").then(
        (m) => m.reportBindings,
      ),
  },
  shopOrder: {
    titleSql: '"ShopOrder"."displayName"::text',
    load: async () =>
      pluginFromBinding(
        "shopOrder",
        (await import("~/domains/shop/server/repo/shop-order-read"))
          .shopOrderRepository,
      ),
    reports: () =>
      import("~/domains/shop/server/repo/report-bindings").then(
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
    await import("~/domains/ledger-party/server/repo/current-member-party");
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
    await import("~/domains/image/server/repo/staged-upload-promotion");
  return withStagedUploads(db, pendingImageIds, target, write);
}

/** Lazy loader for domain gallery sync used by ordinary repository writers. */
export async function loadImageWriteHooks() {
  const { syncEntityImages } =
    await import("~/domains/image/server/repo/entity-image-sync");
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
    await import("~/domains/product-category/server/repo/category-feature");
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
    import("~/domains/expense/server/repo/expense-inheritance"),
    import("~/domains/transaction-import/server/repo/display-image-source"),
    import("~/domains/image-processing/server/repo/image-processing"),
    import("~/domains/image/server/repo/image-read-projection"),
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
    await import("~/domains/image/server/repo/image-read-projection");
  return { hydrateImageReadProjection };
}

/** Lazy loader for generic server-core domain hooks (detail, removal, list, search, reporting, activity). */
export async function loadExpenseAnalyticsHooks() {
  const { expenseMonthlySummary } =
    await import("~/domains/expense/server/repo/analytics");
  return { expenseMonthlySummary };
}

export async function loadRemovalDomainHooks() {
  const [
    { mergePhotoRunImages },
    { imageJoinColumnFor, reapUnreferencedImages },
  ] = await Promise.all([
    import("~/domains/run/server/repo/run-target-merge"),
    import("~/domains/image/server/repo/image"),
  ]);
  return { mergePhotoRunImages, imageJoinColumnFor, reapUnreferencedImages };
}

export async function loadLocationTreeHooks() {
  const { loadLocationAncestors } =
    await import("~/domains/location/server/repo/tree");
  return { loadLocationAncestors };
}

export async function loadSearchDomainHooks() {
  const { loadSelectedDescriptions } =
    await import("~/domains/image/server/repo/image-description-selection");
  return { loadSelectedDescriptions };
}

export async function loadRunDetailHooks() {
  const { readRunSteps } = await import("~/domains/run/server/repo/run-step");
  return { readRunSteps };
}

export async function loadImageExecutionReceiptHooks() {
  const [{ appendExecutionReceipt }, { latestImageExecutionReceipt }] =
    await Promise.all([
      import("~/domains/image-processing/server/repo/execution-receipt-write"),
      import("~/domains/image-processing/server/repo/execution-receipts"),
    ]);
  return { appendExecutionReceipt, latestImageExecutionReceipt };
}

export async function loadAuditDigestHooks() {
  const { readActivitySince } =
    await import("~/domains/observability/server/repo/activity-digest");
  return { readActivitySince };
}

export async function loadDerivedCatchUpDomainHooks() {
  const {
    MEAL_RECIPE_DECISION_TOTALS_COMPUTE,
    enumerateStaleMealRecipeDecisionTotals,
  } = await import("~/domains/meal/server/repo/decision-totals");
  return {
    MEAL_RECIPE_DECISION_TOTALS_COMPUTE,
    enumerateStaleMealRecipeDecisionTotals,
  };
}

export async function loadPhotoEmbeddingDomainHooks() {
  const { fetchAnalysisRendition } =
    await import("~/domains/image/server/repo/analysis-rendition");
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
    import("~/domains/image-processing/server/repo/image-processing"),
    import("~/domains/image/server/repo/image"),
    import("~/domains/image/server/repo/image-identification"),
    import("~/domains/ingredient/server/repo/recipe-usages"),
    import("~/domains/location/server/repo/ai-description"),
    import("~/domains/run/server/repo/run-target"),
    import("~/domains/product/server/repo/product-counterparties"),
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
  } = await import("~/domains/product/server/repo/conversion-coverage");
  return {
    getProductConversionCoverageFreshness,
    loadProductConversionCoverageProjection,
    writeProductConversionCoverageProjection,
  };
}

export async function loadProblemDiagnosticHooks() {
  const [{ readCachedUpcLookups }, { projectAttention }] = await Promise.all([
    import("~/domains/product/server/repo/upc-lookup-cache"),
    import("~/domains/project/server/repo/lookup"),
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
    import("~/domains/image/server/repo/image"),
    import("~/domains/ingredient/server/repo/crud"),
    import("~/domains/product/server/repo/analytics"),
    import("~/domains/product/server/repo/helpers"),
    import("~/domains/recipe/server/repo/totals"),
    import("~/domains/usda-food/server/repo/usda-helpers"),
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
    import("~/domains/ingredient/server/repo/deletion"),
    import("~/domains/product/server/repo/crud"),
  ]);
  return { deleteIngredients, deleteProducts };
}

export async function loadFinancialProblemHooks() {
  const { incompleteTransactionImportsSql } =
    await import("~/domains/transaction-import/server/repo/incomplete-imports");
  return { incompleteTransactionImportsSql };
}

export async function loadIntegrityProblemHooks() {
  const { emailLinkDecisionsForPurchasesSql } =
    await import("~/domains/email/server/repo/email-decision-sql");
  return { emailLinkDecisionsForPurchasesSql };
}

export async function loadVendorDuplicateProblemHooks() {
  const { readDistinctVendorPairs, vendorPair } =
    await import("~/domains/vendor/server/repo/vendor-name-match");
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
    import("~/domains/product-category/server/repo/category-feature"),
    import("~/domains/product/server/repo/gtin"),
    import("~/domains/product/server/repo/ownership"),
    import("~/domains/product/server/repo/pricing"),
    import("~/domains/product/server/repo/unit-mappings"),
    import("~/domains/project/server/repo/subtree"),
    import("~/domains/project/server/repo/tools"),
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
    await import("~/domains/expense/server/repo/expense-derived-read");
  return { expenseDerivedReadSql, expenseProjectCandidateIdsSql };
}

export async function loadDataQualityExceptionHooks() {
  const [
    { upsertNeedsYouQuestion },
    { verifyMemberSessionRun },
    { insertOperation, readOperation },
  ] = await Promise.all([
    import("~/domains/needs-you/server/repo/needs-you"),
    import("~/domains/run/server/repo/member-session"),
    import("~/domains/run/server/repo/run-operation"),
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
      return (await import("~/domains/product/server/repo/provenance"))
        .loadProductProvenance;
    case "purchase":
      return (await import("~/domains/purchase/server/repo/provenance"))
        .loadPurchaseProvenance;
    case "expense":
      return (await import("~/domains/expense/server/repo/provenance"))
        .loadExpenseProvenance;
    case "inventory":
      return (await import("~/domains/inventory/server/repo/provenance"))
        .loadInventoryProvenance;
  }
}

export async function loadFieldExplanationEvidenceHooks() {
  const { cookbookSourceRecipeCountSql } =
    await import("~/domains/cookbook/server/repo/cookbook-source-count");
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
    import("~/domains/expense/server/repo/crud"),
    import("~/domains/expense/server/repo/expense-category-resolution"),
    import("~/domains/expense/server/repo/expense-inheritance"),
    import("~/domains/inventory/server/repo/ownership"),
    import("~/domains/product/server/repo/pricing"),
    import("~/domains/purchase/server/repo/purchase-evidence-policy"),
    import("~/domains/recipe/server/repo/servings"),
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
    import("~/domains/expense/server/repo/crud"),
    import("~/domains/expense/server/repo/expense-category-resolution"),
    import("~/domains/expense/server/repo/expense-inheritance"),
    import("~/domains/expense/server/repo/expense-project-allocation"),
    import("~/domains/inventory/server/repo/ownership"),
    import("~/domains/product/server/repo/kit-projection"),
    import("~/domains/purchase/server/repo/purchase-evidence-policy"),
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
    await import("~/domains/run/server/repo/agent-auth");
  return { PURCHASE_AGENT_OAUTH_CLIENT_ID, verifyPurchaseAgentDelegation };
}

export async function loadMcpPiControlHooks() {
  const { assertPiControl } =
    await import("~/domains/run/server/repo/agent-capabilities");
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
    import("~/domains/financial-transaction/server/repo/merge-financial-transactions"),
    import("~/domains/ingredient/server/repo/resolve-with-candidates"),
    import("~/domains/plant/server/repo/plant"),
    import("~/domains/product/server/repo/resolve-names"),
    import("~/domains/vendor/server/repo/vendor"),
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
    await import("~/domains/run/server/repo/run-operation");
  return { completeOperation, failOperation, insertOperation, readOperation };
}

export async function loadEmailQualityCheckHooks() {
  const { emailLinkedSql, historyHeldEmailSql } =
    await import("~/domains/email/server/repo/email-sql");
  return { emailLinkedSql, historyHeldEmailSql };
}

export async function loadExpenseQualityCheckHooks() {
  const [{ expenseDerivedReadSql }, { expenseProductExpectedSql }] =
    await Promise.all([
      import("~/domains/expense/server/repo/expense-derived-read"),
      import("~/domains/purchase/server/repo/purchase-evidence-policy"),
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
    import("~/domains/financial-transaction/server/repo/financial-allocation-integrity"),
    import("~/domains/purchase/server/repo/purchase-evidence-policy"),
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
      import("~/domains/product/server/repo/pricing"),
      import("~/domains/product/server/repo/unit-mappings"),
    ]);
  return { loadProductPricing, getProductUnitMappingsByProductIds };
}

export async function loadProductCategoryQualityCheckHooks() {
  const { categoryMappingSql } =
    await import("~/domains/product-category/server/repo/category-connections");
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
    import("~/domains/email/server/repo/email-decision-sql"),
    import("~/domains/financial-transaction/server/repo/financial-reconciliation"),
    import("~/domains/financial-transaction/server/repo/settlement-conflicts"),
    import("~/domains/purchase-money/server/repo/accepted-order-read"),
    import("~/domains/purchase/server/repo/purchase-evidence-policy"),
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
  } = await import("~/domains/shipment/server/repo/timeline");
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
    import("~/domains/product/server/repo/orphan-condition"),
    import("~/domains/product/server/repo/pricing"),
    import("~/domains/product/server/repo/unit-mappings"),
  ]);
  return {
    orphanedProductCondition,
    loadProductPricing,
    getProductUnitMappingsByProductIds,
  };
}

export async function loadRunQualityCheckHooks() {
  const { acceptedOrderLinesForObservationsSql } =
    await import("~/domains/purchase-money/server/repo/accepted-order-read");
  return { acceptedOrderLinesForObservationsSql };
}

export async function loadPiWriteScopeAuthHooks() {
  const { findActivePurchaseAgentGrant } =
    await import("~/domains/run/server/repo/agent-auth");
  return { findActivePurchaseAgentGrant };
}

export async function loadPiWriteScopeMailHooks() {
  const [
    { readEmailPurchaseAssociations },
    { RETAINED_MAIL_PROVIDERS },
    { normalizeOrderKey },
    { resolveOrderShipmentTargets },
  ] = await Promise.all([
    import("~/domains/email/server/repo/email-purchase-associations"),
    import("~/domains/mail/server/repo/retained-mail"),
    import("~/domains/purchase-money/server/policy/order-identity"),
    import("~/domains/shipment/server/repo/delivery-state"),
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
      import("~/domains/photo-import/server/repo/run/proposals"),
      import("~/domains/photo-import/server/repo/run/run-state"),
    ]);
  return { readRemainingPhotoRunContext, readOfferedPhotoPage };
}

export async function loadPiWriteScopeProductMergeHooks() {
  const [
    { readEmailAcceptedSourceOrders },
    { previewMergeProducts },
    { loadProductIdentifierClaims },
  ] = await Promise.all([
    import("~/domains/email/server/repo/email-purchase-associations"),
    import("~/domains/product/server/repo/merge"),
    import("~/domains/product/server/repo/product-identity-claims"),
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
      import("~/domains/email/server/repo/email-purchase-associations"),
      import("~/domains/purchase-money/server/repo/settlement-proof"),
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
    import("~/domains/product/server/repo/find-by-external-ids"),
    import("~/domains/product/server/repo/product-identifier-source"),
    import("~/domains/purchase-import/server/repo/order-line-proof"),
    import("~/domains/purchase-money/server/repo/writer-decisions"),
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
    await import("~/domains/purchase-import/server/repo/receipt-product-auto-create");
  return { ensureReceiptLineProducts };
}
