import { amount, dateTime } from "@cubby/schemas/codec";
import { problemQueryDeclarations } from "@cubby/schemas/entity-definitions/problems/problem-registry";
/** Problems service composes detector repos and cross-entity services without direct database access. */
import {
  parseEntityId,
  type ProductId,
  parseShortcodeFor,
  type RecipeId,
} from "@cubby/schemas/identifiers";
import {
  CULL_PENDING_IMAGES_DEFAULT_HOURS,
  imageProcessingIssue,
} from "@cubby/schemas/image";
import { measureEstimate, estimateCoverage } from "@cubby/schemas/nutrition";
import {
  allProblemsSchema,
  dryRunReparseOut,
  dryRunPruneAliasesOut,
  ingredientWithUnusedAliasesSchema,
  staleIngredientParseSchema,
  ingredientWithPartialCoverageSchema,
  type MaintenanceCounts,
  type ProblemKey,
  type ProblemsFast,
  productWithIslandedMappingsSchema,
  TRACKER_PROBLEM_KEY_BY_TYPE,
  projectAttentionProblemKeys,
  isProjectAttentionProblemKey,
} from "@cubby/schemas/problems-raw-read";
import type {
  ProjectAttentionItem,
  ProjectAttentionIncompleteIds,
} from "@cubby/schemas/project";
import { projectAttentionTypeSchema } from "@cubby/schemas/project";
import { rawPurchaseOut } from "@cubby/schemas/purchase-raw-read";
import { isMiscProduct, isNonFoodCategory } from "@cubby/shared";
import { countLabel } from "@cubby/shared/pluralize";
import { sum, uniq, uniqBy } from "es-toolkit";
import { z } from "zod";

import { listEntities } from "~/entity/model/list-contracts";
import { conversionCoverage, gradedKinds } from "~/lib/conversion-coverage";
import { formatCurrency } from "~/lib/number-format";
import { wasm } from "~/lib/wasm";
import type { Database } from "~/server/db";
import { countCullablePendingImages } from "~/server/domains/image/repo/image";
import { findOrCreateIngredient } from "~/server/domains/ingredient/repo/crud";
import { countProductsWithNoImagesWithGtin } from "~/server/domains/product/repo/analytics";
import {
  loadProductConversionCoverageProjection,
  type ProductConversionCoverageProjection,
  writeProductConversionCoverageProjection,
} from "~/server/domains/product/repo/conversion-coverage";
import { foodLookupParamFromProduct } from "~/server/domains/product/repo/helpers";
import { computeAttentionItems } from "~/server/domains/project/repo/attention";
import { countStaleRecipeTotals } from "~/server/domains/recipe/repo/totals";
import type { UsdaFoodBatchPort } from "~/server/domains/usda-food/repo/usda-helpers";
import { batchEnrichWithFood } from "~/server/domains/usda-food/repo/usda-helpers";
import { ENTITY_REPOSITORY_READ_SCHEMAS } from "~/server/generated/entity-bindings.gen";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import {
  findIngredientsWithUnusedAliases,
  pruneUnusedAliases,
} from "~/server/generic/problems/repo/detectors-ingredient";
import {
  loadProductsForCoverage,
  loadSoldButStockedPresenterTotals,
  synthesizeEffectiveMappings,
} from "~/server/generic/problems/repo/detectors-product";
import {
  applyReparsedStaleLines,
  countReparseableLines,
  findStaleIngredientParses,
  type ReparsedStaleLineWrite,
} from "~/server/generic/problems/repo/reparse";
import { type UpcLookupBatchPort } from "~/server/generic/problems/service/problem-diagnostics.service";
import { executeProblem } from "~/server/generic/problems/service/problem-execution.service";
import {
  field,
  locationBadges,
  manufacturerField,
  problemRow,
  type ProblemRowInput,
  recordBadge,
  selectedProblemCard,
} from "~/server/generic/problems/service/problem-rows";
import { countViewProblem } from "~/server/generic/problems/service/problem-views.service";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { traceAll } from "~/server/observability/tracing";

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

  for (const candidate of partialCandidates) {
    const entry = effectiveById.get(candidate.id);
    if (!entry?.effective) {
      update(candidate.id, { status: "unavailable" });
      continue;
    }
    if (entry.product.ingredient == null) continue;
    const applicable = gradedKinds(entry.product.ingredient.naKinds);
    const coverage = conversionCoverage(entry.effective, applicable);
    update(candidate.id, {
      coverageTier: coverage.tier,
      coveredKinds: [...coverage.covered],
      applicableKinds: [...applicable],
    });
  }
  for (const candidate of islandedCandidates) {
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
    async publish(tx: Database, ids: readonly string[]) {
      const keep = new Set(ids);
      const current = projection.filter((row) => keep.has(row.productId));
      await writeProductConversionCoverageProjection(tx, current);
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
): Promise<{ updated: number; recipesAffected: RecipeId[] }> => {
  const driftNames = uniq(
    stale.filter((s) => s.nameDrift).map((s) => s.parsedName),
  );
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
    const values: ReparsedStaleLineWrite["values"] = {};
    if (row.amountDrift) values.amounts = row.parsedAmounts;
    if (row.modifierDrift) values.modifier = row.parsedModifier;
    if (row.nameDrift)
      values.ingredientId = idByName.get(row.parsedName.toLowerCase());
    return { recipeSectionIngredientId: row.recipeSectionIngredientId, values };
  });
  await applyReparsedStaleLines(db, writes);
  return {
    updated: stale.length,
    recipesAffected: uniq(stale.map((s) => s.recipeEntityId)),
  };
};

