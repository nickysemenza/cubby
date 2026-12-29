import type { ActorContext } from "@cubby/schemas/context";
import type { ProductId } from "@cubby/schemas/identifiers";
import { unitMappingInput } from "@cubby/schemas/unitmapping";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, asc } from "drizzle-orm";
import { z } from "zod";

import {
  groupedNutritionRepair,
  nutritionRepair,
  type repairSelection,
} from "~/contracts/nutrition-repair";
import {
  markNeedsYouAnswered,
  upsertNeedsYouQuestion,
  dismissNeedsYouByDedupeKey,
} from "~/domains/needs-you/server/repo/needs-you";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { loadAllGtins } from "~/domains/product/server/repo/gtin";
import { loadStoredNutritionProducts } from "~/domains/product/server/repo/nutrition-facts";
import { getProductUsdaSuggestionSource } from "~/domains/product/server/repo/usda-suggestion-source";
import { genericReferenceId } from "~/lib/label-nutrition";
import {
  calculateFoodAmount,
  productServingGrams,
} from "~/lib/meal-food-nutrition";
import { formatServingSize } from "~/lib/number-format";
import { servingBasisUnit } from "~/lib/unit-mapping-utils";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { ingredient, product } from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { createAppError } from "~/server/errors/app-error";

import { nutritionImpact } from "./nutrition-impact";
import { labelEvidence, sameLabelFacts } from "./nutrition-label-evidence";
import type { FoodLookup } from "./nutrition-usda";
import {
  BRANDED_REVIEW_PREFIX,
  losesReportedNutrients,
  matchesBrandedLabel,
  matchesBrandedVariant,
  matchesFood,
  servingText,
} from "./nutrition-usda";

export type Repair = z.output<typeof nutritionRepair>;
type Choice = z.output<typeof repairSelection>;
const factKeys = ["fdcId", "packageAmount", "servingGrams", "label"] as const;
const fieldSourcesSchema = z.partialRecord(z.enum(factKeys), z.string());
type FieldSources = z.output<typeof fieldSourcesSchema>;
const stored = z.object({
  proposal: groupedNutritionRepair,
  stamp: z.string(),
  foodStamp: z.string().optional(),
  listingGtins: z.record(z.string(), z.string().regex(/^\d{14}$/u)).optional(),
  fieldSources: z.record(z.string(), fieldSourcesSchema).optional(),
});
const stale = () =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    "The food or proposed changes have changed. Review fresh evidence before saving.",
  );
const cluster = (id: string) => "nutrition-repair:" + id;

async function checkListingBarcodes(
  db: Database,
  listingGtins: Record<string, string>,
  foods: ReadonlyArray<{ id: string; rowId: ProductId }>,
  linked: Set<string>,
  deliberate: Set<string>,
) {
  const listings = Object.entries(listingGtins);
  if (listings.length) {
    const gtins = await loadAllGtins(
      db,
      foods.map((f) => f.rowId),
    );
    for (const [id, code] of listings) {
      const food = foods.find((f) => f.id === id);
      if (
        !food ||
        !code ||
        !gtins.get(food.rowId)?.includes(code) ||
        linked.has(food.rowId)
      )
        throw stale();
      deliberate.add(id);
    }
  }
}

