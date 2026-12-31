import type { WAmount } from "@cubby/recipebridge";
import type {
  IngredientShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  hasKnownEstimate,
  type MeasureEstimate,
  nutrientKey,
} from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import {
  TIER1_NUTRIENT_KEYS,
  TIER1_NUTRIENTS,
  KEY_NUTRIENT_KEYS,
  type NutrientKey,
} from "@cubby/schemas/usda-food";
import { Link } from "@tanstack/react-router";
import type { ExpandedState } from "@tanstack/react-table";
import { cn } from "cn";
import { mapValues } from "es-toolkit";
import { useId, useMemo, useState } from "react";

import { UnitMappingDisplay } from "~/domains/units/ui/unit-mapping-display";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  createActionsColumnBase,
  createImageColumn,
} from "~/entity/table/column-helpers";
import RTable from "~/entity/table/table";
import {
  gradedKinds,
  ingredientConversionCoverage,
} from "~/lib/conversion-coverage";
import { formatNumberRange } from "~/lib/format-range";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatCurrencyRange } from "~/lib/number-format";
import { scaleNutrition } from "~/lib/nutrition-estimates";
import { type EstimateMeasure, formatEstimate } from "~/lib/nutrition-format";
import { ingredientUnitPrices } from "~/lib/price-mapping-utils";
import {
  buildWeightPresentation,
  resolveQuantityDisplay,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import type { RecipeCostingIngredient } from "~/lib/recipe-costing";
import type {
  IngredientDataItem,
  IngredientUsage,
  RecipeCosting,
} from "~/lib/recipe-costing";
import {
  type DecisionRecipeGraph,
  type ResolvedLineChoice,
  resolveLineChoice,
  resolveRecipeDecisions,
} from "~/lib/recipe-decisions";
import type { RecipeTotalsGap } from "~/lib/recipe-totals-gaps";
import { getAllUnitMappingsFromProduct } from "~/lib/unit-mapping-utils";
import { QuantityDisplay } from "~/ui/data-ink/quantity-display";
import { useTableColumnLayout } from "~/ui/data-ink/table/column-layout";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import {
  TreeExpandAllButton,
  TreeNodeCell,
} from "~/ui/data-ink/table/tree-node-cell";
import { PhoneRows, type PhoneRow } from "~/ui/domain/phone-rows";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { NoneValue } from "~/ui/primitives/none-value";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

import { CopyCorpusButton } from "./copy-corpus-button";
import { EstimateMarker } from "./estimate-marker";
import { FloorGlyph, FloorLegend } from "./floor-glyph";
import { MissingMeasureCell } from "./recipe-costing-coverage";
import { RecipeLineChoiceControls } from "./recipe-line-choice-controls";
import { scaleAmountList } from "./recipe-scaling";
import {
  computeScalingPercentages,
  formatScalingPct,
  pickDefaultBaseRowId,
} from "./recipe-scaling-pct";
import type { RecipeTreeNode, RecipeTreeRow } from "./recipe-tree";

// What an unmeasured estimated row shows in its Amounts cell, per usage.
// "absorbed" keeps its established meaning for frying oil; the rest read as
// what the estimate stands in for.
const ESTIMATE_AMOUNT_LABELS = {
  normal: undefined,
  frying_medium: "absorbed",
  seasoning: "to taste",
  pan_grease: "for the pan",
  garnish: "garnish",
  dredging: "coating",
  marinade: undefined,
} satisfies Record<IngredientUsage, string | undefined>;

// Stable empties for the loading state (referenced by cell renderers).
const EMPTY_ESTIMATED = new Map<string, IngredientUsage>();
const EMPTY_RECIPE_MAP: Readonly<Record<string, DecisionRecipeGraph>> = {};
const EMPTY_DECISIONS: RecipeDecisions = {};
const DEFAULT_NUTRIENT_KEYS = new Set<string>(KEY_NUTRIENT_KEYS);

// The row data with the re-anchorable scaling % + base flag + resolved line
// choice + optional recursive sub-recipe rows baked in. RTable memoizes rows
// and only re-renders them when `row.original` changes, so carrying resolved
// choice & scaling base in the row identity ensures clicks re-render immediately.
type ScalingRow = IngredientDataItem & {
  /** Stable unique row id across nested sub-recipe paths (`linePath`). */
  treeRowId: string;
  linePath: string;
  ownerRecipeId?: RecipeShortcode;
  scalingPct: number | null;
  isScalingBase: boolean;
  canPickScalingBase: boolean;
  estimatedUsage?: RecipeCosting["estimatedRows"] extends ReadonlyMap<
    string,
    infer Usage
  >
    ? Usage
    : never;
  resolved: ResolvedLineChoice;
  subRows?: ScalingRow[];
};

const getScalingRowId = (row: ScalingRow) => row.treeRowId;
const getScalingSubRows = (row: ScalingRow) => row.subRows;

const scaleWAmount = (amt: WAmount, factor: number): WAmount =>
  factor === 1
    ? amt
    : {
        ...amt,
        value: amt.value * factor,
        ...(amt.upper_value != null
          ? { upper_value: amt.upper_value * factor }
          : {}),
      };

const scaleResolvedAmounts = (
  resolved: ResolvedLineChoice,
  factor: number,
): ResolvedLineChoice =>
  factor === 1
    ? resolved
    : {
        ...resolved,
        amounts: scaleAmountList(resolved.amounts, factor),
      };

function buildSubRecipeScalingRows(
  node: RecipeTreeNode,
  nutritionFactor: number,
  nutritionUpperFactor?: number,
): ScalingRow[] {
  const childCosting = node.costing;
  const costingByRowId = new Map(
    (childCosting?.rows ?? []).map((row) => [row.id, row] as const),
  );
  const factor = node.cumulativeFactor;
  const rows: ScalingRow[] = [];

  for (const section of node.sections) {
    for (const treeRow of section.rows) {
      const base = costingByRowId.get(treeRow.id);
      if (!base) continue;
      const scaledPriceInfo =
        base.priceInfo && factor !== 1
          ? {
              ...base.priceInfo,
              price: base.priceInfo.price.map((p) => scaleWAmount(p, factor)),
              gram: base.priceInfo.gram.map((g) => scaleWAmount(g, factor)),
            }
          : base.priceInfo;
      const nestedSubRows =
        treeRow.kind === "subrecipe"
          ? buildSubRecipeScalingRows(
              treeRow.child,
              nutritionFactor,
              nutritionUpperFactor,
            )
          : undefined;
      rows.push({
        ...base,
        treeRowId: treeRow.linePath,
        linePath: treeRow.linePath,
        ownerRecipeId: node.recipe.id,
        priceInfo: scaledPriceInfo,
        nutrition: scaleNutrition(
          base.nutrition,
          factor * nutritionFactor,
          nutritionUpperFactor == null
            ? undefined
            : factor * nutritionUpperFactor,
        ),
        scalingPct: treeRow.kind === "stub" ? null : treeRow.pct,
        isScalingBase: false,
        canPickScalingBase: false,
        estimatedUsage: childCosting?.estimatedRows.get(treeRow.id),
        resolved: scaleResolvedAmounts(treeRow.resolved, factor),
        subRows: nestedSubRows,
      });
    }
  }
  return rows;
}

const NUTRIENT_OPTIONS: PickerOption[] = TIER1_NUTRIENT_KEYS.map((key) => ({
  value: key,
  label: TIER1_NUTRIENTS[key].displayName,
}));

/**
 * An estimate's figure without the "known · partial" prose: a partial (floor)
 * estimate renders its known subtotal followed by the quiet ◐ glyph.
 */
function EstimateFigure({
  estimate,
  measure,
  unit,
}: {
  estimate: MeasureEstimate;
  measure: EstimateMeasure;
  unit?: string;
}) {
  if (estimate.status !== "partial") {
    return <>{formatEstimate(estimate, measure, unit)}</>;
  }
  return (
    <>
      {formatEstimate({ ...estimate, status: "complete" }, measure, unit)}
      <FloorGlyph />
    </>
  );
}

const normalizeSourceText = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The raw source line adds nothing when, stripped of digits and punctuation,
 * it is just the normalized ingredient name.
 */
const sourceLineAddsDetail = (
  rawLine: string | null | undefined,
  name: string,
): rawLine is string => {
  if (!rawLine) return false;
  const raw = normalizeSourceText(rawLine);
  return raw.length > 0 && raw !== normalizeSourceText(name);
};

export const RecipeIngredientList: React.FC<{
  ingMap: Record<string, RecipeCostingIngredient> | undefined;
  /**
   * The unified engine result (computed by the parent — RecipeDetail — with
   * sub-recipe rollups, usage estimates, and baker percentages applied). Rows
   * already carry the consumption-model-adjusted measures, so the Cost/Weight/
   * Nutrition columns render estimates instead of "—" (or, for measured fry
   * oil, instead of the whole pot); `estimatedRows` drives the "est." markers.
   * Baker % is own-gram based, so the (unmeasured) oil row stays at "—".
   */
  costing: RecipeCosting | null;
  /** Recursive sub-recipe tree so sub-recipes expand inline inside the ingredient table. */
  tree?: RecipeTreeNode | null;
  /** The prioritized totals gaps (same source as the coverage popover) — makes
   * each missing Cost/Weight cell a deep-link to its fix. */
  gaps?: RecipeTotalsGap[];
  /** Current recipe's public id, for routing a sub-recipe's "set amount" fix. */
  recipeShortcode?: string;
  /** Nutrition-only basis projection; recipe amounts/cost stay at recipe scale. */
  nutritionFactor?: number;
  nutritionUpperFactor?: number;
  /** Root recipe graph for resolving multi-occurrence sub-recipe toggles. */
  rootRecipe?: DecisionRecipeGraph;
  /** Loaded sub-recipe closure for resolving default substitutes & nested paths. */
  recipeMap?: Readonly<Record<string, DecisionRecipeGraph>>;
  /** Active cook/plan decisions keyed by linePath. */
  decisions?: RecipeDecisions;
  onDecisionsChange?: (next: RecipeDecisions) => void;
  onPromoteOption?: (
    ownerRecipeId: RecipeShortcode,
    lineId: string,
    optionIndex: number,
  ) => void;
  onSetSubRecipeDefault?: (
    subRecipeId: RecipeShortcode,
    ingredientId: IngredientShortcode | null,
  ) => void;
  isMutating?: boolean;
  unitPreference: UnitSystemPreference;
}> = ({
  ingMap,
  costing,
  tree = null,
  gaps,
  recipeShortcode,
  nutritionFactor = 1,
  nutritionUpperFactor,
  rootRecipe,
  recipeMap = EMPTY_RECIPE_MAP,
  decisions = EMPTY_DECISIONS,
  onDecisionsChange,
  onPromoteOption,
  onSetSubRecipeDefault,
  isMutating = false,
  unitPreference,
}) => {
  const totals = costing?.totals;
  const estimatedRows = costing?.estimatedRows ?? EMPTY_ESTIMATED;
  const isMobile = useIsMobile();
  const [phoneTable, setPhoneTable] = useState(false);
  const [expanded, setExpanded] = useState<ExpandedState>({});
  const [focusedNutrient, setFocusedNutrient] =
    useState<(typeof TIER1_NUTRIENT_KEYS)[number]>("kcal");

  const substituteNames = useMemo(() => {
    if (tree || !ingMap) return undefined;
    const names: Record<string, string> = {};
    for (const [id, ing] of Object.entries(ingMap)) {
      names[id] = ing.name;
    }
    return names;
  }, [ingMap, tree]);

  // Index gaps for O(1) per-cell lookup: ingredient rows key on ingredientId,
  // sub-recipe rows key on the section-ingredient rowId (row.id).
  const gapByKey = useMemo(() => {
    const m = new Map<string, RecipeTotalsGap>();
    for (const gap of gaps ?? []) {
      m.set(gap.source === "ingredient" ? gap.ingredientId : gap.rowId, gap);
    }
    return m;
  }, [gaps]);
  const gapForRow = (row: ScalingRow): RecipeTotalsGap | undefined =>
    row.resolved.kind === "ingredient"
      ? gapByKey.get(row.resolved.targetId)
      : gapByKey.get(row.id);
  const renderNutrient = (row: ScalingRow, key: NutrientKey) => {
    if (row.resolved.excluded) return <NoneValue />;
    const estimate = row.nutrition[key];
    const nutrient = TIER1_NUTRIENTS[key];
    if (estimate.status !== "unavailable")
      return (
        <EstimateFigure
          estimate={estimate}
          measure={key === "kcal" ? "kcal" : "macro"}
          unit={nutrient.unit.toLowerCase()}
        />
      );
    const label = `Repair ${nutrient.displayName.toLowerCase()} data for ${row.resolved.name}`;
    return row.resolved.kind === "ingredient" ? (
      <Link
        to="/ingredients/$shortcode"
        params={{ shortcode: row.resolved.targetId }}
        aria-label={label}
        title={label}
        className="text-warning-ink underline decoration-dotted underline-offset-2"
      >
        —
      </Link>
    ) : (
      <Link
        to="/recipes/$shortcode"
        params={{ shortcode: row.resolved.targetId }}
        aria-label={label}
        title={label}
        className="text-warning-ink underline decoration-dotted underline-offset-2"
      >
        —
      </Link>
    );
  };

  // Scaling % (Modernist Cuisine's column): baker's percentage with a
  // re-anchorable 100% base instead of flour-only — the same single scaling
  // system the Spec view uses. Defaults to flour/heaviest; clicking a row's %
  // re-anchors it, recomputed client-side from resolved grams (no WASM call).
  const [pickedBaseId, setPickedBaseId] = useState<string | null>(null);
  const defaultBaseId = useMemo(
    () => (costing ? pickDefaultBaseRowId(costing) : null),
    [costing],
  );
  const pickedRow = costing?.rows.find((row) => row.id === pickedBaseId);
  const pickedWeight = pickedRow?.priceInfo?.gram;
  const baseId =
    pickedWeight?.isOk() &&
    pickedWeight.value.value > 0 &&
    !decisions[pickedBaseId!]?.excluded
      ? pickedBaseId
      : defaultBaseId;
  const scalingPct = useMemo(
    () =>
      costing
        ? computeScalingPercentages(costing, baseId)
        : new Map<string, number | null>(),
    [costing, baseId],
  );

  const resolvedByPath = useMemo(() => {
    if (tree || !rootRecipe) return null;
    return resolveRecipeDecisions(
      rootRecipe,
      recipeMap,
      decisions,
      substituteNames,
    ).resolvedByPath;
  }, [tree, rootRecipe, recipeMap, decisions, substituteNames]);

  const rootTreeRowById = useMemo(() => {
    const map = new Map<string, RecipeTreeRow>();
    if (!tree) return map;
    for (const section of tree.sections) {
      for (const row of section.rows) {
        map.set(row.id, row);
      }
    }
    return map;
  }, [tree]);

  // Bake the scaling % + base flag + resolved choice + recursive sub-recipe
  // rows into each row so re-anchoring or option toggling changes
  // `row.original` and re-renders the memoized RTable rows.
  const displayData: ScalingRow[] = useMemo(
    () =>
      (costing?.rows ?? []).map((r) => {
        const treeRow = rootTreeRowById.get(r.id);
        const subRows =
          treeRow?.kind === "subrecipe"
            ? buildSubRecipeScalingRows(
                treeRow.child,
                nutritionFactor,
                nutritionUpperFactor,
              )
            : undefined;
        return {
          ...r,
          treeRowId: r.id,
          linePath: r.id,
          ownerRecipeId: rootRecipe?.id,
          nutrition: scaleNutrition(
            r.nutrition,
            nutritionFactor,
            nutritionUpperFactor,
          ),
          scalingPct: scalingPct.get(r.id) ?? null,
          isScalingBase: r.id === baseId,
          canPickScalingBase: true,
          estimatedUsage: estimatedRows.get(r.id),
          resolved:
            treeRow?.resolved ??
            resolvedByPath?.get(r.id) ??
            resolveLineChoice(r, r.id, recipeMap, decisions, substituteNames),
          subRows,
        };
      }),
    [
      costing,
      rootTreeRowById,
      estimatedRows,
      rootRecipe?.id,
      scalingPct,
      baseId,
      nutritionFactor,
      nutritionUpperFactor,
      resolvedByPath,
      recipeMap,
      decisions,
      substituteNames,
    ],
  );
  const baseRowName =
    (baseId ? displayData.find((row) => row.id === baseId) : undefined)
      ?.resolved.name ?? null;
  const hasAnySubRows = useMemo(
    () => displayData.some((row) => (row.subRows?.length ?? 0) > 0),
    [displayData],
  );
  const displayedNutrition = useMemo(
    () =>
      totals
        ? scaleNutrition(
            totals.estimates.nutrition,
            nutritionFactor,
            nutritionUpperFactor,
          )
        : null,
    [totals, nutritionFactor, nutritionUpperFactor],
  );

  const mappingInfoMap = useMemo(() => {
    if (!ingMap) return {};
    return mapValues(ingMap, (entry) => {
      const products = (entry.product ?? []).map((product) => ({
        ...product,
        name: product.name ?? null,
        packageForm: product.packageForm ?? null,
      }));
      const mappingsByProduct = products.map((p) =>
        getAllUnitMappingsFromProduct(p),
      );
      return {
        mappings: mappingsByProduct.flat(),
        coverage: ingredientConversionCoverage(
          products,
          gradedKinds(entry.naKinds),
          mappingsByProduct,
        ),
        prices: ingredientUnitPrices(products),
        products,
      };
    });
  }, [ingMap]);

  const renderChoice = (row: ScalingRow) => {
    const { name } = row.resolved;
    return (
      <RecipeLineChoiceControls
        row={row}
        linePath={row.linePath}
        ownerRecipeId={row.ownerRecipeId ?? rootRecipe?.id}
        resolved={row.resolved}
        rootRecipe={rootRecipe}
        recipeMap={recipeMap}
        decisions={decisions}
        onDecisionsChange={onDecisionsChange}
        onPromoteOption={onPromoteOption}
        onSetSubRecipeDefault={onSetSubRecipeDefault}
        isMutating={isMutating}
        renderPrimaryName={() =>
          row.resolved.kind === "ingredient" ? (
            <EntityRefLink
              entity="ingredient"
              id={row.resolved.targetId}
              name={name}
            />
          ) : (
            <EntityRefLink
              entity="recipe"
              id={row.resolved.targetId}
              name={name}
            />
          )
        }
      />
    );
  };
  const renderWeight = (row: ScalingRow) => {
    if (row.resolved.excluded) return <NoneValue />;
    const measure = row.priceInfo?.gram;
    if (!measure) return null;
    return (
      <span className="inline-flex items-baseline gap-1 whitespace-nowrap">
        {measure.isOk() ? (
          measure.value.upper_value != null &&
          measure.value.upper_value > measure.value.value ? (
            resolveQuantityDisplay(
              measure.value.value,
              "g",
              buildWeightPresentation(measure.value.value),
              unitPreference,
              measure.value.upper_value,
            ).primary
          ) : (
            <QuantityDisplay
              value={measure.value.value}
              basisUnit="g"
              presentation={buildWeightPresentation(measure.value.value)}
              preference={unitPreference}
              className="text-xs"
            />
          )
        ) : (
          <MissingMeasureCell
            gap={gapForRow(row)}
            currentRecipeShortcode={recipeShortcode ?? ""}
            reason={measure.error}
          />
        )}
        {row.estimatedUsage != null && measure.isOk() && <EstimateMarker />}
      </span>
    );
  };
  const renderCost = (row: ScalingRow) => {
    if (row.resolved.excluded) return <NoneValue />;
    const measure = row.priceInfo?.price;
    if (!measure) return null;
    return (
      <span>
        {measure.isOk() ? (
          <>
            {formatCurrencyRange(
              measure.value.value,
              measure.value.upper_value ?? undefined,
            )}
            {row.totalsMissing.price ? (
              <FloorGlyph reason="Known subtotal only — part of this line has no price yet." />
            ) : null}
          </>
        ) : (
          <MissingMeasureCell
            gap={gapForRow(row)}
            currentRecipeShortcode={recipeShortcode ?? ""}
            reason={measure.error}
          />
        )}
        {row.estimatedUsage != null && measure.isOk() && <EstimateMarker />}
      </span>
    );
  };

  const columnHelper = createCubbyColumnHelper<ScalingRow>();

  const columns = createCubbyColumnCollection<ScalingRow>((add) => {
    add(
      createImageColumn(columnHelper, {
        imageRef: (row) =>
          row.resolved.kind === "ingredient"
            ? {
                entityKind: "ingredient" as const,
                entityId: row.resolved.targetId,
              }
            : {
                entityKind: "recipe" as const,
                entityId: row.resolved.targetId,
              },
      }),
    );
    add(
      columnHelper.accessor((ingredient) => ingredient.resolved.name, {
        id: "ing name",
        header: "Ingredient",
        enableSorting: false,
        size: 240,
        minSize: 200,
        maxSize: 520,
        meta: { entityColumnRole: "identity" },
        footer: () => <span className="font-semibold">Totals</span>,
        cell: (info) => {
          const row = info.row.original;
          const rawLine = row.rawLine;
          const name = row.resolved.name;
          const hoverTitle =
            rawLine && rawLine !== name ? `${name} — ${rawLine}` : name;
          const showSource = sourceLineAddsDetail(rawLine, name);
          const content = (
            <div
              className="flex min-w-0 flex-col justify-center gap-0.5 leading-tight"
              title={hoverTitle}
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <div className="min-w-0 flex-1 overflow-hidden whitespace-nowrap">
                  {renderChoice(row)}
                </div>
                {rawLine && (
                  <CopyCorpusButton
                    label=""
                    rawLine={rawLine}
                    name={name}
                    amounts={row.resolved.amounts}
                    modifier={row.resolved.modifier}
                  />
                )}
              </div>
              {showSource ? (
                <span className="truncate text-2xs leading-tight text-muted-foreground">
                  {rawLine}
                </span>
              ) : null}
            </div>
          );

          if (!hasAnySubRows && info.row.depth === 0) return content;

          return (
            <TreeNodeCell
              depth={info.row.depth}
              canExpand={info.row.getCanExpand()}
              isExpanded={info.row.getIsExpanded()}
              onToggle={() => info.row.getToggleExpandedHandler()()}
              alignTopLevelLeaves={hasAnySubRows}
              dimmed={row.resolved.excluded}
              childCount={row.subRows?.length}
            >
              {content}
            </TreeNodeCell>
          );
        },
      }),
    );
    add(
      columnHelper.accessor((row) => row.resolved.amounts, {
        id: "amounts",
        header: "Amounts",
        enableSorting: false,
        size: 160,
        minSize: 156,
        meta: {
          numeric: true,
        },
        cell: (info) => {
          const row = info.row.original;
          const amounts = row.resolved.amounts;

          // Unmeasured estimated rows have no amount; flag the estimate here so
          // the derived weight/calorie values read as guesses, not measurements.
          const usage = row.estimatedUsage;
          if (!row.resolved.excluded && amounts.length === 0 && usage) {
            return (
              <Description as="span">
                {ESTIMATE_AMOUNT_LABELS[usage] ?? "estimated"}
                <EstimateMarker />
              </Description>
            );
          }

          return (
            <span
              className={cn(
                "inline-flex items-baseline justify-end gap-1 font-mono text-xs whitespace-nowrap tabular-nums",
                row.resolved.excluded && "text-muted-foreground line-through",
              )}
            >
              {amounts.map((amount, index) => (
                <span
                  // oxlint-disable-next-line react/no-array-index-key -- Ingredient amounts are a positional display list without stable ids, and equal amounts are valid.
                  key={index}
                >
                  {index > 0 ? " · " : null}
                  {tryFormatAmount(amount)}
                </span>
              ))}
            </span>
          );
        },
      }),
    );
    // Numeric columns are accessors (not display) so the sort key is the raw
    // number; the cell still renders the rich Result-aware view. Missing values
    // sink to the bottom in both directions via sortUndefined: "last".
    add(
      columnHelper.accessor(
        (row) =>
          !row.resolved.excluded && row.priceInfo?.gram.isOk()
            ? row.priceInfo.gram.value.value
            : undefined,
        {
          id: "grams",
          header: "Weight",
          size: 168,
          minSize: 160,
          meta: { numeric: true },
          sortUndefined: "last",
          footer: () =>
            totals ? (
              <div className="text-right font-mono tabular-nums">
                {totals.weightUpper != null &&
                Math.abs(totals.weightUpper - totals.weight) > 0.5 ? (
                  formatNumberRange(totals.weight, totals.weightUpper, (g) => {
                    const resolved = resolveQuantityDisplay(
                      g,
                      "g",
                      buildWeightPresentation(g),
                      unitPreference,
                    );
                    return resolved.primary;
                  })
                ) : (
                  <QuantityDisplay
                    value={totals.weight}
                    basisUnit="g"
                    presentation={buildWeightPresentation(totals.weight)}
                    preference={unitPreference}
                    className="text-xs"
                  />
                )}
              </div>
            ) : null,
          cell: (info) => {
            const row = info.row.original;
            return renderWeight(row);
          },
        },
      ),
    );
    add(
      columnHelper.accessor(
        (row) =>
          row.resolved.excluded ? undefined : (row.scalingPct ?? undefined),
        {
          id: "scalingPct",
          header: "Scaling %",
          meta: { numeric: true, className: "w-20" },
          sortUndefined: "last",
          cell: (props) => {
            const row = props.row.original;
            if (row.resolved.excluded) return <NoneValue />;
            const pct = row.scalingPct;
            if (pct == null) {
              return <NoneValue />;
            }
            if (!row.canPickScalingBase) {
              return (
                <span className="font-mono text-xs tabular-nums">
                  {formatScalingPct(pct)}
                </span>
              );
            }
            return (
              <button
                type="button"
                onClick={() => setPickedBaseId(row.id)}
                aria-pressed={row.isScalingBase}
                aria-label={
                  row.isScalingBase
                    ? `${row.resolved.name} is the 100% scaling base`
                    : `Set ${row.resolved.name} as the 100% scaling base (now ${formatScalingPct(pct)})`
                }
                title={
                  row.isScalingBase ? "100% scaling base" : "Set as 100% base"
                }
                className={cn(
                  "cursor-pointer rounded-chip border px-1.5 font-mono text-xs tabular-nums transition-colors duration-(--brand-motion-fast) ease-cozy",
                  row.isScalingBase
                    ? "border-primary/40 bg-primary/10 font-medium text-primary"
                    : "border-transparent hover:border-hairline-strong hover:text-primary",
                )}
              >
                {formatScalingPct(pct)}
              </button>
            );
          },
        },
      ),
    );
    add(
      columnHelper.accessor(
        (row) =>
          !row.resolved.excluded && row.priceInfo?.price.isOk()
            ? row.priceInfo.price.value.value
            : undefined,
        {
          id: "dollars",
          header: "Cost",
          meta: { numeric: true, className: "w-20" },
          sortUndefined: "last",
          footer: () =>
            totals ? (
              <div className="text-right font-mono whitespace-nowrap tabular-nums">
                <EstimateFigure
                  estimate={totals.estimates.cost}
                  measure="cost"
                />
              </div>
            ) : null,
          cell: (info) => {
            const row = info.row.original;
            return renderCost(row);
          },
        },
      ),
    );
    for (const key of [
      ...KEY_NUTRIENT_KEYS,
      ...TIER1_NUTRIENT_KEYS.filter((key) => !DEFAULT_NUTRIENT_KEYS.has(key)),
    ]) {
      const nutrient = TIER1_NUTRIENTS[key];
      add(
        columnHelper.accessor(
          (row) => {
            if (row.resolved.excluded) return undefined;
            const estimate = row.nutrition[key];
            return hasKnownEstimate(estimate) ? estimate.lower : undefined;
          },
          {
            id: `nutrient-${nutrient.code}`,
            header: `${nutrient.displayName} (${nutrient.unit.toLowerCase()})`,
            minSize: 104,
            meta: { numeric: true, className: "w-28" },
            sortUndefined: "last",
            footer: () =>
              displayedNutrition ? (
                <div className="text-right font-mono text-xs whitespace-nowrap tabular-nums">
                  <EstimateFigure
                    estimate={displayedNutrition[key]}
                    measure={key === "kcal" ? "kcal" : "macro"}
                    unit={nutrient.unit.toLowerCase()}
                  />
                </div>
              ) : null,
            cell: (info) => (
              <span className="text-xs whitespace-nowrap">
                {renderNutrient(info.row.original, key)}
              </span>
            ),
          },
        ),
      );
    }
    add(
      columnHelper.display({
        id: "mappings",
        header: "Unit Mappings",
        meta: {
          className: "w-36",
        },
        cell: (props) => {
          if (ingMap === undefined) {
            return "loading";
          }

          const id =
            props.row.original.resolved.kind === "ingredient"
              ? props.row.original.resolved.targetId
              : undefined;

          const info = id ? mappingInfoMap[id] : undefined;
          return (
            <UnitMappingDisplay
              mappings={info?.mappings ?? []}
              coverage={info?.coverage}
              products={info?.products}
              prices={info?.prices ?? null}
              title=""
              compact
              showCoverage
              showUnitPrice
            />
          );
        },
      }),
    );
    add(
      createActionsColumnBase(columnHelper, (row) =>
        row.resolved.kind === "ingredient"
          ? {
              to: "/ingredients/$shortcode" as const,
              params: { shortcode: row.resolved.targetId },
            }
          : {
              to: "/recipes/$shortcode" as const,
              params: { shortcode: row.resolved.targetId },
            },
      ),
    );
  });

  const { columns: tableColumns, defaultLayout } = useTableColumnLayout({
    columns,
    // The crisp six-column formula: Ingredient · Amounts · Weight · Scaling %
    // · Cost · kcal. Every other nutrient, Unit Mappings and the image stay in
    // the Columns menu, so nothing is lost and Totals never clip off the edge.
    initialColumnVisibility: {
      image: false,
      grams: true,
      scalingPct: true,
      mappings: false,
      ...Object.fromEntries(
        TIER1_NUTRIENT_KEYS.map((key) => [
          `nutrient-${TIER1_NUTRIENTS[key].code}`,
          key === "kcal",
        ]),
      ),
    },
  });
  const [columnVisibility, setColumnVisibility] = useState(
    defaultLayout.columnVisibility,
  );
  const table = useCubbyTable({
    data: displayData,
    columns: tableColumns,
    initialState: {
      columnOrder: defaultLayout.columnOrder,
      columnPinning: defaultLayout.columnPinning,
    },
    meta: { defaultLayout, rowContentVersion: { expanded, unitPreference } },
    enableFilters: false,
    getRowId: getScalingRowId,
    getSubRows: getScalingSubRows,
    paginateExpandedRows: false,
    state: {
      columnVisibility,
      expanded,
    },
    onColumnVisibilityChange: setColumnVisibility,
    onExpandedChange: setExpanded,
  });

  const hasExpandable = table
    .getCoreRowModel()
    .flatRows.some((row) => row.getCanExpand());
  const allExpanded = table.getIsAllRowsExpanded();

  const nutrientPickerId = useId();
  const selectNutrient = (key: (typeof TIER1_NUTRIENT_KEYS)[number]) => {
    setFocusedNutrient(key);
    const id = `nutrient-${TIER1_NUTRIENTS[key].code}`;
    setColumnVisibility((current) => ({ ...current, [id]: true }));
  };

  // On a phone each line is a name, its amount and what it costs; the full
  // table with every measure is one tap away.
  const showPhoneRows =
    isMobile && !phoneTable && costing !== null && displayData.length > 0;
  const phoneRows: PhoneRow[] = showPhoneRows
    ? displayData.map((row) => {
        const [amount, ...equivalents] = row.resolved.amounts;
        const excluded = row.resolved.excluded;
        const grams = row.priceInfo?.gram;
        return {
          kind: "row",
          id: row.treeRowId,
          title: renderChoice(row),
          trailing: amount ? (
            <span
              className={cn(
                "font-mono text-sm whitespace-nowrap tabular-nums",
                excluded && "text-muted-foreground line-through",
              )}
            >
              {tryFormatAmount(amount)}
            </span>
          ) : null,
          detail: excluded
            ? [{ id: "excluded", node: "Left out" }]
            : [
                ...equivalents.map((equivalent, index) => ({
                  id: `amount-${index}`,
                  node: tryFormatAmount(equivalent),
                })),
                ...(grams?.isOk() && amount?.unit !== "g"
                  ? [{ id: "weight", node: renderWeight(row) }]
                  : []),
                ...(row.priceInfo?.price
                  ? [{ id: "cost", node: renderCost(row) }]
                  : []),
              ],
        };
      })
    : [];

  return (
    <Stack gap="md">
      {showPhoneRows ? (
        <PhoneRows
          label="Ingredients"
          rows={phoneRows}
          onShowTable={() => setPhoneTable(true)}
        />
      ) : (
        <RTable
          table={table}
          // Costing is null until it loads; a recipe with no ingredients has
          // costed zero rows and shows the empty table, not a spinner.
          isLoading={costing === null}
          ariaLabel="Recipe Ingredients Table"
          embedded
          showColumnMenu
          additionalToolbarContent={
            <div className="flex items-center gap-2">
              {hasExpandable ? (
                <TreeExpandAllButton
                  allExpanded={allExpanded}
                  hasExpandable={hasExpandable}
                  onToggleAll={() => table.toggleAllRowsExpanded(!allExpanded)}
                />
              ) : null}
              {baseRowName ? (
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <span className="font-mono tabular-nums">100%</span>
                  <span>=</span>
                  <span className="max-w-40 truncate text-foreground">
                    {baseRowName}
                  </span>
                  {pickedBaseId !== null && pickedBaseId !== defaultBaseId ? (
                    <>
                      <span aria-hidden>·</span>
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        onClick={() => setPickedBaseId(null)}
                      >
                        Reset
                      </Button>
                    </>
                  ) : null}
                </span>
              ) : null}
            </div>
          }
          getRowClassName={(row) =>
            row.original.resolved.excluded
              ? "opacity-55"
              : // Wash estimated rows in a soft honey tint so usage-adjusted numbers
                // read as approximate at a glance, not just via the "est." markers.
                row.original.estimatedUsage != null
                ? "bg-[var(--chart-seq-2)]/25"
                : undefined
          }
        />
      )}
      {costing && costing.rows.length > 0 ? <FloorLegend /> : null}
      <Disclosure
        summary="Nutrition contributions"
        keepFolded
        className="border-t border-border pt-2"
      >
        <section className="pt-2" aria-label="Nutrition contributions">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Description size="xs">
              Select a nutrient to reveal its column and ingredient
              contributions.
            </Description>
            <div className="flex items-center gap-2 text-xs font-medium">
              <label htmlFor={nutrientPickerId}>Focused nutrient</label>
              <Picker
                inputId={nutrientPickerId}
                label="Focused nutrient"
                className="w-44"
                options={NUTRIENT_OPTIONS}
                value={focusedNutrient}
                onValueChange={(next) => {
                  if (next) selectNutrient(nutrientKey.parse(next));
                }}
              />
            </div>
          </div>
          <div
            className="mt-3 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2"
            data-testid="nutrition-contributions"
          >
            {displayData.map((row) => {
              const name = row.resolved.name;
              return (
                <div
                  key={row.treeRowId}
                  className={cn(
                    "flex items-center justify-between gap-3 border-t border-border/60 py-2",
                    row.resolved.excluded && "opacity-55",
                  )}
                >
                  <span
                    className={cn(
                      "min-w-0 truncate",
                      row.resolved.excluded && "line-through",
                    )}
                    title={name}
                  >
                    {name}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums">
                    {renderNutrient(row, focusedNutrient)}
                  </span>
                </div>
              );
            })}
            {displayedNutrition ? (
              <div className="col-span-full flex justify-between gap-3 border-t border-foreground pt-2 font-semibold">
                <span>Known subtotal</span>
                <span className="font-mono text-xs">
                  <EstimateFigure
                    estimate={displayedNutrition[focusedNutrient]}
                    measure={focusedNutrient === "kcal" ? "kcal" : "macro"}
                    unit={TIER1_NUTRIENTS[focusedNutrient].unit.toLowerCase()}
                  />
                </span>
              </div>
            ) : null}
          </div>
        </section>
      </Disclosure>
    </Stack>
  );
};