export const findMaintenanceCounts = (
  db: Database,
): Promise<MaintenanceCounts> =>
  traceAll({
    productsWithNoImages: () => countProductsWithNoImagesWithGtin(db),
    locationsWithoutAiDescription: () =>
      countViewProblem(db, "locationsWithoutAiDescription"),
    staleRecipeTotals: () => countStaleRecipeTotals(db),
    cullablePendingImages: () =>
      countCullablePendingImages(db, CULL_PENDING_IMAGES_DEFAULT_HOURS),
  });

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

const exactProblemPresentationRowSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  filename: z.string().nullish(),
  processingIssue: imageProcessingIssue.nullish(),
  brandName: z.string().nullish(),
  expectedQuantity: z.number().nullish(),
  inventoryEntry: z
    .array(
      z.object({
        amount: z.object({ value: z.number().optional() }).optional(),
        location: z
          .object({ id: z.string().optional(), name: z.string().optional() })
          .nullish(),
      }),
    )
    .nullish(),
  onHandUnits: z.number().nullish(),
  cost: z.number().nullish(),
  date: z.string().nullish(),
  purchaseId: z.string().nullish(),
  vendor: z.string().nullish(),
  vendorId: z.string().nullish(),
  projectName: z.string().nullish(),
  primaryGtin: z.string().nullish(),
  quantityLedger: z
    .object({ expectedQuantity: z.number().optional() })
    .nullish(),
  createdAt: dateTime.nullish(),
  recipes: z
    .array(
      z.object({
        recipe: z
          .object({
            id: z.string(),
            name: z.string(),
            totals: z
              .object({
                cost: measureEstimate,
              })
              .nullish(),
          })
          .optional(),
      }),
    )
    .nullish(),
  amount: amount.optional(),
  product: z
    .object({
      id: z.string(),
      name: z.string(),
      price: z.number().nullish(),
    })
    .optional(),
  location: z.object({ id: z.string(), name: z.string() }).optional(),
  website: z.string().nullish(),
  purchaseCount: z.number().nullish(),
  vendorName: z.string().nullish(),
  orderId: z.string().nullish(),
  orderUrl: z.string().nullish(),
  statedTotal: z.number().nullish(),
  expenseTotal: z.number().nullish(),
  expenseCount: z.number().nullish(),
  unpricedExpenseCount: z.number().nullish(),
  reconciliation: rawPurchaseOut.shape.reconciliation.nullish(),
  financialReconciliation:
    rawPurchaseOut.shape.financialReconciliation.nullish(),
});

type FastProblemCard =
  | ProblemsFast[FastEntityProblemKey][number]
  | ProblemRowInput;