async function inputs(
  db: Database,
  proposal: Repair,
  usda?: FoodLookup,
  listingGtins: Record<string, string> = {},
  fieldSources: Record<string, FieldSources> = {},
) {
  const q = repositoryQueries(db);
  const [ing] = await q
    .select()
    .from(ingredient)
    .where(
      and(
        eq(ingredient.shortcode, proposal.ingredientId),
        notDeleted(ingredient),
      ),
    );
  if (!ing) throw stale();
  const identities = await q
    .select({
      id: product.id,
      name: product.name,
      updated: product.updatedAt,
      fdc: product.fdc_id,
    })
    .from(product)
    .where(and(eq(product.ingredientId, ing.id), notDeleted(product)))
    .orderBy(asc(product.id));
  const rows = await loadStoredNutritionProducts(db, {
    ingredientIds: [ing.id],
  });
  const foods = identities.map((i) => {
    const food = rows.find((p) => p.rowId === i.id);
    if (!food) throw stale();
    return {
      ...food,
      name: i.name,
      unitMappings: food.unitMappings.sort((a, b) => a.id.localeCompare(b.id)),
    };
  });
  const links = proposal.products
    .filter((c) => c.fdcId != null)
    .sort((a, b) => a.id.localeCompare(b.id));
  const matches = new Map<
    string,
    NonNullable<(typeof foods)[number]["food"]>
  >();
  const deliberate = new Set<string>();
  await checkListingBarcodes(
    db,
    listingGtins,
    foods,
    new Set(identities.filter((i) => i.fdc != null).map((i) => i.id)),
    deliberate,
  );
  const brandedEvidence = [];
  const isVerifiedBranded = (change: ProposedProduct) =>
    (fieldSources[change.id]?.fdcId ?? change.source).startsWith(
      BRANDED_REVIEW_PREFIX,
    );
  const verifiedBranded = links.filter(isVerifiedBranded);
  const packageLabels = await (verifiedBranded.length
    ? labelEvidence(
        db,
        foods
          .filter((food) =>
            verifiedBranded.some((change) => change.id === food.id),
          )
          .map((food) => food.rowId),
      )
    : Promise.resolve(null));
  if (links.length) {
    const gtins = await loadAllGtins(
      db,
      foods.map((f) => f.rowId),
    );
    const summaries = await usda?.findFoodsBatch(
      links.map((c) => ({ kind: "fdc" as const, fdc_id: c.fdcId! })),
    );
    for (const [i, c] of links.entries()) {
      const target = foods.find((f) => f.id === c.id);
      const summary = summaries?.[i];
      const linked = identities.find((t) => t.id === target?.rowId)?.fdc;
      const replacesReference =
        linked != null &&
        genericReferenceId(target?.food ?? null) === linked &&
        !!summary?.brandedFoodInfo &&
        !isVerifiedBranded(c);
      if (
        !target ||
        ((target.food || linked) && !replacesReference) ||
        target.labelNutrition ||
        !summary ||
        summary.fdc_id !== c.fdcId ||
        !Object.keys(summary.nutritionInfo.nutrientsPer100).length
      )
        throw stale();
      const barcodes = gtins.get(target.rowId) ?? [];
      if (isVerifiedBranded(c)) {
        const label = packageLabels?.get(target.rowId);
        const identity = await getProductUsdaSuggestionSource(db, target.rowId);
        if (
          !identity ||
          identity.gtins.length ||
          barcodes.length ||
          !label ||
          !matchesBrandedVariant(summary, identity.name, identity.brandName) ||
          !matchesBrandedLabel(summary, label)
        )
          throw stale();
        deliberate.add(target.id);
        brandedEvidence.push([target.id, label]);
      } else if (!matchesFood(summary, barcodes, target.name, ing.name)) {
        throw stale();
      }
      if (replacesReference) {
        if (!target.food || losesReportedNutrients(target.food, summary))
          throw stale();
        deliberate.add(target.id);
      }
      matches.set(target.id, summary);
    }
  }
  const fromImages = proposal.products.filter((change) =>
    change.label?.source?.startsWith("Package label "),
  );
  if (fromImages.length) {
    const evidence = await labelEvidence(
      db,
      foods
        .filter((f) => fromImages.some((change) => change.id === f.id))
        .map((f) => f.rowId),
    );
    for (const change of fromImages) {
      const food = foods.find((f) => f.id === change.id);
      const label = food && evidence.get(food.rowId);
      if (
        !label ||
        label.source !== change.label?.source ||
        !sameLabelFacts(label, change.label)
      )
        throw stale();
    }
  }
  const stamp = await sha256Hex(
    JSON.stringify([
      ing.updatedAt,
      identities,
      foods,
      ...matches.values(),
      ...brandedEvidence,
    ]),
  );
  const foodStamp = matches.size
    ? await sha256Hex(JSON.stringify([ing.updatedAt, identities, foods]))
    : stamp;
  return { ing, foods, stamp, matches, foodStamp, deliberate };
}

const MASS_UNITS = new Set([
  "mg",
  "milligram",
  "milligrams",
  "g",
  "gram",
  "grams",
  "kg",
  "kilogram",
  "kilograms",
  "oz",
  "ounce",
  "ounces",
  "lb",
  "lbs",
  "pound",
  "pounds",
]);

