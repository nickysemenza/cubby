import type { ActorContext } from "@cubby/schemas/context";
import type { Entity } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { AttachableImageEntity } from "@cubby/schemas/image";
import type { ProductCategoryFeature } from "@cubby/schemas/product-category-fields";
import { sql, type SQL } from "drizzle-orm";

import type { TimelineEntity } from "~/entity/generated/entity-timelines.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import type { EntityOperations } from "~/server/entity-kernel/entity-operations";
import {
  repositoryLoaders,
  timelineLoaders,
} from "~/server/generated/entity-loaders.gen";
import type { EntityTimelineImplementation } from "~/server/generic/entity-timeline/service/contracts";

import type {
  EntityReadBindingEntry,
  EntityReportBindingRecord,
  LoadedKernelBinding,
  ResolvedEntityBinding,
} from "./plugin-types";

// SAFETY: `repositoryLoaders` satisfies `EntityRepositoryLoaders` whose keys are `EntityKernelEntity`.
const PLUGIN_ENTITIES = Object.keys(repositoryLoaders) as EntityKernelEntity[];
const kernelEntitySet = new Set<string>(PLUGIN_ENTITIES);

const bindings = new Map<EntityKernelEntity, Promise<LoadedKernelBinding>>();
const operations = new Map<EntityKernelEntity, Promise<EntityOperations>>();
const timelines = new Map<
  TimelineEntity,
  Promise<EntityTimelineImplementation<TimelineEntity> | undefined>
>();
let relationBindings:
  | Promise<typeof import("~/server/generated/entity-relation-bindings.gen")>
  | undefined;

/** Type guard for kernel-managed entity keys. */
export function isEntityKernelEntity(
  entity: string,
): entity is EntityKernelEntity {
  return kernelEntitySet.has(entity);
}

/** Lazily load one entity's repository binding (memoized per entity). */
export function loadEntityBinding<E extends EntityKernelEntity>(
  entity: E,
): Promise<ResolvedEntityBinding<E>> {
  let pending = bindings.get(entity);
  if (!pending) {
    // SAFETY: every loader in `repositoryLoaders` resolves an `EntityKernelCoreBinding` compatible with `LoadedKernelBinding`.
    const load = repositoryLoaders[
      entity
    ].load() as Promise<LoadedKernelBinding>;
    pending = load.catch((error) => {
      bindings.delete(entity);
      throw error;
    });
    bindings.set(entity, pending);
  }
  // SAFETY: `repositoryLoaders[entity]` resolves that exact entity's binding.
  return pending as Promise<ResolvedEntityBinding<E>>;
}

/** Lazily load and compile kernel operations for a single entity (memoized per entity). */
export function loadEntityOperations<E extends EntityKernelEntity>(
  entity: E,
): Promise<EntityOperations<E>> {
  let pending = operations.get(entity);
  if (!pending) {
    pending = (async () => {
      const [binding, { defineEntityOperations }] = await Promise.all([
        loadEntityBinding(entity),
        import("./entity-operations"),
      ]);
      // SAFETY: `binding` is the entity's own `LoadedKernelBinding`; `defineEntityOperations` preserves its `entity` key.
      return defineEntityOperations(binding as LoadedKernelBinding);
    })().catch((error) => {
      operations.delete(entity);
      throw error;
    });
    operations.set(entity, pending);
  }
  return pending;
}

/** Lazily load one entity's custom timeline implementation (memoized per entity). */
export function loadEntityTimeline<E extends TimelineEntity>(
  entity: E,
): Promise<EntityTimelineImplementation<E> | undefined> {
  const loader = timelineLoaders[entity];
  if (!loader) return Promise.resolve(undefined);
  let pending = timelines.get(entity);
  if (!pending) {
    // SAFETY: `timelineLoaders[entity]` resolves that entity's timeline implementation.
    const load = loader() as Promise<
      EntityTimelineImplementation<TimelineEntity>
    >;
    pending = load.catch((error) => {
      timelines.delete(entity);
      throw error;
    });
    timelines.set(entity, pending);
  }
  return pending;
}