type ExactProblemPresentationRow = z.infer<
  typeof exactProblemPresentationRowSchema
>;
type FastProblemHydration = {
  soldTotals?: Map<
    string,
    {
      soldQuantity: number;
      proceeds: number;
      servingLocations: { id: string; name: string }[];
    }
  >;
};

const inventoryLocations = (row: ExactProblemPresentationRow) =>
  (row.inventoryEntry ?? []).flatMap((entry) =>
    entry.location?.id && entry.location.name
      ? [{ id: entry.location.id, name: entry.location.name }]
      : [],
  );

type FastExactPresenter = {
  fields: readonly string[];
  present: (
    row: unknown,
    hydration: FastProblemHydration | undefined,
  ) => FastProblemCard;
};

const selectedFastCard = <S extends z.ZodObject>(
  schema: S,
  present: (
    row: z.output<S>,
    hydration: FastProblemHydration | undefined,
  ) => FastProblemCard,
): FastExactPresenter => selectedProblemCard(schema, present);

const productRef = (row: ExactProblemPresentationRow) => ({
  id: row.id,
  name: String(row.name),
});

const amountField = (row: ExactProblemPresentationRow) =>
  row.amount ? field("Amount", `${row.amount.value} ${row.amount.unit}`) : null;

/**
 * An inventory row names its product and links it; the location badge
 * carries the recount root.
 */
const inventoryRow = (
  row: ExactProblemPresentationRow,
  fields: Parameters<typeof problemRow>[2],
) =>
  problemRow(
    "inventory",
    { id: row.id, name: row.product?.name ?? row.id },
    fields,
    [
      ...(row.product ? [recordBadge("product", row.product)] : []),
      ...(row.location ? locationBadges([row.location]) : []),
    ],
  );

const exitExpenseFields = (row: ExactProblemPresentationRow) => [
  field("Cost", formatCurrency(Math.abs(Number(row.cost)))),
  row.date ? field("Sold", row.date) : null,
];