type Food = Awaited<ReturnType<typeof inputs>>["foods"][number];
function hasUnitMapping(food: Food, units: readonly string[]) {
  return food.unitMappings.some((m) =>
    [m.a, m.b].some((side) => units.includes(side.unit.toLowerCase())),
  );
}
export function hasPackageWeight(food: Pick<Food, "unitMappings">) {
  return food.unitMappings.some((m) => {
    const a = m.a.unit.toLowerCase();
    const b = m.b.unit.toLowerCase();
    return (
      m.a.value > 0 &&
      m.b.value > 0 &&
      ((COUNT_UNITS.includes(a) && MASS_UNITS.has(b)) ||
        (COUNT_UNITS.includes(b) && MASS_UNITS.has(a)))
    );
  });
}
function packageCoverage(foods: Food[]) {
  let weights = 0;
  let calories = 0;
  let servings = 0;
  for (const product of foods) {
    if (hasPackageWeight(product)) weights++;
    const unit = product.labelNutrition ? "g" : servingBasisUnit(product.food);
    const { kcal } = calculateFoodAmount(
      { value: 100, unit },
      { kind: "product", product },
    ).totals.nutrition;
    if ("lower" in kcal) calories++;
    if (
      productServingGrams(product) ||
      (product.food && servingText(product.food))
    )
      servings++;
  }
  return { weights, calories, servings, total: foods.length };
}

export const COUNT_UNITS = [
  "each",
  "whole",
  "package",
  "packages",
  "pack",
  "packs",
  "pouch",
  "pouches",
  "bag",
  "bags",
  "box",
  "boxes",
  "bottle",
  "jar",
  "can",
  "tin",
  "tub",
  "carton",
  "sack",
  "packet",
  "container",
];
function patch(food: Food, change: ProposedProduct, sources?: FieldSources) {
  if (
    (change.label &&
      (food.labelNutrition ||
        change.label.formulation ||
        change.label.inferredZeroNutrients?.length)) ||
    (change.packageAmount && hasUnitMapping(food, COUNT_UNITS)) ||
    (change.servingGrams &&
      (productServingGrams(food) != null ||
        hasUnitMapping(food, ["serving", "servings"])))
  )
    return null;
  const extras = [
    ...(change.packageAmount
      ? [
          {
            a: { value: 1, unit: "each" },
            b: change.packageAmount,
            source: sources?.packageAmount ?? change.source,
          },
        ]
      : []),
    ...(change.servingGrams
      ? [
          {
            a: { value: 1, unit: "serving" },
            b: { value: change.servingGrams, unit: "g" },
            source: sources?.servingGrams ?? change.source,
          },
        ]
      : []),
  ];
  return {
    ...(change.fdcId ? { fdc_id: change.fdcId } : {}),
    ...(change.label
      ? {
          labelNutrition: {
            ...change.label,
            source: change.label.source?.startsWith("Package label ")
              ? change.label.source
              : (sources?.label ?? change.source),
          },
        }
      : {}),
    ...(extras.length
      ? {
          unitMappings: [
            ...food.unitMappings.map((m) => unitMappingInput.parse(m)),
            ...extras,
          ],
        }
      : {}),
  };
}

type ProposedProduct = Repair["products"][number];

/** Each proposed write has a stable identity across rescans and regrouping. */
function proposedFacts(change: ProposedProduct) {
  const { id, fdcId, packageAmount, servingGrams, label } = change;
  const facts = {
    fdcId,
    packageAmount,
    servingGrams,
    label: label
      ? {
          servingGrams: label.servingGrams,
          nutrients: Object.entries(label.nutrients).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        }
      : undefined,
  };
  return factKeys.flatMap((key) => {
    const value = facts[key];
    return value === undefined
      ? []
      : [{ key, fingerprint: JSON.stringify([id, key, value]) }];
  });
}