/**
 * Load every kernel entity's binding. Reserved for tests and offline/full-roster
 * inspection — NEVER call on hot request paths.
 */
export async function loadAllEntityBindings(): Promise<
  Readonly<Record<EntityKernelEntity, LoadedKernelBinding>>
> {
  const entries = await Promise.all(
    PLUGIN_ENTITIES.map(
      async (entity) => [entity, await loadEntityBinding(entity)] as const,
    ),
  );
  // SAFETY: `PLUGIN_ENTITIES` is the exhaustive `EntityKernelEntity` roster from `repositoryLoaders`.
  return Object.fromEntries(entries) as Readonly<
    Record<EntityKernelEntity, LoadedKernelBinding>
  >;
}

/** Lazily load generated relation list/mutation adapters on first relation command (memoized). */
export function loadEntityRelationBindings() {
  if (!relationBindings) {
    relationBindings =
      import("~/server/generated/entity-relation-bindings.gen").catch(
        (error) => {
          relationBindings = undefined;
          throw error;
        },
      );
  }
  return relationBindings;
}

/**
 * Warm lazy repository bindings and kernel operations (and optionally relation
 * bindings) for one or more entities BEFORE opening a database transaction or
 * acquiring a lock, so no first-time dynamic import runs while holding a pool
 * connection or lock. Non-kernel entity keys (such as `usda-food`) are ignored.
 */
export async function preloadEntityRuntime(
  entities: Entity | readonly Entity[],
  options: { relations?: boolean } = {},
): Promise<void> {
  const list = Array.isArray(entities) ? entities : [entities];
  const kernelTargets = [
    ...new Set(
      list.filter((entity): entity is EntityKernelEntity =>
        kernelEntitySet.has(entity),
      ),
    ),
  ];
  if (kernelTargets.length === 0 && !options.relations) return;
  await Promise.all([
    ...kernelTargets.flatMap((entity) => [
      loadEntityBinding(entity),
      loadEntityOperations(entity),
    ]),
    ...(options.relations ? [loadEntityRelationBindings()] : []),
  ]);
}

/** Lazily load one entity's list scaffold without loading sibling repositories. */
export async function loadEntityScaffold(entity: EntityKernelEntity) {
  return (await loadEntityBinding(entity)).repository.scaffold;
}

const readBindingEntries = new Map<string, EntityReadBindingEntry>(
  PLUGIN_ENTITIES.map((entity) => {
    const { titleSql } = repositoryLoaders[entity];
    return [
      entity,
      {
        load: () => loadEntityBinding(entity),
        title:
          titleSql === null
            ? async () => (await loadEntityScaffold(entity)).title()
            : () => sql.raw(titleSql),
        fieldReads: async (db, codes, keys) =>
          (await loadEntityScaffold(entity)).fieldReads(db, codes, keys),
      } satisfies EntityReadBindingEntry,
    ];
  }),
);

/** Lazy per-entity repository read binding lookup backed by `repositoryLoaders`. */
export function repositoryReadBinding(entity: Entity): EntityReadBindingEntry {
  const binding = readBindingEntries.get(entity);
  if (!binding) throw new Error(`No repository read binding for ${entity}`);
  return binding;
}

/** Lazy per-entity report binding loaders backed by `repositoryLoaders`. */
export const ENTITY_REPORT_BINDINGS: Readonly<
  Partial<Record<EntityKernelEntity, () => Promise<EntityReportBindingRecord>>>
> = Object.fromEntries(
  Object.entries(repositoryLoaders).flatMap(([entity, loader]) =>
    loader.reports ? [[entity, loader.reports] as const] : [],
  ),
);

/* -------------------------------------------------------------------------- */
/* Lazy domain hooks for server core (`entity-kernel/` and `generic/`)        */
/* -------------------------------------------------------------------------- */

