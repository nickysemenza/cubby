/** Problems service composes detector repos and cross-entity services without direct database access. */
import { problemQuery } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import {
  parseEntityId,
  type ProductId,
  parseShortcodeFor,
  type RecipeId,
} from "@cubby/schemas/identifiers";
import { CULL_PENDING_IMAGES_DEFAULT_HOURS } from "@cubby/schemas/image";
import {
  dryRunReparseOut,
  dryRunPruneAliasesOut,
  ingredientWithUnusedAliasesSchema,
  staleIngredientParseSchema,
  ingredientWithPartialCoverageSchema,
  type MaintenanceCounts,
  type ProblemKey,
  productWithIslandedMappingsSchema,
} from "@cubby/schemas/problems-raw-read";
import { isNonFoodCategory } from "@cubby/schemas/values/category-theme";
import { isMiscProduct } from "@cubby/schemas/values/constants";
import { sum, uniq, uniqBy } from "es-toolkit";
import { z } from "zod";

import { conversionCoverage, gradedKinds } from "~/lib/conversion-coverage";
import type { Database } from "~/server/db";
import {
  loadConversionCoverageHooks,
  loadProblemServiceHooks,
} from "~/server/entity-kernel/plugins";
import type {
  ProductConversionCoverageProjection,
  UsdaFoodBatchPort,
} from "~/server/entity-kernel/ports";
import {
  findIngredientsWithUnusedAliases,
  pruneUnusedAliases,
} from "~/server/generic/problems/repo/detectors-ingredient";
import {
  loadProductsForCoverage,
  synthesizeEffectiveMappings,
} from "~/server/generic/problems/repo/detectors-product";
import {
  applyReparsedStaleLines,
  countReparseableLines,
  findStaleIngredientParses,
  parsedV2ValuesFromIngredient,
  type ReparsedStaleLineWrite,
  type ReparseLinesFn,
} from "~/server/generic/problems/repo/reparse";
import { type UpcLookupBatchPort } from "~/server/generic/problems/service/problem-diagnostics.service";
import { executeProblem } from "~/server/generic/problems/service/problem-execution.service";
import { countEntityFilter } from "~/server/generic/problems/service/problem-views.service";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { traceAll } from "~/server/observability/tracing";
import { wasm } from "~/server/wasm";

/**
 * Conversion coverage for products, in one scan: one USDA enrichment and one
 * effective-mapping synthesis per product feed both the partial-coverage tier
 * and the island count. Non-food and misc products keep the empty projection,
 * matching the `product/unmapped` view.
 *
 *   - partial coverage: an ingredient product with *some* signal whose
 *     effective graph (stored conversions + price edge + USDA edges) is graded
 *     against the ingredient's applicable kinds. Money in a unit mapping counts
 *     like a scalar price.
 *   - islands: stored mappings already split into 2+ components. Derived edges
 *     can only merge components, so a product connected on its stored mappings
 *     is never islanded; one bridged by USDA edges reports a single island.
 */
