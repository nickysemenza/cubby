import type {
  IngredientAvailabilityStatus,
  RecipeAvailability,
} from "@cubby/schemas/availability";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { preferredImageUrl } from "@cubby/schemas/image-summary";
import type { MeasureEstimate } from "@cubby/schemas/nutrition";
import { type RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { cn } from "cn";
import { Fragment, type ReactNode, useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import {
  getRecipeNutritionBasis,
  recipeTimeEntries,
} from "~/entity/presentation/recipe-utils";
import {
  formatRecipeBounds,
  formatYield,
} from "~/entity/presentation/recipe-yield";
import { formatCount, formatCurrencyRange } from "~/lib/number-format";
import { scaleEstimate } from "~/lib/nutrition-estimates";
import { compactCostText, compactEstimateText } from "~/lib/nutrition-format";
import {
  buildWeightPresentation,
  resolveQuantityDisplay,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import {
  applySubRecipeDecision,
  collectSubRecipeLinePaths,
} from "~/lib/recipe-decisions";
import { recipeServingBoundsForRead } from "~/lib/recipe-servings";
import { UnitSystemSwitch } from "~/ui/data-ink/quantity-display";
import { Image } from "~/ui/domain/image";
import { Picker } from "~/ui/forms/picker";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- multi-tbody collapsible sub-recipe formula with inline decision controls
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { FloorGlyph, FloorLegend } from "./floor-glyph";
import {
  type InstructionIngredientRef,
  RecipeInstructions,
} from "./recipe-instructions";
import { RecipeScaleControl } from "./recipe-scale-control";
import {
  computeScalingPercentages,
  formatScalingPct,
  pickDefaultBaseRowId,
} from "./recipe-scaling-pct";
import {
  type RecipeSummaryModel,
  type SummaryLine,
  summaryLineFor,
} from "./recipe-summary-model";
import type { RecipeTreeNode, RecipeTreeRow } from "./recipe-tree";

type RecipeOut = DetailRecordOf<"recipe">;

const MASS_UNITS = new Set([
  "g",
  "gram",
  "grams",
  "kg",
  "mg",
  "oz",
  "ounce",
  "ounces",
  "lb",
  "lbs",
  "pound",
  "pounds",
]);

// Ingredient · Mass · Volume · Scaling % · Cost · kcal. Volume and kcal fold
// away below `sm`.
const WIDE_ONLY = "hidden sm:table-cell";
const NUM = "text-right font-mono text-xs tabular-nums";

const PANTRY_SQUARE: Record<IngredientAvailabilityStatus, string> = {
  ok: "bg-positive",
  short: "bg-warning",
  missing: "border border-hairline-strong",
  unconvertible: "border border-hairline-strong",
  subrecipe: "border border-dashed border-hairline-strong",
};

const PANTRY_LABEL: Record<IngredientAvailabilityStatus, string> = {
  ok: "On hand",
  short: "Low — not enough on hand",
  missing: "To buy",
  unconvertible: "Stock can't be compared to this amount",
  subrecipe: "Sub-recipe",
};

/** The known lower bound of an estimate, or null when nothing is known. */
const knownLower = (estimate: MeasureEstimate | undefined): number | null =>
  estimate && (estimate.status === "complete" || estimate.status === "partial")
    ? estimate.lower
    : null;

const formatGrams = (grams: number, preference: UnitSystemPreference) =>
  resolveQuantityDisplay(
    grams,
    "g",
    buildWeightPresentation(grams),
    preference === "all" ? "auto" : preference,
  ).primary;

/** The authored non-mass amount (`2 Tbsp`, `1 medium`), already scaled. */
const volumeText = (row: RecipeTreeRow): string | null => {
  const amount = row.resolved.amounts.find(
    (a) => !MASS_UNITS.has(a.unit.toLowerCase()),
  );
  if (!amount) return null;
  const value = formatCount(amount.value, amount.value < 10 ? 2 : 0);
  const upper =
    amount.upperValue != null
      ? `–${formatCount(amount.upperValue, amount.upperValue < 10 ? 2 : 0)}`
      : "";
  const unit = amount.unit === "whole" ? "" : ` ${amount.unit}`;
  return `${value}${upper}${unit}`;
};

/** Every line under a node, flattened with as-used figures. */
const linesOf = (node: RecipeTreeNode): SummaryLine[] =>
  node.sections.flatMap((section) =>
    section.rows.map((row) => summaryLineFor(node, row)),
  );

/**
 * Grams you actually put on the scale. A made sub-recipe weighs out at least
 * one full batch of its parts; an already-made one weighs its as-used share
 * from the jar.
 */
const weighOutGrams = (
  node: RecipeTreeNode,
): { lower: number; upper: number } => {
  let lower = 0;
  let upper = 0;
  for (const section of node.sections) {
    for (const row of section.rows) {
      if (row.resolved.excluded) continue;
      if (row.kind === "subrecipe") {
        const child = row.child;
        const batchFactor =
          Math.max(1, child.cumulativeFactor) / (child.cumulativeFactor || 1);
        const batch = weighOutGrams(child);
        lower += batch.lower * batchFactor;
        upper += batch.upper * batchFactor;
        continue;
      }
      const line = summaryLineFor(node, row);
      lower += line.grams ?? 0;
      upper += line.gramsUpper ?? line.grams ?? 0;
    }
  }
  return { lower, upper };
};

function SpecFigure({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 border-t border-hairline-strong pt-1.5">
      <dt className="text-2xs tracking-wide text-muted-foreground uppercase">
        {label}
      </dt>
      <dd className="font-mono text-lg tabular-nums">{children}</dd>
    </div>
  );
}

function SpecStrip({
  recipe,
  model,
  decisions,
}: {
  recipe: RecipeOut;
  model: RecipeSummaryModel;
  decisions: RecipeDecisions;
}) {
  const scaled = model.scaledRecipe;
  const servings = recipeServingBoundsForRead(scaled);
  const times = recipeTimeEntries(recipe.meta?.times);
  const active =
    times.find((t) => t.label === "Active") ??
    times.find((t) => t.label === "Total");
  const cost = model.totals?.estimates.cost;
  const kcal = model.totals?.estimates.nutrition.kcal;
  const basis = getRecipeNutritionBasis(scaled, "serving");
  const perServing = (estimate: MeasureEstimate | undefined) =>
    estimate && basis.hasServing
      ? scaleEstimate(estimate, basis.factor, basis.upperFactor)
      : null;
  const costPer = perServing(cost);
  const kcalPer = perServing(kcal);
  const weighOut = model.tree ? weighOutGrams(model.tree) : null;
  const hasOnHand = Object.values(decisions).some(
    (entry) => entry.subRecipeMode === "on_hand",
  );
  return (
    <dl className="grid min-w-0 flex-1 grid-cols-3 gap-x-4 gap-y-3 sm:grid-cols-6">
      <SpecFigure label="Yield">
        {scaled.yield?.value ? formatYield(scaled.yield) : "—"}
      </SpecFigure>
      <SpecFigure label="Serves">
        {servings != null
          ? formatRecipeBounds(servings.lower, servings.upper)
          : "—"}
      </SpecFigure>
      <SpecFigure label={active?.label ?? "Active"}>
        {active?.value ?? "—"}
      </SpecFigure>
      <SpecFigure label="Cost / srv">
        {costPer ? compactCostText(costPer) : "—"}
      </SpecFigure>
      <SpecFigure label="kcal / srv">
        {kcalPer ? compactEstimateText(kcalPer, "kcal") : "—"}
      </SpecFigure>
      <SpecFigure label="Weigh-out">
        <span
          title={
            hasOnHand
              ? "Grams on the scale, with already-made sub-recipes weighed from the jar"
              : "Grams on the scale, including a full batch of every sub-recipe you make"
          }
        >
          {weighOut && weighOut.lower > 0
            ? `${formatRecipeBounds(weighOut.lower, weighOut.upper)} g`
            : "—"}
        </span>
      </SpecFigure>
    </dl>
  );
}

function MicroBar({ share }: { share: number | null }) {
  if (share == null || share <= 0) return null;
  return (
    <span aria-hidden className="mt-0.5 block h-0.5 w-full bg-well">
      <span
        className="block h-full bg-primary/50"
        style={{ width: `${Math.min(100, share * 100)}%` }}
      />
    </span>
  );
}

function FormulaHeader() {
  return (
    <TableHeader className="bg-transparent">
      <TableRow className="border-b border-foreground hover:bg-transparent">
        <TableHead className="pl-0 text-2xs tracking-wide uppercase">
          Ingredient
        </TableHead>
        <TableHead className="w-20 text-right text-2xs tracking-wide uppercase">
          Mass
        </TableHead>
        <TableHead
          className={cn(
            WIDE_ONLY,
            "w-24 text-right text-2xs tracking-wide uppercase",
          )}
        >
          Volume
        </TableHead>
        <TableHead className="w-20 text-right text-2xs tracking-wide uppercase">
          Scaling
        </TableHead>
        <TableHead className="w-24 text-right text-2xs tracking-wide uppercase">
          Cost
        </TableHead>
        <TableHead
          className={cn(
            WIDE_ONLY,
            "w-20 pr-0 text-right text-2xs tracking-wide uppercase",
          )}
        >
          kcal
        </TableHead>
      </TableRow>
    </TableHeader>
  );
}

type RowContext = {
  totalCost: number;
  totalKcal: number;
  preference: UnitSystemPreference;
  highlightedId: string | null;
  onHighlight: (id: string | null) => void;
  pantryById: ReadonlyMap<string, IngredientAvailabilityStatus>;
};

function PantrySquare({ status }: { status?: IngredientAvailabilityStatus }) {
  if (!status) {
    return <span aria-hidden className="inline-block size-2 shrink-0" />;
  }
  return (
    <span title={PANTRY_LABEL[status]} className="inline-flex shrink-0">
      <span
        aria-hidden
        className={cn("inline-block size-2", PANTRY_SQUARE[status])}
      />
      <span className="sr-only">{PANTRY_LABEL[status]}</span>
    </span>
  );
}

function FormulaRow({
  line,
  ctx,
  scaling,
  leading,
  trailing,
}: {
  line: SummaryLine;
  ctx: RowContext;
  /** Root rows carry a re-anchorable %, child rows an italic % of the blend. */
  scaling: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const { row } = line;
  const highlighted = ctx.highlightedId === line.linePath;
  const status =
    row.resolved.kind === "ingredient"
      ? ctx.pantryById.get(row.resolved.targetId)
      : undefined;
  const costShare =
    line.cost != null && ctx.totalCost > 0 ? line.cost / ctx.totalCost : null;
  const kcalShare =
    line.kcal != null && ctx.totalKcal > 0 ? line.kcal / ctx.totalKcal : null;
  return (
    <TableRow
      onPointerEnter={() => ctx.onHighlight(line.linePath)}
      onPointerLeave={() => ctx.onHighlight(null)}
      className={cn(
        "border-border text-sm",
        highlighted && "bg-primary/5",
        line.excluded && "text-muted-foreground line-through opacity-60",
      )}
    >
      <TableCell className="h-auto py-1.5 pl-0 whitespace-normal">
        <div
          className="flex min-w-0 items-center gap-2"
          style={{ paddingLeft: `${line.depth * 1.25}rem` }}
        >
          <PantrySquare status={status} />
          {leading}
          <span className="min-w-0 break-words">
            {row.resolved.kind === "ingredient" ? (
              <EntityRefLink
                entity="ingredient"
                id={row.resolved.targetId}
                name={line.name}
                bare
              />
            ) : (
              <EntityRefLink
                entity="recipe"
                id={row.resolved.targetId}
                name={line.name}
                bare
              />
            )}
            {row.resolved.modifier ? (
              <span className="text-muted-foreground">
                , {row.resolved.modifier}
              </span>
            ) : null}
          </span>
          {trailing}
        </div>
      </TableCell>
      <TableCell className={NUM}>
        {line.grams != null ? (
          <>
            {line.estimated ? "~" : ""}
            {line.gramsUpper != null && line.gramsUpper !== line.grams
              ? `${formatRecipeBounds(line.grams, line.gramsUpper)} g`
              : formatGrams(line.grams, ctx.preference)}
          </>
        ) : line.excluded ? (
          "—"
        ) : (
          <FloorGlyph reason="No weight yet — add a unit mapping for this ingredient." />
        )}
      </TableCell>
      <TableCell className={cn(WIDE_ONLY, NUM, "text-muted-foreground")}>
        {volumeText(row) ?? ""}
      </TableCell>
      <TableCell className="text-right">{scaling}</TableCell>
      <TableCell className={NUM}>
        {line.cost != null ? (
          <>
            {formatCurrencyRange(line.cost, line.costUpper ?? undefined)}
            {line.costPartial ? (
              <FloorGlyph reason="Known subtotal only — part of this line has no price yet." />
            ) : null}
          </>
        ) : line.excluded ? (
          "—"
        ) : (
          <FloorGlyph reason="No price yet for this ingredient." />
        )}
        <MicroBar share={costShare} />
      </TableCell>
      <TableCell className={cn(WIDE_ONLY, NUM, "pr-0")}>
        {line.kcal != null ? (
          <>
            {formatRecipeBounds(line.kcal, line.kcalUpper ?? undefined)}
            {line.kcalPartial ? <FloorGlyph /> : null}
          </>
        ) : line.excluded ? (
          "—"
        ) : (
          <FloorGlyph reason="No nutrition data yet for this ingredient." />
        )}
        <MicroBar share={kcalShare} />
      </TableCell>
    </TableRow>
  );
}

const SUB_RECIPE_MODE_OPTIONS = [
  { value: "make", label: "Make" },
  { value: "on_hand", label: "Already made" },
] as const;

function SubRecipeDecisionStrip({
  row,
  line,
  model,
  decisions,
  onDecisionsChange,
}: {
  row: RecipeTreeRow;
  line: SummaryLine;
  model: RecipeSummaryModel;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
}) {
  if (row.resolved.kind !== "recipe") return null;
  const subRecipeId = row.resolved.targetId;
  const isOnHand = row.resolved.subRecipeMode === "on_hand";
  const child = row.kind === "subrecipe" ? row.child : null;
  const batchGrams = child ? weighOutGrams(child) : null;
  const batchFactor = child?.cumulativeFactor || 1;
  const batchWeight =
    batchGrams && batchGrams.lower > 0
      ? ` (${formatRecipeBounds(batchGrams.lower / batchFactor, batchGrams.upper / batchFactor)} g)`
      : "";
  const usedWeight =
    line.grams == null
      ? "the amount"
      : `${formatRecipeBounds(line.grams, line.gramsUpper ?? undefined)} g`;
  const consequence = isOnHand
    ? `Weigh ${usedWeight} from the jar — its parts are skipped on prep and shopping; cost is the jar share.`
    : `Make a full batch${batchWeight} — the parts expand below and the batch is yours to keep.`;

  return (
    <TableRow className="border-border bg-well/60 hover:bg-well/60">
      <TableCell colSpan={6} className="h-auto py-1.5 whitespace-normal">
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
          style={{ paddingLeft: `${line.depth * 1.25 + 1.5}rem` }}
        >
          <Picker
            mode="segmented"
            label={`${line.name}: make or use already made`}
            options={SUB_RECIPE_MODE_OPTIONS}
            value={isOnHand ? "on_hand" : "make"}
            onValueChange={(next) => {
              const paths = collectSubRecipeLinePaths(
                model.scaledRecipe,
                model.recipeMap,
                subRecipeId,
                decisions,
              );
              onDecisionsChange(
                applySubRecipeDecision(
                  decisions,
                  paths,
                  row.linePath,
                  { subRecipeMode: next === "on_hand" ? "on_hand" : undefined },
                  "all",
                ),
              );
            }}
          />
          <span className="min-w-0 text-muted-foreground">{consequence}</span>
        </div>
      </TableCell>
    </TableRow>
  );
}

function SubRecipeChildren({
  node,
  ctx,
}: {
  node: RecipeTreeNode;
  ctx: RowContext;
}) {
  const lines = linesOf(node);
  const blendGrams = lines.reduce((sum, l) => sum + (l.grams ?? 0), 0);
  return (
    <>
      {lines.map((line) => (
        <FormulaRow
          key={line.key}
          line={line}
          ctx={ctx}
          scaling={
            line.grams != null && blendGrams > 0 ? (
              <span
                className="font-mono text-xs text-muted-foreground italic tabular-nums"
                title="Share of this sub-recipe's blend"
              >
                {formatScalingPct((line.grams / blendGrams) * 100)}
              </span>
            ) : null
          }
          trailing={
            line.row.kind === "subrecipe" ? (
              <span className="text-2xs text-muted-foreground">sub-recipe</span>
            ) : null
          }
        />
      ))}
    </>
  );
}

function ScalingPill({
  pct,
  isBase,
  name,
  onPick,
}: {
  pct: number | null | undefined;
  isBase: boolean;
  name: string;
  onPick: () => void;
}) {
  if (pct == null) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={isBase}
      aria-label={
        isBase
          ? `${name} is the 100% scaling base`
          : `Set ${name} as the 100% scaling base (now ${formatScalingPct(pct)})`
      }
      title={isBase ? "100% scaling base" : "Set as 100% base"}
      className={cn(
        "cursor-pointer rounded-chip border px-1.5 font-mono text-xs tabular-nums transition-colors duration-(--brand-motion-fast) ease-cozy",
        isBase
          ? "border-primary/40 bg-primary/10 font-medium text-primary"
          : "border-transparent hover:border-hairline-strong hover:text-primary",
      )}
    >
      {isBase ? "100.0%" : formatScalingPct(pct)}
    </button>
  );
}

function FormulaTable({
  model,
  ctx,
  baseId,
  onPickBase,
  scalingPct,
  decisions,
  onDecisionsChange,
}: {
  model: RecipeSummaryModel;
  ctx: RowContext;
  baseId: string | null;
  onPickBase: (id: string) => void;
  scalingPct: ReadonlyMap<string, number | null>;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
}) {
  const tree = model.tree;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  if (!tree) return <LoadingLine align="center" />;
  const rootLines = linesOf(tree);
  const totalGrams = rootLines.reduce((sum, l) => sum + (l.grams ?? 0), 0);
  const totalGramsUpper = rootLines.reduce(
    (sum, l) => sum + (l.gramsUpper ?? l.grams ?? 0),
    0,
  );
  const multipleSections = tree.sections.length > 1;
  return (
    <Table aria-label="Recipe formula" containerClassName="min-w-0">
      <FormulaHeader />
      {tree.sections.map((section) => {
        const lines = section.rows.map((row) => summaryLineFor(tree, row));
        const sectionGrams = lines.reduce((sum, l) => sum + (l.grams ?? 0), 0);
        return (
          <TableBody key={section.id} className="[&_tr:last-child]:border-b">
            {multipleSections || section.name ? (
              <TableRow className="border-hairline-strong hover:bg-transparent">
                <TableCell
                  colSpan={6}
                  className="h-auto px-0 pt-4 pb-1 whitespace-normal"
                >
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="font-editorial text-base text-foreground italic">
                      {section.name ?? "Ingredients"}
                    </span>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {formatCount(sectionGrams)} g
                      {totalGrams > 0
                        ? ` · ${formatCount((sectionGrams / totalGrams) * 100, 1)}%`
                        : ""}
                    </span>
                  </span>
                </TableCell>
              </TableRow>
            ) : null}
            {lines.map((line) => {
              const row = line.row;
              const isSubRecipe = row.resolved.kind === "recipe";
              const expandable = row.kind === "subrecipe";
              const isOpen = expandable && !collapsed.has(row.linePath);
              return (
                <Fragment key={line.key}>
                  <FormulaRow
                    line={line}
                    ctx={ctx}
                    leading={
                      expandable ? (
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          aria-label={`${isOpen ? "Collapse" : "Expand"} ${line.name}`}
                          onClick={() =>
                            setCollapsed((prev) => {
                              const next = new Set(prev);
                              if (next.has(row.linePath))
                                next.delete(row.linePath);
                              else next.add(row.linePath);
                              return next;
                            })
                          }
                          className="-ml-1 inline-flex size-5 shrink-0 items-center justify-center rounded-control text-muted-foreground hover:bg-well hover:text-foreground"
                        >
                          <ChevronRightIcon
                            className={cn(
                              "size-3 transition-transform duration-(--brand-motion-fast) ease-cozy",
                              isOpen && "rotate-90",
                            )}
                          />
                        </button>
                      ) : null
                    }
                    trailing={
                      isSubRecipe ? (
                        <span className="shrink-0 rounded-chip bg-well px-1.5 text-2xs text-muted-foreground">
                          sub-recipe
                        </span>
                      ) : null
                    }
                    scaling={
                      <ScalingPill
                        pct={line.excluded ? null : scalingPct.get(row.id)}
                        isBase={row.id === baseId}
                        name={line.name}
                        onPick={() => onPickBase(row.id)}
                      />
                    }
                  />
                  {isSubRecipe && !line.excluded ? (
                    <SubRecipeDecisionStrip
                      row={row}
                      line={line}
                      model={model}
                      decisions={decisions}
                      onDecisionsChange={onDecisionsChange}
                    />
                  ) : null}
                  {isOpen && row.kind === "subrecipe" ? (
                    <SubRecipeChildren node={row.child} ctx={ctx} />
                  ) : null}
                </Fragment>
              );
            })}
          </TableBody>
        );
      })}
      <FormulaTotals
        model={model}
        totalGrams={totalGrams}
        totalGramsUpper={totalGramsUpper}
      />
    </Table>
  );
}

function FormulaTotals({
  model,
  totalGrams,
  totalGramsUpper,
}: {
  model: RecipeSummaryModel;
  totalGrams: number;
  totalGramsUpper: number;
}) {
  const cost = model.totals?.estimates.cost;
  const kcal = model.totals?.estimates.nutrition.kcal;
  return (
    <TableFooter className="border-t-2 border-foreground">
      <TableRow className="text-sm hover:bg-transparent">
        <TableCell className="pl-0">Total</TableCell>
        <TableCell className={NUM}>
          {totalGrams > 0
            ? `${formatRecipeBounds(totalGrams, totalGramsUpper)} g`
            : "—"}
        </TableCell>
        <TableCell className={WIDE_ONLY} />
        <TableCell />
        <TableCell className={NUM}>
          {cost ? compactCostText(cost) : "—"}
        </TableCell>
        <TableCell className={cn(WIDE_ONLY, NUM, "pr-0")}>
          {kcal ? compactEstimateText(kcal, "kcal") : "—"}
        </TableCell>
      </TableRow>
    </TableFooter>
  );
}

/** Lowercased root ingredient name → line ref with its scaled amount label. */
const buildIngredientRefs = (
  tree: RecipeTreeNode | null,
  preference: UnitSystemPreference,
): Map<string, InstructionIngredientRef> => {
  const refs = new Map<string, InstructionIngredientRef>();
  if (!tree) return refs;
  for (const section of tree.sections) {
    for (const row of section.rows) {
      if (row.resolved.excluded) continue;
      const line = summaryLineFor(tree, row);
      const authored = volumeText(row);
      const amount =
        preference === "auto" || preference === "all"
          ? (authored ??
            (line.grams != null ? formatGrams(line.grams, "auto") : null))
          : line.grams != null
            ? formatGrams(line.grams, preference)
            : authored;
      const key = row.resolved.name.toLowerCase();
      if (!refs.has(key)) refs.set(key, { id: row.linePath, amount });
      // Steps quote the authored line name, which can differ from the
      // resolved substitute; index both.
      const authoredName =
        row.row.type === "ingredient"
          ? row.row.ingredient.name
          : row.row.recipe.name;
      const authoredKey = authoredName.toLowerCase();
      if (!refs.has(authoredKey))
        refs.set(authoredKey, { id: row.linePath, amount });
    }
  }
  return refs;
};

interface RecipeFormulaViewProps {
  recipe: RecipeOut;
  model: RecipeSummaryModel;
  factor: number;
  onFactorChange: (factor: number) => void;
  unitPreference: UnitSystemPreference;
  onUnitPreferenceChange: (next: UnitSystemPreference) => void;
  decisions: RecipeDecisions;
  onDecisionsChange: (next: RecipeDecisions) => void;
  availability?: RecipeAvailability;
}

/**
 * Modernist monograph: a technical culinary formula laid directly on Canvas —
 * spec strip, scale/unit controls, a sectioned parametric formula with a
 * re-anchorable 100% base and inline Make | Already made sub-recipe strips,
 * then the method with scaled ingredient pills that cross-highlight the rows.
 */
export function RecipeFormulaView({
  recipe,
  model,
  factor,
  onFactorChange,
  unitPreference,
  onUnitPreferenceChange,
  decisions,
  onDecisionsChange,
  availability,
}: RecipeFormulaViewProps) {
  const [pickedBaseId, setPickedBaseId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const costing = model.costing;
  const defaultBaseId = useMemo(
    () => (costing ? pickDefaultBaseRowId(costing) : null),
    [costing],
  );
  const baseId =
    pickedBaseId && costing?.rows.some((r) => r.id === pickedBaseId)
      ? pickedBaseId
      : defaultBaseId;
  const scalingPct = useMemo(
    () =>
      costing
        ? computeScalingPercentages(costing, baseId)
        : new Map<string, number | null>(),
    [costing, baseId],
  );
  const baseName = baseId
    ? model.tree?.sections.flatMap((s) => s.rows).find((r) => r.id === baseId)
        ?.resolved.name
    : undefined;
  const pantryById = useMemo(() => {
    const map = new Map<string, IngredientAvailabilityStatus>();
    for (const item of availability?.ingredients ?? []) {
      // An ingredient can span rows (an exact product, an alternate); one that
      // still needs buying speaks for it.
      if (item.ingredientId && (map.get(item.ingredientId) ?? "ok") === "ok")
        map.set(item.ingredientId, item.status);
    }
    return map;
  }, [availability]);
  const ingredientRefs = useMemo(
    () => buildIngredientRefs(model.tree, unitPreference),
    [model.tree, unitPreference],
  );
  const ctx: RowContext = {
    totalCost: knownLower(model.totals?.estimates.cost) ?? 0,
    totalKcal: knownLower(model.totals?.estimates.nutrition.kcal) ?? 0,
    preference: unitPreference,
    highlightedId,
    onHighlight: setHighlightedId,
    pantryById,
  };

  const heroImage =
    useEntityDisplayImage({ entityKind: "recipe", entityId: recipe.id }) ??
    fieldValueOf(recipe.fields.displayImages)?.[0];

  return (
    <Stack gap="lg">
      <div className="flex flex-col gap-4 border-t-2 border-foreground pt-3 sm:flex-row sm:items-start">
        <SpecStrip recipe={recipe} model={model} decisions={decisions} />
        {heroImage ? (
          <Image
            src={preferredImageUrl(heroImage)}
            alt={recipe.name}
            fit="cover"
            className="h-24 w-full shrink-0 rounded-sheet sm:h-20 sm:w-28"
            displayWidth={240}
          />
        ) : null}
      </div>
      <Row
        align="center"
        wrap
        gap="sm"
        className="border-b border-border pb-2 print:hidden"
      >
        <RecipeScaleControl
          recipe={recipe}
          totals={model.totals}
          missingWeightLinks={model.missingWeightLinks}
          factor={factor}
          onFactorChange={onFactorChange}
        />
        <UnitSystemSwitch
          value={unitPreference}
          onValueChange={onUnitPreferenceChange}
        />
        {baseName ? (
          <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground">
            <span className="font-mono tabular-nums">100%</span>
            <span>=</span>
            <span className="max-w-48 truncate text-foreground">
              {baseName}
            </span>
            {pickedBaseId !== null && baseId !== defaultBaseId ? (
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
      </Row>
      <FormulaTable
        model={model}
        ctx={ctx}
        baseId={baseId}
        onPickBase={setPickedBaseId}
        scalingPct={scalingPct}
        decisions={decisions}
        onDecisionsChange={onDecisionsChange}
      />
      <FloorLegend showPantry={availability != null} />
      <section aria-label="Method" className="min-w-0">
        <h2 className="mb-3 border-b border-foreground pb-1 text-2xs tracking-wide text-muted-foreground uppercase">
          Method
        </h2>
        {model.scaledRecipe.sections.some((s) => s.instructions.length > 0) ? (
          <RecipeInstructions
            recipe={model.scaledRecipe}
            ingredientRefs={ingredientRefs}
            highlightedIngredientId={highlightedId}
            onHighlightIngredient={setHighlightedId}
            numerals="mono"
          />
        ) : (
          <Description>No method recorded for this recipe yet.</Description>
        )}
      </section>
    </Stack>
  );
}