/** Lazy loader for record origin hops read by the Operator Inspector baseline. */
export async function readRecordOriginHops(
  db: Database,
  root: { entity: ShortcodeEntity; id: string; shortcode: string },
  member: LedgerPartyId | null,
) {
  const { readRecordHops } =
    await import("~/domains/observability/server/repo/record-trace-hops");
  return readRecordHops(db, root, member);
}

/** Resolve the authenticated actor's linked member LedgerParty lazily. */
export async function resolveCurrentMemberLedgerParty(
  db: Database | DrizzleTransaction,
  actorContext: ActorContext,
) {
  const { currentMemberLedgerParty } =
    await import("~/domains/ledger-party/server/repo/current-member-party");
  return currentMemberLedgerParty(db, actorContext);
}

/** Lazy loader for the "Mine" rule: `record-party.ts`, whose record each one is. */
export async function loadRecordPartyHooks() {
  const { isMine, isMineSql, loadRecordParties, partyEntities } =
    await import("~/domains/ledger-party/server/repo/record-party");
  return { isMine, isMineSql, loadRecordParties, partyEntities };
}

/** Lazy loader for what Needs you asks a member, repair questions included. */
export async function loadQuestionHooks() {
  const [
    { markNeedsYouAnswered, openNeedsYouInScope },
    { answerNeedsYouQuestion },
    { openRepairAsk, readRunAsks },
    { readSignInWait },
  ] = await Promise.all([
    import("~/domains/needs-you/server/repo/needs-you"),
    import("~/domains/needs-you/server/repo/answer-needs-you"),
    import("~/domains/retailer-capture/server/repo/repair-ask"),
    import("~/domains/retailer-capture/server/repo/sign-in-wait"),
  ]);
  return {
    markNeedsYouAnswered,
    openNeedsYouInScope,
    answerNeedsYouQuestion,
    openRepairAsk,
    readRunAsks,
    readSignInWait,
  };
}

let duplicateTypeRegistryPromise:
  | Promise<
      import("~/server/generic/duplicates/registry").DuplicateTypeRegistry
    >
  | undefined;

/**
 * Composition root for the shared Likely duplicates list.
 * Adding an entity type means registering its entry in this array.
 */
export function loadDuplicateTypeRegistry() {
  duplicateTypeRegistryPromise ??= Promise.all([
    import("~/server/generic/duplicates/registry"),
    import("~/domains/vendor/server/repo/duplicates"),
    import("~/domains/financial-transaction/server/repo/duplicates"),
    import("~/domains/product/server/repo/duplicates"),
    import("~/domains/purchase/server/repo/duplicates"),
  ])
    .then(
      ([
        { createDuplicateTypeRegistry },
        { vendorDuplicateType },
        { financialTransactionDuplicateType },
        { productDuplicateType },
        { purchaseDuplicateType },
      ]) =>
        createDuplicateTypeRegistry([
          vendorDuplicateType,
          financialTransactionDuplicateType,
          productDuplicateType,
          purchaseDuplicateType,
        ]),
    )
    .catch((error) => {
      duplicateTypeRegistryPromise = undefined;
      throw error;
    });
  return duplicateTypeRegistryPromise;
}

/** Lazy loader for Run work-identity and push subtitle wording. */
export async function loadRunPhraseHooks() {
  const { derivePushSubtitle } =
    await import("~/domains/run/server/run-phrases");
  return { derivePushSubtitle };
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
  const { expenseMonthlyCategorySpend, expenseMonthlySummary } =
    await import("~/domains/expense/server/repo/analytics");
  return { expenseMonthlyCategorySpend, expenseMonthlySummary };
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
  const [{ readRunSteps }, { readRunStepRetryRefusal }] = await Promise.all([
    import("~/domains/run/server/repo/run-step"),
    import("~/domains/run/server/repo/run-commands"),
  ]);
  return { readRunSteps, readRunStepRetryRefusal };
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
  return import("~/domains/transaction-import/server/repo/incomplete-imports");
}