const computeProductConversionCoverage = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  productIds: readonly ProductId[],
): Promise<ProductConversionCoverageProjection[]> => {
  const products = await loadProductsForCoverage(db, productIds);
  const isFood = (p: (typeof products)[number]) =>
    !isMiscProduct(p.name) && !isNonFoodCategory(p.category);
  const partialCandidates = products.filter(
    (p) =>
      p.ingredientId != null &&
      isFood(p) &&
      (p.price != null ||
        p.fdc_id != null ||
        p.primaryGtin != null ||
        p.unitMappings.length > 0),
  );
  const islandedCandidates = products.filter(
    (p) =>
      p.unitMappings.length >= 2 &&
      isFood(p) &&
      wasm.detect_unit_mapping_islands(p.unitMappings).length >= 2,
  );
  const { batchEnrichWithFood, foodLookupParamFromProduct } =
    await loadProblemServiceHooks();
  const enriched = await batchEnrichWithFood(
    uniqBy([...partialCandidates, ...islandedCandidates], (p) => p.id),
    foodLookupParamFromProduct,
    usdaClient,
  );
  const effectiveById = new Map(
    enriched.map((p) => [
      p.id,
      {
        product: p,
        effective: synthesizeEffectiveMappings({
          ...p,
          id: parseShortcodeFor("product", p.shortcode),
        }),
      },
    ]),
  );
  const projection = new Map<ProductId, ProductConversionCoverageProjection>(
    products.map((p) => [
      p.id,
      {
        productId: p.id,
        coverageTier: "none",
        coveredKinds: [],
        applicableKinds: [],
        islandCount: 0,
        status: "ready",
      },
    ]),
  );
  const update = (
    id: ProductId,
    values: Partial<ProductConversionCoverageProjection>,
  ) => projection.set(id, { ...projection.get(id)!, ...values });

  const islandCountById = new Map<ProductId, number>();
  for (const candidate of partialCandidates) {
    const entry = effectiveById.get(candidate.id);
    if (!entry?.effective) {
      update(candidate.id, { status: "unavailable" });
      continue;
    }
    if (entry.product.ingredient == null) continue;
    const applicable = gradedKinds(entry.product.ingredient.naKinds);
    const coverage = conversionCoverage(entry.effective, applicable);
    islandCountById.set(candidate.id, coverage.islands.length);
    update(candidate.id, {
      coverageTier: coverage.tier,
      coveredKinds: [...coverage.covered],
      applicableKinds: [...applicable],
    });
  }
  for (const candidate of islandedCandidates) {
    const existingIslandCount = islandCountById.get(candidate.id);
    if (existingIslandCount !== undefined) {
      update(candidate.id, { islandCount: existingIslandCount });
      continue;
    }
    const entry = effectiveById.get(candidate.id);
    update(
      candidate.id,
      entry?.effective
        ? {
            islandCount: wasm.detect_unit_mapping_islands(entry.effective)
              .length,
          }
        : { status: "unavailable" },
    );
  }
  return [...projection.values()];
};

/**
 * Conversion coverage for the named Products, as the derived drain's sink
 * prepares it (ADR 0021): provider work runs outside the transaction, and the
 * projection is written in the drain's publication.
 */
export async function prepareProductConversionCoverage(
  db: Database,
  productIds: readonly ProductId[],
  usdaClient: UsdaFoodBatchPort,
) {
  const projection = await computeProductConversionCoverage(
    db,
    usdaClient,
    productIds,
  );
  return {
    projection,
    async publish(
      tx: Database,
      ids: readonly string[],
      renewalStartedAt?: Date,
    ) {
      const keep = new Set(ids);
      const current = projection.filter((row) => keep.has(row.productId));
      const { writeProductConversionCoverageProjection } =
        await loadConversionCoverageHooks();
      await writeProductConversionCoverageProjection(
        tx,
        current,
        renewalStartedAt,
      );
      return current.map((row) => row.productId);
    },
  };
}

// Apply the current parser's result to every stale ingredient line on all
// three axes (name, amounts, modifier). Name drift re-points the ingredient FK
// via find-or-create; amounts/modifier are column writes. Idempotent; returns
// the affected recipe ids so the caller recomputes them.
/** Apply the selected stale-parse set in one transaction. */
export const reparseStaleIngredientParsesBatch = async (
  db: Database,
  stale: Awaited<ReturnType<typeof findStaleIngredientParses>>,
  options: { parseLines?: ReparseLinesFn } = {},
): Promise<{ updated: number; recipesAffected: RecipeId[] }> => {
  const driftNames = uniq(
    stale
      .filter((s) => s.nameDrift && s.parsedName.trim())
      .map((s) => s.parsedName),
  );
  const { findOrCreateIngredient } = await loadProblemServiceHooks();
  const idByName = new Map(
    await Promise.all(
      driftNames.map(
        async (name) =>
          [
            name.toLowerCase(),
            (await findOrCreateIngredient(db, name)).id,
          ] as const,
      ),
    ),
  );
  const writes: ReparsedStaleLineWrite[] = stale.map((row) => {
    const values: ReparsedStaleLineWrite["values"] = {
      ...parsedV2ValuesFromIngredient(row.parsed),
    };
    if (row.amountDrift) values.amounts = row.parsedAmounts;
    if (row.modifierDrift) values.modifier = row.parsedModifier;
    if (row.nameDrift && row.parsedName.trim())
      values.ingredientId = idByName.get(row.parsedName.toLowerCase());
    return { recipeSectionIngredientId: row.recipeSectionIngredientId, values };
  });
  await applyReparsedStaleLines(db, writes, options);
  return {
    updated: stale.length,
    recipesAffected: uniq(stale.map((s) => s.recipeEntityId)),
  };
};