const fastExactPresenters = {
  duplicateInventory: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({
        id: true,
        name: true,
        brandName: true,
        expectedQuantity: true,
        inventoryEntry: true,
      })
      .required(),
    (row) => {
      const locations = inventoryLocations(row);
      return problemRow(
        "product",
        productRef(row),
        [
          manufacturerField(row.brandName),
          field(
            "Entries",
            `${countLabel(locations.length, "entry")} across ${countLabel(uniqBy(locations, (l) => l.id).length, "location")}`,
            "warning",
          ),
          row.expectedQuantity != null
            ? field("Expected", String(row.expectedQuantity))
            : null,
        ],
        locationBadges(uniqBy(locations, (l) => l.id)),
      );
    },
  ),
  soldButStillStocked: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({
        id: true,
        name: true,
        brandName: true,
        onHandUnits: true,
        inventoryEntry: true,
      })
      .required(),
    (row, hydration) => {
      const totals = hydration?.soldTotals?.get(row.id);
      if (!totals) {
        throw new Error(
          `Canonical sold-but-stocked Problem selected ${row.id}, but bounded presentation hydration found no row`,
        );
      }
      return problemRow(
        "product",
        productRef(row),
        [
          manufacturerField(row.brandName),
          field("Sold", String(totals.soldQuantity)),
          field("On a shelf", String(Number(row.onHandUnits ?? 0)), "warning"),
          field("Recovered", formatCurrency(Math.abs(totals.proceeds))),
        ],
        locationBadges(
          uniqBy(
            [...inventoryLocations(row), ...totals.servingLocations],
            (location) => location.id,
          ),
        ),
      );
    },
  ),
  unlinkedExitExpenses: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({
        id: true,
        name: true,
        cost: true,
        date: true,
        vendor: true,
        vendorId: true,
        purchaseId: true,
      })
      .required(),
    (row) =>
      problemRow("expense", productRef(row), exitExpenseFields(row), [
        // A chip whose name is its code resolves through a per-row lookup;
        // naming it here keeps the section to one request.
        ...(row.purchaseId
          ? [
              recordBadge("purchase", {
                id: row.purchaseId,
                name: row.vendor ? `${row.vendor} purchase` : "Purchase",
              }),
            ]
          : []),
        ...(row.vendorId && row.vendor
          ? [recordBadge("vendor", { id: row.vendorId, name: row.vendor })]
          : []),
      ]),
  ),
  purchaselessExitExpenses: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({ id: true, name: true, cost: true, date: true, projectName: true })
      .required(),
    (row) =>
      problemRow("expense", productRef(row), [
        row.projectName ? field("Project", row.projectName) : null,
        ...exitExpenseFields(row),
      ]),
  ),
  imageProcessingIssues: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({ id: true, filename: true, processingIssue: true })
      .required(),
    (row) =>
      problemRow(
        "image",
        { id: row.id, name: row.filename ?? "(unnamed image)" },
        [
          row.processingIssue === "failed"
            ? field("Issue", "Processing failed", "destructive")
            : field("Issue", "Cutout eligibility needs review", "warning"),
        ],
      ),
  ),
  kitsCountedTwice: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({
        id: true,
        name: true,
        brandName: true,
        onHandUnits: true,
        quantityLedger: true,
      })
      .required(),
    (row) =>
      problemRow("product", productRef(row), [
        manufacturerField(row.brandName),
        field(
          "Stocked",
          `${Number(row.onHandUnits ?? 0)} as itself, plus its parts`,
          "warning",
        ),
        field(
          "Bought",
          String(Number(row.quantityLedger?.expectedQuantity ?? 0)),
        ),
      ]),
  ),
  understatedCostMeals: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({ id: true, name: true, date: true, recipes: true })
      .required(),
    (row) => {
      const affectedRecipes = (row.recipes ?? []).flatMap((entry) => {
        const recipe = entry.recipe;
        const cost = recipe?.totals?.cost;
        const coverage = cost ? estimateCoverage(cost) : undefined;
        return recipe && coverage && coverage.covered < coverage.total
          ? [
              {
                id: recipe.id,
                name: recipe.name,
                costCovered: coverage.covered,
                ingredientCount: coverage.total,
              },
            ]
          : [];
      });
      return allProblemsSchema.shape.understatedCostMeals.element.parse({
        id: row.id,
        name: row.name ?? null,
        date: row.date,
        affectedRecipes,
        recipeCount: affectedRecipes.length,
      });
    },
  ),
  unknownParkedItems: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({ id: true, amount: true, product: true, location: true })
      .required(),
    (row) => inventoryRow(row, [amountField(row)]),
  ),
  inventoryWithoutPricePath: selectedFastCard(
    exactProblemPresentationRowSchema
      .pick({ id: true, amount: true, product: true, location: true })
      .required()
      .extend({
        product: exactProblemPresentationRowSchema.shape.product
          .unwrap()
          .extend({
            price: z.number(),
          }),
      }),
    (row) =>
      // The price is what the unit WOULD be valued against — the row exists
      // precisely because no conversion reaches it.
      inventoryRow(row, [
        amountField(row),
        field(
          "Unreachable price",
          `${formatCurrency(row.product.price)} each`,
          "warning",
        ),
      ]),
  ),
} satisfies Record<FastEntityProblemKey, FastExactPresenter>;

/**
 * Card-only projections for exact fast Problems: the entity list already chose
 * these rows, so no predicate, grouping or ordering may enter here. The
 * projection is validated against the declared wire schema.
 */
const presentSingleFastProblem = async (
  db: Database,
  key: FastEntityProblemKey,
  page: ExactProblemPage,
): Promise<unknown[]> => {
  const hydration =
    key === "soldButStillStocked"
      ? {
          soldTotals: await loadSoldButStockedPresenterTotals(
            db,
            page.data.map((row) => row.id),
          ),
        }
      : undefined;
  return allProblemsSchema.shape[key].parse(
    page.data.map((row) => fastExactPresenters[key].present(row, hydration)),
  );
};

const FAST_ENTITY_PROBLEM_KEYS = [
  "duplicateInventory",
  "soldButStillStocked",
  "kitsCountedTwice",
  "unlinkedExitExpenses",
  "purchaselessExitExpenses",
  "imageProcessingIssues",
  "understatedCostMeals",
  "unknownParkedItems",
  "inventoryWithoutPricePath",
] as const satisfies readonly ProblemKey[];