export async function loadIntegrityProblemHooks() {
  const [
    { emailLinkDecisionsForPurchasesSql },
    { acceptedOrdersBoundToSql },
    { computeAuthoritativeOrderCapacity },
    { countsAsPosted },
    { isReplaceableBankLumpPurchase },
    { shipmentTrackingKeySql },
    { loadEmptyOrders },
  ] = await Promise.all([
    import("~/domains/email/server/repo/email-decision-sql"),
    import("~/domains/purchase-money/server/repo/accepted-order-read"),
    import("~/domains/financial-transaction/server/policy/recorded-spending"),
    import("~/domains/financial-transaction/server/policy/settlement-window"),
    import("~/domains/purchase-money/server/policy/order-enrichment"),
    import("~/domains/shipment/server/repo/shipment-identity-sql"),
    import("~/domains/purchase-money/server/repo/open-order-charge"),
  ]);
  return {
    emailLinkDecisionsForPurchasesSql,
    acceptedOrdersBoundToSql,
    computeAuthoritativeOrderCapacity,
    countsAsPosted,
    isReplaceableBankLumpPurchase,
    loadEmptyOrders,
    shipmentTrackingKeySql,
  };
}

export async function loadVendorDuplicateProblemHooks() {
  const { readDistinctVendorPairs, vendorPair } =
    await import("~/domains/vendor/server/repo/vendor-name-match");
  return { readDistinctVendorPairs, vendorPair };
}