export const findMaintenanceCounts = async (
  db: Database,
): Promise<MaintenanceCounts> => {
  const {
    countProductsWithNoImagesWithGtin,
    countStaleRecipeTotals,
    countCullablePendingImages,
  } = await loadProblemServiceHooks();
  return traceAll({
    productsWithNoImages: () => countProductsWithNoImagesWithGtin(db),
    locationsWithoutAiDescription: () =>
      countEntityFilter(db, "location", [
        { id: "dataGaps", value: ["location_ai_description"] },
      ]),
    staleRecipeTotals: () => countStaleRecipeTotals(db),
    cullablePendingImages: () =>
      countCullablePendingImages(db, CULL_PENDING_IMAGES_DEFAULT_HOURS),
  });
};

// Parse sweeps are maintenance-only; never add them to the Problems hot path.
export const dryRunReparse = async (
  db: Database,
): Promise<z.infer<typeof dryRunReparseOut>> => {
  const [stale, total] = await Promise.all([
    findStaleIngredientParses(db),
    countReparseableLines(db),
  ]);
  return {
    wouldChange: stale.length,
    total,
    sample: stale
      .slice(0, 20)
      .map((row) => staleIngredientParseSchema.parse(row)),
  };
};

export const dryRunPruneAliases = async (
  db: Database,
): Promise<z.infer<typeof dryRunPruneAliasesOut>> => {
  const rows = await findIngredientsWithUnusedAliases(db);
  return {
    wouldPrune: sum(rows.map((r) => r.unusedAliases.length)),
    ingredients: rows.length,
    sample: rows
      .slice(0, 20)
      .map((row) => ingredientWithUnusedAliasesSchema.parse(row)),
  };
};

/** Prune the selected alias set in one transaction. */
export const pruneUnusedIngredientAliasesBatch = async (
  db: Database,
  items: Awaited<ReturnType<typeof findIngredientsWithUnusedAliases>>,
): Promise<{ pruned: number }> => {
  const resolved = await resolveLiveShortcodes(
    db,
    items.map((item) => item.id),
    "ingredient",
  );
  return pruneUnusedAliases(
    db,
    items.flatMap((item) => {
      const entityId = resolved.get(item.id);
      return entityId
        ? [
            {
              ingredientId: parseEntityId("ingredient", entityId),
              name: item.name,
              aliases: item.aliases,
              remove: item.unusedAliases,
            },
          ]
        : [];
    }),
  );
};

type ExactProblemPage = Awaited<ReturnType<typeof executeProblem>>;

type CoverageProblemKey =
  | "ingredientsWithPartialCoverage"
  | "productsWithIslandedMappings";

/**
 * Presentation only for the two conversion cards. Membership, count and order
 * come from the exact page; this bounded hydration must never remove or
 * reorder a selected row.
 */