type FastEntityProblemKey = (typeof FAST_ENTITY_PROBLEM_KEYS)[number];

const isFastEntityProblemKey = (key: ProblemKey): key is FastEntityProblemKey =>
  FAST_ENTITY_PROBLEM_KEYS.some((candidate) => candidate === key);

for (const key of FAST_ENTITY_PROBLEM_KEYS) {
  const fields = fastExactPresenters[key].fields;
  const source = problemQueryDeclarations().find(
    (entry) => entry.key === key,
  )?.source;
  const entity =
    source?.kind === "entity"
      ? listEntities.find((entity) => entity === source.entity)
      : undefined;
  if (!entity) throw new Error(`Selected Problem has no list entity: ${key}`);
  selectedListProjection(ENTITY_REPOSITORY_READ_SCHEMAS[entity], fields);
}

/**
 * Household-tracker Problems are the attention rules the /projects overview
 * computes (computeAttentionItems), one Problem per rule.
 */
type TrackerEntityProblemKey = Exclude<
  (typeof projectAttentionProblemKeys)[number],
  "projectsWithDateDrift"
>;

const isTrackerEntityProblemKey = (
  key: ProblemKey,
): key is TrackerEntityProblemKey =>
  key !== "projectsWithDateDrift" && isProjectAttentionProblemKey(key);

/**
 * Presentation only. Membership, order and count come from the exact page;
 * each selected row is looked up in the rule engine's own output so the card
 * shows the same measurements and wording as the projects dashboard and MCP.
 */
const presentTrackerProblem = (
  key: TrackerEntityProblemKey,
  page: ExactProblemPage,
  items: readonly ProjectAttentionItem[],
): ProjectAttentionItem[] => {
  const entry = Object.entries(TRACKER_PROBLEM_KEY_BY_TYPE).find(
    ([, problemKey]) => problemKey === key,
  );
  if (!entry) throw new Error(`No attention type declared for "${key}"`);
  const type = projectAttentionTypeSchema.parse(entry[0]);
  const byId = new Map(
    items
      .filter((item) => item.type === type)
      .map((item) => [item.entityId, item]),
  );
  return page.data.flatMap((row) => {
    const item = byId.get(z.object({ id: z.string() }).parse(row).id);
    // A miss is a benign race: membership and the rule engine each evaluate
    // `householdLocalDate()`, so a request straddling local midnight can
    // disagree about "overdue". The count still comes from the page.
    return item ? [item] : [];
  });
};

/** Execute only one registry entry for focused MCP/problem consumers. */
export const findEntityProblemByType = async (
  db: Database,
  key: ProblemKey,
  upcLookupClient: UpcLookupBatchPort,
  usdaClient: UsdaFoodBatchPort,
  page?: { pageIndex: number; pageSize: number },
): Promise<{
  type: ProblemKey;
  items: unknown[];
  total: number;
  incompleteProjectIds?: ProjectAttentionIncompleteIds;
}> => {
  const attentionItems = isProjectAttentionProblemKey(key)
    ? await computeAttentionItems(db)
    : undefined;
  const result = await executeProblem(db, key, {
    diagnostic: { upcLookupClient, attentionItems },
    ...(page ? { pageIndex: page.pageIndex, sampleSize: page.pageSize } : {}),
    fields: isTrackerEntityProblemKey(key) ? ["id"] : undefined,
  });
  if (isFastEntityProblemKey(key)) {
    return {
      type: key,
      items: await presentSingleFastProblem(db, key, result),
      total: result.count,
    };
  }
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
  if (attentionItems !== undefined && isTrackerEntityProblemKey(key)) {
    return {
      type: key,
      items: presentTrackerProblem(key, result, attentionItems.items),
      total: result.count,
      incompleteProjectIds: attentionItems.incompleteProjectIds,
    };
  }
  return {
    type: key,
    items: [...result.items],
    total: result.count,
    ...(attentionItems
      ? { incompleteProjectIds: attentionItems.incompleteProjectIds }
      : {}),
  };
};