function mergePendingProduct(
  prior: ProposedProduct,
  next: ProposedProduct,
  priorSources: FieldSources = {},
  hasListing: boolean,
) {
  const held = { change: prior, sources: priorSources };
  const merged = { ...prior, ...next };
  const sources: FieldSources = {};
  const nextFacts = new Map(
    proposedFacts(next).map(({ key, fingerprint }) => [key, fingerprint]),
  );
  for (const { key, fingerprint } of proposedFacts(prior)) {
    const priorSource = priorSources[key] ?? prior.source;
    const nextFingerprint = nextFacts.get(key);
    if (nextFingerprint && nextFingerprint !== fingerprint) {
      // Keep the pending review when incoming evidence competes with its facts.
      if (hasListing || priorSource !== next.source) return held;
      continue;
    }
    if (
      key === "label" &&
      nextFingerprint === fingerprint &&
      next.label?.source?.startsWith("Package label ") &&
      !hasListing
    ) {
      // The incoming panel was verified against the current photo above.
      continue;
    }
    // Keep the original evidence when a rescan repeats or omits this fact.
    Object.assign(merged, { [key]: prior[key] });
    sources[key] = priorSource;
  }
  for (const key of nextFacts.keys()) sources[key] ??= next.source;
  merged.source = [...new Set(Object.values(sources))].join(" · ");
  const checked =
    groupedNutritionRepair.shape.products.element.safeParse(merged);
  // A label cannot be combined with a USDA link or a standalone serving.
  if (!checked.success) return held;
  for (const key of factKeys) {
    if (sources[key] === checked.data.source) delete sources[key];
  }
  return { change: checked.data, sources };
}

export async function stageNutritionRepair(
  db: Database,
  raw: Repair,
  usda?: FoodLookup,
  listingGtins: Record<string, string> = {},
) {
  const requested = nutritionRepair.parse(raw);
  return withMoneyLock(db, async (tx) => {
    const clusterKey = cluster(requested.ingredientId);
    const existing = await repositoryQueries(tx)
      .select()
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.clusterKey, clusterKey));
    const closedFacts = new Set(
      existing.flatMap((row) =>
        row.status === "open" || row.metadata?.superseded === true
          ? []
          : (stored.safeParse(row.metadata).data?.proposal.products ?? [])
              .flatMap(proposedFacts)
              .map(({ fingerprint }) => fingerprint),
      ),
    );
    const products = requested.products.flatMap((change) => {
      const facts = proposedFacts(change);
      const reviewed = facts.filter(({ fingerprint }) =>
        closedFacts.has(fingerprint),
      );
      if (reviewed.length === facts.length) return [];
      const unreviewed = { ...change };
      for (const { key } of reviewed) delete unreviewed[key];
      return [unreviewed];
    });
    if (!products.length) return { staged: false };

    const open = existing.find((row) => row.status === "open");
    const openMetadata = stored.safeParse(open?.metadata).data;
    // A bounded scan says nothing about packages outside this page.
    // Never carry evidence across a change to the underlying foods.
    const incoming = { ...requested, products };
    const current = await inputs(tx, incoming, usda, listingGtins);
    // Append sibling listings only to an unchanged listing review. Capture
    // cannot adjudicate a competing panel or refresh a USDA proposal.
    if (
      open &&
      Object.keys(listingGtins).length &&
      (!openMetadata ||
        openMetadata.foodStamp !== current.foodStamp ||
        openMetadata.proposal.products.some(
          (prior) =>
            !openMetadata.listingGtins?.[prior.id] ||
            products.some((change) => change.id === prior.id),
        ))
    )
      return { staged: false };
    const requestedFacts = JSON.stringify(products);
    const incomingListingGtins = listingGtins;
    const fieldSources: Record<string, FieldSources> = {};
    if (
      openMetadata &&
      (openMetadata.foodStamp ?? openMetadata.stamp) === current.foodStamp
    ) {
      for (const prior of openMetadata.proposal.products) {
        const index = products.findIndex((item) => item.id === prior.id);
        const next = products[index];
        const code = openMetadata.listingGtins?.[prior.id];
        if (code) listingGtins = { ...listingGtins, [prior.id]: code };
        const priorSources = openMetadata.fieldSources?.[prior.id];
        if (next) {
          const merged = mergePendingProduct(
            prior,
            next,
            priorSources,
            Boolean(code),
          );
          products[index] = merged.change;
          if (Object.keys(merged.sources).length)
            fieldSources[prior.id] = merged.sources;
        } else {
          products.push(prior);
          if (priorSources) fieldSources[prior.id] = priorSources;
        }
      }
    }
    const proposal = { ...requested, products };
    const factKey = (value: Repair) =>
      JSON.stringify(
        value.products
          .flatMap(proposedFacts)
          .map(({ fingerprint }) => fingerprint)
          .sort(),
      );
    const sameOpen =
      open &&
      openMetadata &&
      factKey(openMetadata.proposal) === factKey(proposal);
    const { ing, foods, stamp, foodStamp } =
      requestedFacts !== JSON.stringify(products) ||
      Object.keys(fieldSources).length ||
      listingGtins !== incomingListingGtins
        ? await inputs(tx, proposal, usda, listingGtins, fieldSources)
        : current;
    if (
      proposal.products.some((change) => {
        const food = foods.find((p) => p.id === change.id);
        return !food || !patch(food, change, fieldSources[change.id]);
      })
    )
      return { staged: false };
    if (
      sameOpen &&
      openMetadata.stamp === stamp &&
      openMetadata.proposal.products.every((prior) => {
        const current = products.find(({ id }) => id === prior.id);
        return prior.label?.source === current?.label?.source;
      })
    )
      return { staged: false };
    const dedupeKey = sameOpen
      ? open.dedupeKey
      : clusterKey +
        ":" +
        (await sha256Hex(factKey(proposal) + ":" + existing.length));
    if (open && !sameOpen) {
      if (!(await dismissNeedsYouByDedupeKey(tx, open.dedupeKey)))
        return { staged: false };
      await repositoryQueries(tx)
        .update(needsYouQuestion)
        .set({ metadata: { ...open.metadata, superseded: true } })
        .where(eq(needsYouQuestion.id, open.id));
    }
    const row = await upsertNeedsYouQuestion(tx, {
      clusterKey,
      dedupeKey,
      kind: "triage_decision",
      primaryEntity: "ingredient",
      primaryEntityId: ing.id,
      primaryShortcode: ing.shortcode,
      prompt: "Review package and nutrition details for " + ing.name,
      metadata: {
        proposal,
        stamp,
        foodStamp,
        ...(Object.keys(listingGtins).length ? { listingGtins } : {}),
        ...(Object.keys(fieldSources).length ? { fieldSources } : {}),
      },
      actions: [
        {
          kind: "dismiss",
          label: "Dismiss proposal",
          id: "dismiss",
          payload: {},
        },
      ],
    });
    return { staged: Boolean(row) };
  });
}