const presentCoverageExactRows = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  key: CoverageProblemKey,
  page: ExactProblemPage,
): Promise<unknown[]> => {
  const idsByCode = await resolveLiveShortcodes(
    db,
    uniq(page.data.map((row) => row.id)),
    "product",
  );
  const ids = [...idsByCode.values()];
  const [
    { loadProductConversionCoverageProjection },
    { batchEnrichWithFood, foodLookupParamFromProduct },
  ] = await Promise.all([
    loadConversionCoverageHooks(),
    loadProblemServiceHooks(),
  ]);
  const [products, projection] = await Promise.all([
    loadProductsForCoverage(db, ids),
    loadProductConversionCoverageProjection(db, ids),
  ]);
  // The projection already owns membership. A transient presenter-only USDA
  // failure must not turn that durable result into an empty/erroring section.
  const enriched = await batchEnrichWithFood(
    products,
    foodLookupParamFromProduct,
    usdaClient,
  ).catch(() => products.map((product) => ({ ...product, food: null })));
  const byCode = new Map(enriched.map((row) => [row.shortcode, row]));

  return page.data.map((row) => {
    const product = byCode.get(row.id);
    const productId = idsByCode.get(row.id);
    const coverage = productId ? projection.get(productId) : undefined;
    const ingredient = product?.ingredient?.shortcode;
    if (
      !product ||
      !coverage ||
      (key === "ingredientsWithPartialCoverage" && ingredient == null)
    ) {
      throw new Error(
        `Canonical ${key} Problem selected ${row.id}, but bounded presentation hydration was incomplete`,
      );
    }
    const card = {
      id: parseShortcodeFor("product", product.shortcode),
      name: product.name,
      brandName: product.brandName,
      coverage: {
        covered: coverage.coveredKinds,
        applicable: coverage.applicableKinds,
      },
    };
    if (key === "ingredientsWithPartialCoverage")
      return ingredientWithPartialCoverageSchema.parse({
        ...card,
        hasPrice: product.price != null,
        hasUsdaLink: product.food != null || product.labelNutrition != null,
        usdaUnavailable: product.usdaUnavailable ?? false,
        ingredientId: parseShortcodeFor("ingredient", ingredient!),
      });
    // A presentation-time USDA miss falls back to stored maps for the card's
    // examples; the persisted island count remains authoritative.
    const effective = synthesizeEffectiveMappings({
      ...product,
      id: parseShortcodeFor("product", product.shortcode),
    });
    return productWithIslandedMappingsSchema.parse({
      ...card,
      islandCount: coverage.islandCount,
      islands: wasm
        .detect_unit_mapping_islands(effective ?? product.unitMappings)
        .map((units) => ({
          units: units.slice(0, 3),
          exampleUnit: units[0] ?? "unknown",
        })),
    });
  });
};

/** Execute only one registry entry for focused MCP/problem consumers. */
const findEntityProblemByType = async (
  db: Database,
  key: ProblemKey,
  upcLookupClient: UpcLookupBatchPort,
  usdaClient: UsdaFoodBatchPort,
  page?: { pageIndex: number; pageSize: number },
): Promise<{
  type: ProblemKey;
  items: unknown[];
  total: number;
}> => {
  const result = await executeProblem(db, key, {
    diagnostic: { upcLookupClient },
    ...(page ? { pageIndex: page.pageIndex, sampleSize: page.pageSize } : {}),
  });
  if (
    key === "ingredientsWithPartialCoverage" ||
    key === "productsWithIslandedMappings"
  ) {
    return {
      type: key,
      items: await presentCoverageExactRows(db, usdaClient, key, result),
      total: result.count,
    };
  }
  return {
    type: key,
    items: [...result.items],
    total: result.count,
  };
};

/** Focused derived reads skip attention projection unless required. */
export const findProblemByType = async (
  db: Database,
  key: ProblemKey,
  upcLookupClient: UpcLookupBatchPort,
  usdaClient: UsdaFoodBatchPort,
  page?: { pageIndex: number; pageSize: number },
): Promise<{
  type: ProblemKey;
  items: unknown[];
  total: number;
}> => {
  const definition = problemQuery(key);
  if (!definition) throw new Error(`No registered Problem declares "${key}"`);
  if (definition.source.kind === "derived") {
    const result = await executeProblem(db, key, {
      diagnostic: { upcLookupClient },
      ...(page ? { pageIndex: page.pageIndex, sampleSize: page.pageSize } : {}),
    });
    return { type: key, items: [...result.items], total: result.count };
  }
  return findEntityProblemByType(db, key, upcLookupClient, usdaClient, page);
};