export async function loadProductProblemHooks() {
  const [
    { categoryFeatureSql },
    { loadPrimaryGtins, productHasAnyGtin },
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

export async function loadConnectedRecordDomainHooks() {
  const { loadVendorProductPurchased } =
    await import("~/domains/product/server/repo/product-purchased");
  return { loadVendorProductPurchased };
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

export async function loadProvenanceAdapter(entity: string) {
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
    default:
      return null;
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
    import("~/domains/purchase/server/repo/purchase-evidence-policy"),
    import("~/domains/recipe/server/repo/servings"),
  ]);
  return {
    readExpenseById,
    expenseSpendingCategoryResolutionSql,
    resolveDraftExpenseFields,
    inventoryAcquisitionPurchaseResetResolution,
    inventoryOwnerResetResolution,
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

export async function loadMcpPiControlHooks() {
  const { assertPiControl } =
    await import("~/domains/run/server/repo/agent-capabilities");
  return { assertPiControl };
}

/** Set-based `runMany` for the `image.attach_file` batch tool. */
export async function loadMcpAttachFileBatch() {
  const { runAttachFileBatch } =
    await import("~/domains/image/server/repo/attach-file-batch");
  return runAttachFileBatch;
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
  return {
    completeOperation,
    failOperation,
    insertOperation,
    readOperation,
    loadResolveMail: async () =>
      (await import("~/domains/purchase-import/server/operations/mail-tool"))
        .resolveMail,
    loadPrepareShipmentEvidenceCapture: async () =>
      (await import("~/domains/shipment/server/repo/evidence"))
        .prepareShipmentEvidenceCapture,
  };
}

export async function loadEmailCoverageWindowHook() {
  return (await import("~/domains/email/server/repo/email"))
    .seedEmailCoverageWindow;
}

export async function loadEmailQualityCheckHooks() {
  const { completedShipmentEmailSql, emailLinkedSql } =
    await import("~/domains/email/server/repo/email-sql");
  return { completedShipmentEmailSql, emailLinkedSql };
}

export async function loadExpenseQualityCheckHooks() {
  const [
    { expenseDerivedReadSql },
    {
      expenseProductExpectedSql,
      purchaseHasItemizationSql,
      purchaseHasPrimaryDocumentSql,
      purchaseItemizationExpectationSql,
    },
    { unpricedForeignExpenseSql },
  ] = await Promise.all([
    import("~/domains/expense/server/repo/expense-derived-read"),
    import("~/domains/purchase/server/repo/purchase-evidence-policy"),
    import("~/domains/purchase-money/server/repo/writer-policy"),
  ]);
  return {
    expenseDerivedReadSql,
    expenseProductExpectedSql,
    purchaseHasItemizationSql,
    purchaseHasPrimaryDocumentSql,
    purchaseItemizationExpectationSql,
    unpricedForeignExpenseSql,
  };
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
    { brokenCancellationIds },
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
    { acceptedOrdersBoundToSetSql, acceptedOrdersBoundToSql },
    {
      purchaseItemizationExpectationSql,
      purchaseHasItemizationSql,
      purchaseHasPrimaryDocumentSql,
    },
  ] = await Promise.all([
    import("~/domains/purchase-money/server/repo/cancellation-integrity"),
    import("~/domains/email/server/repo/email-decision-sql"),
    import("~/domains/financial-transaction/server/repo/financial-reconciliation"),
    import("~/domains/financial-transaction/server/repo/settlement-conflicts"),
    import("~/domains/purchase-money/server/repo/accepted-order-read"),
    import("~/domains/purchase/server/repo/purchase-evidence-policy"),
  ]);
  return {
    brokenCancellationIds,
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
    acceptedOrdersBoundToSetSql,
    acceptedOrdersBoundToSql,
    purchaseItemizationExpectationSql,
    purchaseHasItemizationSql,
    purchaseHasPrimaryDocumentSql,
  };
}

export async function loadShipmentQualityCheckHooks() {
  const [
    { parcelItemProblems },
    { reconcileShipmentTimeline, shipmentEventSummary, shipmentMilestones },
  ] = await Promise.all([
    import("~/domains/shipment/server/repo/item-integrity"),
    import("~/domains/shipment/server/repo/timeline"),
  ]);
  return {
    parcelItemProblems,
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
    { cameInPurchasedKitSql },
  ] = await Promise.all([
    import("~/domains/product/server/repo/orphan-condition"),
    import("~/domains/product/server/repo/pricing"),
    import("~/domains/product/server/repo/unit-mappings"),
    import("~/domains/product/server/repo/product-purchased"),
  ]);
  return {
    cameInPurchasedKitSql,
    orphanedProductCondition,
    loadProductPricing,
    getProductUnitMappingsByProductIds,
  };
}

export async function loadProductQualityPublicationHooks() {
  const { wakeCatalogOnQualityPublication } =
    await import("~/domains/product/server/repo/catalog-requests");
  return { wakeCatalogOnQualityPublication };
}

export async function loadWorkQualityPublicationHooks() {
  const { reconcilePublishedWorkPriorities } =
    await import("~/domains/work/server/repo/work-priority");
  return { reconcilePublishedWorkPriorities };
}

export async function loadRunQualityCheckHooks() {
  const [{ acceptedOrderLinesForObservationsSql }, { runStalledSql }] =
    await Promise.all([
      import("~/domains/purchase-money/server/repo/accepted-order-read"),
      import("~/domains/run/server/repo/run-rollup"),
    ]);
  return { acceptedOrderLinesForObservationsSql, runStalledSql };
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
    { corroboratesOrderId, mailLinkTargets },
    { loadReceiptRepairHandoff, matchesReceiptRepairRef },
  ] = await Promise.all([
    import("~/domains/email/server/repo/email-purchase-associations"),
    import("~/domains/mail/server/repo/retained-mail"),
    import("~/domains/purchase-money/server/policy/order-identity"),
    import("~/domains/shipment/server/repo/delivery-state"),
    import("~/domains/purchase-import/server/policy/mail-order-proof"),
    import("~/domains/purchase-import/server/repo/receipt-repair-handoff"),
  ]);
  return {
    readEmailPurchaseAssociations,
    RETAINED_MAIL_PROVIDERS,
    normalizeOrderKey,
    resolveOrderShipmentTargets,
    corroboratesOrderId,
    mailLinkTargets,
    loadReceiptRepairHandoff,
    matchesReceiptRepairRef,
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
    { findUnstatedVariants },
    { lookupProductIdentifierSources },
    { loadSellerVendor, proveOrderLine },
    { lineIdentifierRequests },
  ] = await Promise.all([
    import("~/domains/product/server/repo/find-by-external-ids"),
    import("~/domains/product/server/repo/proven-identity"),
    import("~/domains/product/server/repo/product-identifier-source"),
    import("~/domains/purchase-import/server/repo/order-line-proof"),
    import("~/domains/purchase-money/server/repo/writer-decisions"),
  ]);
  return {
    externalIdKey,
    findProductsByExternalIds,
    findUnstatedVariants,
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

export async function loadPurchaseMergeSeparation() {
  const { commitPurchaseMergeSeparation } =
    await import("~/domains/purchase-money/server/operations/purchase-separation");
  return commitPurchaseMergeSeparation;
}

export async function loadGroupedMergeSeparation() {
  const { GROUPED_DUPLICATE_SECTION, undoRecordedGroupedSeparation } =
    await import("~/domains/purchase-money/server/repo/grouped-separation");
  return { GROUPED_DUPLICATE_SECTION, undoRecordedGroupedSeparation };
}

export async function loadPurchaseOrderIdentityGuard() {
  const {
    assertPurchaseVendorOrderIdentity,
    deferPurchaseVendorOrderIdentity,
    purchasePatchTouchesOrderIdentity,
  } = await import("~/domains/purchase/server/repo/purchase-order-identity");
  return {
    assertPurchaseVendorOrderIdentity,
    deferPurchaseVendorOrderIdentity,
    purchasePatchTouchesOrderIdentity,
  };
}

export async function loadShipmentIdentityGuard() {
  const { lockShipmentWrites, settleShipmentRows, writeShipmentIdentityRows } =
    await import("~/domains/shipment/server/repo/shipment-identity-writer");
  return { lockShipmentWrites, settleShipmentRows, writeShipmentIdentityRows };
}

export async function loadWriteRecorderInvariantHooks() {
  const [
    { reconcileEmailProjection },
    { enqueueSpendingPredictions },
    { markProductConversionCoverageInputStale },
    { markProductsPlacementStaleAndWake },
    { refreshPurchaseReadSnapshots },
    { refreshSearchDocuments },
    { assertInventoryShelfCareHasExplicitOwner, loadInventoryShelfCare },
    { validatedInventoryTagGroups },
    {
      lockInventoryShelfProducts,
      lockInventoryShelfReminders,
      lockInventoryShelfStock,
    },
  ] = await Promise.all([
    import("~/domains/email/server/repo/reconcile-email"),
    import("~/domains/financial-transaction/server/repo/spending-predictions"),
    import("~/domains/product/server/repo/conversion-coverage"),
    import("~/domains/product/server/repo/product-groups"),
    import("~/domains/purchase/server/repo/purchase-read-snapshot"),
    import("~/server/generic/search/repo/search-document"),
    import("~/domains/inventory/server/repo/inventory-shelf-care"),
    import("~/domains/inventory/server/repo/inventory-shelf-care-plan"),
    import("~/domains/inventory/server/repo/inventory-shelf-write-state"),
  ]);
  return {
    reconcileEmailProjection,
    enqueueSpendingPredictions,
    markProductConversionCoverageInputStale,
    markProductsPlacementStaleAndWake,
    refreshPurchaseReadSnapshots,
    refreshSearchDocuments,
    assertInventoryShelfCareHasExplicitOwner,
    loadInventoryShelfCare,
    validatedInventoryTagGroups,
    lockInventoryShelfProducts,
    lockInventoryShelfReminders,
    lockInventoryShelfStock,
  };
}