async function review(db: Database, choice: Choice, usda?: FoodLookup) {
  const [row] = await repositoryQueries(db)
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.id, choice.questionId),
        eq(needsYouQuestion.status, "open"),
      ),
    );
  if (!row || row.clusterKey !== cluster(row.primaryShortcode)) throw stale();
  const { proposal, stamp, listingGtins, fieldSources } = stored.parse(
    row.metadata,
  );
  const current = await inputs(db, proposal, usda, listingGtins, fieldSources);
  if (current.stamp !== stamp || row.primaryEntityId !== current.ing.id)
    throw stale();
  const products = proposal.products.map((change) => {
    const food = current.foods.find((p) => p.id === change.id);
    if (!food) throw stale();
    const reference = current.matches.get(food.id);
    return {
      id: food.id,
      name: food.name,
      change,
      ...(reference ? { fdcDescription: reference.foodInfo.description } : {}),
      ...(reference && !reference.brandedFoodInfo
        ? { genericReference: reference.foodInfo.description }
        : {}),
      ...(current.deliberate.has(food.id) ? { deliberateSelection: true } : {}),
    };
  });
  const chosen = new Set(
    choice.selected ??
      products.filter((p) => !current.deliberate.has(p.id)).map((p) => p.id),
  );
  const writes = current.foods.flatMap((food) => {
    const change = products.find((p) => p.id === food.id)?.change;
    if (!change || !chosen.has(food.id)) return [];
    const data = patch(food, change, fieldSources?.[change.id]);
    if (!data) throw stale();
    return [{ food, data }];
  });
  if (writes.length !== chosen.size) throw stale();
  const after = current.foods.map((food) => {
    const data = writes.find((w) => w.food.id === food.id)?.data;
    if (!data) return food;
    return {
      ...food,
      food: current.matches.get(food.id) ?? food.food,
      labelNutrition: data.labelNutrition ?? food.labelNutrition,
      unitMappings: [
        ...food.unitMappings,
        ...(data.unitMappings ?? [])
          .filter((m) => !("id" in m))
          .map((m) => ({
            ...m,
            id: food.rowId,
            createdAt: current.ing.updatedAt,
            updatedAt: current.ing.updatedAt,
            sourceMetadata: { type: "product" as const, productId: food.id },
          })),
      ],
    };
  });

  function describe(f: Food, value: number, unit: string) {
    const result = calculateFoodAmount(
      { value, unit },
      { kind: "product", product: f },
    );
    const format = (e: typeof result.totals.nutrition.kcal, suffix: string) => {
      if (!("lower" in e)) return "Unknown " + suffix;

      const show = (n: number) => String(Math.round(n * 100) / 100);
      return (
        show(e.lower) +
        (e.upper != null && e.upper !== e.lower ? "–" + show(e.upper) : "") +
        " " +
        suffix +
        (e.status === "partial" ? " partial" : "")
      );
    };
    return [
      format(result.totals.nutrition.kcal, "kcal"),
      format(result.totals.nutrition.protein, "g protein"),
    ].join(" · ");
  }
  const impact = writes.length
    ? await nutritionImpact(
        db,
        current.ing.id,
        writes.map((w) => w.food.rowId),
      )
    : { recipes: [], portions: [] };
  const comparisons = writes.flatMap(({ food }) => {
    const updated = after.find((f) => f.id === food.id)!;
    const change = proposal.products.find((p) => p.id === food.id)!;
    function size(f: Food) {
      const grams = productServingGrams(f);
      return grams
        ? formatServingSize(grams)
        : f.food
          ? servingText(f.food)
          : null;
    }
    function serving(f: Food) {
      const amount = size(f);
      return (amount ? amount + " · " : "") + describe(f, 1, "serving");
    }
    const unit = updated.labelNutrition ? "g" : servingBasisUnit(updated.food);
    const rows = [
      {
        basis: unit === "ml" ? "100 mL" : "100 g",
        before: describe(food, 100, unit),
        after: describe(updated, 100, unit),
      },
      {
        basis: "1 serving",
        before: serving(food),
        after: serving(updated),
      },
    ];
    const pack = change.packageAmount;
    if (pack)
      rows.push({
        basis: "1 package",
        before: "Weight unknown",
        after:
          pack.value +
          " " +
          pack.unit +
          " · " +
          describe(updated, pack.value, pack.unit),
      });
    return rows.map((row) => ({ ...row, productId: food.id }));
  });
  const coverage = {
    before: packageCoverage(current.foods),
    after: packageCoverage(after),
  };
  const revision = await sha256Hex(
    JSON.stringify([
      row.dedupeKey,
      current.stamp,
      writes.map((w) => w.food.id),
      comparisons,
      coverage,
      impact,
    ]),
  );
  const references = products.flatMap((p) =>
    p.genericReference && chosen.has(p.id) && p.change.fdcId
      ? [
          {
            source: p.id,
            description: p.genericReference,
            fdcId: p.change.fdcId,
          },
        ]
      : [],
  );
  return {
    preview: { revision, products, comparisons, coverage, ...impact },
    writes,
    references,
    metadata: row.metadata,
  };
}

export async function previewNutritionRepair(
  db: Database,
  choice: Choice,
  usda?: FoodLookup,
) {
  return (await review(db, choice, usda)).preview;
}
export async function approveNutritionRepair(
  db: Database,
  actor: ActorContext,
  choice: Choice & { revision: string },
  usda?: FoodLookup,
) {
  return withMoneyLock(db, async (tx) => {
    const { preview, writes, references, metadata } = await review(
      tx,
      choice,
      usda,
    );
    if (!writes.length || preview.revision !== choice.revision) throw stale();
    if (
      !(await markNeedsYouAnswered(tx, {
        id: choice.questionId,
        actionId: "apply_nutrition",
        userId: actor.userId,
      }))
    )
      throw stale();
    if (references.length) {
      await repositoryQueries(tx)
        .update(needsYouQuestion)
        .set({ metadata: { ...metadata, approvedRawReferences: references } })
        .where(eq(needsYouQuestion.id, choice.questionId));
    }
    for (const { food, data } of writes)
      await updateProduct(tx, food.rowId, data, actor);
    return { applied: writes.length };
  });
}
