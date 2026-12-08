import type {
  IngredientShortcode,
  RecipeShortcode,
} from "@cubby/schemas/identifiers";
import type { RecipeGraphOut } from "@cubby/schemas/recipe";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/shared/pluralize";
import { cn } from "cn";
import { memo, type ReactNode, useMemo } from "react";
import { match } from "ts-pattern";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MarkdownText } from "~/entity/prose/markdown";
import { formatCurrencyRange } from "~/lib/number-format";
import { formatCurrency } from "~/lib/number-format";
import type { DecisionRecipeGraph } from "~/lib/recipe-decisions";
import { blockReasonText } from "~/lib/sub-recipe-reason";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  formatMakes,
  getServingBasis,
  gramText,
  recipeMacroSegments,
} from "../../entity/presentation/recipe-utils";
import { formatYield } from "../../entity/presentation/recipe-yield";
import { IngredientComponentGrid } from "./ingredient-component-grid";
import {
  buildDisplayQuantities,
  gramMapFromCosting,
  IngredientQuantities,
} from "./ingredient-quantities";
import { RecipeLineChoiceControls } from "./recipe-line-choice-controls";
import {
  asUsedGramsByRecipe,
  batchYieldGrams,
  type CombinedNeed,
  flattenComponents,
  fullBatchCostByComponent,
  fullBatchNeeds,
  type RecipeTreeNode,
  type RecipeTreeRow,
  recipeTreeDisplayImage,
} from "./recipe-tree";

const StepNumberBadge = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <span
    className={cn(
      "mt-px inline-flex size-[16px] shrink-0 items-center justify-center rounded-full border border-[var(--border)] font-mono text-2xs text-muted-foreground tabular-nums",
      className,
    )}
  >
    {children}
  </span>
);

const StubWarning = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <span className={cn("text-xs font-medium text-warning-ink", className)}>
    {children}
  </span>
);

function TreeRowNameLink({ row, name }: { row: RecipeTreeRow; name: string }) {
  const ref = match(row)
    .with({ kind: "subrecipe" }, (r) => ({
      entity: "recipe" as const,
      id: r.child.recipe.id,
    }))
    .with({ kind: "ingredient" }, (r) =>
      r.resolved.kind === "ingredient"
        ? { entity: "ingredient" as const, id: r.resolved.targetId }
        : { entity: "recipe" as const, id: r.resolved.targetId },
    )
    .with({ kind: "stub" }, () => null)
    .exhaustive();
  if (!ref) return name;
  return (
    <EntityRefLink
      displayImage={
        row.kind === "subrecipe"
          ? recipeTreeDisplayImage(row.child.recipe)
          : null
      }
      entity={ref.entity}
      id={ref.id}
      name={name}
    />
  );
}

// Prep sheet: the recipe broken into one block per component (every sub-recipe
// + the root assembly, dependencies first), each an actionable checklist with
// its steps. Components are shown at their FULL batch (clean authored amounts —
// you batch a sub-recipe, you don't make "0.16 of a chicken"); a per-component
// "X used" note + the top shopping list carry the as-used / UI-scaled totals.

function ShoppingList({
  needs,
  totalCost,
  totalCostUpper,
}: {
  needs: CombinedNeed[];
  totalCost: number | null;
  totalCostUpper: number | null;
}) {
  if (needs.length === 0) return null;
  return (
    <Panel tone="muted" className="print:bg-transparent print:p-0">
      <Disclosure
        summary="Shopping list"
        meta={
          totalCost != null
            ? `full batch · ${formatCurrencyRange(totalCost, totalCostUpper ?? undefined)}`
            : "full batch"
        }
      >
        <div className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
          {needs.map((need) => (
            <Row
              align="baseline"
              justify="between"
              gap="sm"
              key={need.ingredientId}
              className="border-b border-dashed border-border/50 py-1"
            >
              <span className="truncate" title={need.name}>
                <EntityRefLink
                  entity="ingredient"
                  id={need.ingredientShortcode}
                  name={need.name}
                />
              </span>
              <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                {need.grams != null ? gramText(need.grams) : "—"}
                {need.estimated && <span className="text-warning"> ~</span>}
              </span>
            </Row>
          ))}
        </div>
      </Disclosure>
    </Panel>
  );
}

type PrepDecisionHandlers = {
  rootRecipe: DecisionRecipeGraph;
  recipeMap: Readonly<Record<string, DecisionRecipeGraph>>;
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
};

function PrepRow({
  row,
  ownerRecipeId,
  gramById,
  decisionHandlers,
}: {
  row: RecipeTreeRow;
  ownerRecipeId: RecipeShortcode;
  gramById: Map<string, { text: string; estimated: boolean }>;
  decisionHandlers: PrepDecisionHandlers;
}) {
  if (row.kind === "stub") {
    return (
      <Row
        align="baseline"
        gap="sm"
        className="border-b border-dashed border-border/60 py-2"
      >
        <span className="size-3.5 shrink-0" />
        <span className="flex-1 text-sm text-muted-foreground italic">
          <RecipeLineChoiceControls
            row={row.row}
            linePath={row.linePath}
            ownerRecipeId={ownerRecipeId}
            resolved={row.resolved}
            rootRecipe={decisionHandlers.rootRecipe}
            recipeMap={decisionHandlers.recipeMap}
            decisions={decisionHandlers.decisions}
            onDecisionsChange={decisionHandlers.onDecisionsChange}
            onPromoteOption={decisionHandlers.onPromoteOption}
            onSetSubRecipeDefault={decisionHandlers.onSetSubRecipeDefault}
            isMutating={decisionHandlers.isMutating}
            renderPrimaryName={() => row.name}
          />{" "}
          <StubWarning>
            {row.reason === "cycle" ? "↻ cycle" : "missing"}
          </StubWarning>
        </span>
      </Row>
    );
  }

  // Full batch — the resolved choice's amounts, plus engine-derived grams.
  const quantities = row.resolved.excluded
    ? []
    : buildDisplayQuantities(
        { id: row.id, amounts: row.resolved.amounts },
        gramById,
      );
  const name = row.resolved.name;

  // A div, not a label: the name is now a link, and an interactive <a> can't
  // live inside a <label> (the checkbox stays individually clickable).
  return (
    <Row
      align="baseline"
      gap="sm"
      className={cn(
        "border-b border-dashed border-border/60 py-2",
        row.resolved.excluded && "opacity-60",
      )}
    >
      <input
        type="checkbox"
        disabled={row.resolved.excluded}
        aria-label={`Prep ${name}`}
        className="size-3.5 shrink-0 cursor-pointer self-center accent-primary disabled:cursor-not-allowed disabled:opacity-40"
      />
      <span className="flex-1 text-sm leading-snug">
        {row.kind === "subrecipe" && (
          <span aria-hidden className="mr-1 text-primary">
            ›
          </span>
        )}
        <RecipeLineChoiceControls
          row={row.row}
          linePath={row.linePath}
          ownerRecipeId={ownerRecipeId}
          resolved={row.resolved}
          rootRecipe={decisionHandlers.rootRecipe}
          recipeMap={decisionHandlers.recipeMap}
          decisions={decisionHandlers.decisions}
          onDecisionsChange={decisionHandlers.onDecisionsChange}
          onPromoteOption={decisionHandlers.onPromoteOption}
          onSetSubRecipeDefault={decisionHandlers.onSetSubRecipeDefault}
          isMutating={decisionHandlers.isMutating}
          renderPrimaryName={() => <TreeRowNameLink row={row} name={name} />}
        />
      </span>
      <IngredientQuantities
        quantities={quantities}
        className={cn(
          "shrink-0 text-xs whitespace-nowrap",
          row.resolved.excluded && "line-through",
        )}
        emptyText="—"
      />
    </Row>
  );
}

function Component({
  node,
  index,
  usedGrams,
  decisionHandlers,
}: {
  node: RecipeTreeNode;
  index: number;
  usedGrams: number | undefined;
  decisionHandlers: PrepDecisionHandlers;
}) {
  const gramById = gramMapFromCosting(node.costing);
  const makes = formatMakes(
    node.recipe.yield,
    node.costing?.totals.weight ?? null,
  );
  // If the recipe consumes more than one batch of this sub-recipe, say so —
  // the block shows a single batch, so the cook needs to repeat it.
  const batch = batchYieldGrams(node);
  const batches =
    batch && usedGrams != null && usedGrams > batch * 1.01
      ? Math.ceil(usedGrams / batch)
      : 1;
  const steps = node.sections.flatMap((s) => s.steps);

  // Cost + macro atoms: this component's full-batch cost and its per-serving
  // macro split (basis = this component's own servings/yield).
  const batchCost = node.costing?.totals.price ?? null;
  const macro = node.costing
    ? recipeMacroSegments(node.costing.totals, getServingBasis(node.recipe), {
        includeCost: false,
      })
    : null;

  return (
    <section>
      <Row align="baseline" gap="sm" className="mb-2">
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 font-mono text-2xs text-primary">
          {index + 1}
        </span>
        <h3 className="my-0 font-heading text-base leading-tight font-medium tracking-tight">
          <EntityRefLink
            displayImage={recipeTreeDisplayImage(node.recipe)}
            entity="recipe"
            id={node.recipe.id}
            name={node.recipe.name}
          />
        </h3>
        <div className="ml-auto text-right text-xs leading-tight text-muted-foreground">
          {makes && (
            <div>
              makes {makes}
              {batchCost != null && (
                <span className="text-foreground">
                  {" "}
                  · {formatCurrency(batchCost)}
                </span>
              )}
              {batches > 1 && (
                <span className="text-warning-ink"> · make {batches}×</span>
              )}
            </div>
          )}
          {usedGrams != null && (
            <div className="text-primary">{gramText(usedGrams)} used</div>
          )}
          {node.batchEstimated && (
            <div
              className="text-warning-ink"
              title={
                node.batchEstimatedReason
                  ? `Estimated: this sub-recipe ${blockReasonText(node.batchEstimatedReason)}`
                  : undefined
              }
            >
              batch est.
            </div>
          )}
        </div>
      </Row>

      {/* Per-serving macro split (kcal · P · F · C), the macro atom. */}
      {macro && macro.parts.length > 0 && (
        <div className="mb-2 font-mono text-2xs tracking-wide text-muted-foreground lowercase">
          {macro.basisLabel} · {macro.parts.join(" · ")}
        </div>
      )}

      <div className="border-t border-[var(--border)]">
        {node.sections.map((section, si) => (
          <div key={section.id}>
            {node.sections.length > 1 && section.name && (
              <div className="pt-2 pb-1 eyebrow">{section.name}</div>
            )}
            {section.rows.map((row) => (
              <PrepRow
                key={row.linePath}
                row={row}
                ownerRecipeId={node.recipe.id}
                gramById={gramById}
                decisionHandlers={decisionHandlers}
              />
            ))}
            {si === node.sections.length - 1 && steps.length > 0 && (
              <Stack as="ol" gap="sm" className="mt-2 pl-0">
                {steps.map((step) => (
                  <Row as="li" gap="sm" key={step.n}>
                    <StepNumberBadge>{step.n}</StepNumberBadge>
                    <span className="text-sm leading-snug text-muted-foreground">
                      <MarkdownText className="[&_p]:my-0">
                        {step.text}
                      </MarkdownText>
                    </span>
                  </Row>
                ))}
              </Stack>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

const EMPTY_RECIPE_MAP: Readonly<Record<string, DecisionRecipeGraph>> = {};

// memo: `tree` is referentially stable (useRecipeTree memoizes it), so this
// skips re-renders from RecipeDetail's streaming churn — without it the heavy
// per-row WASM formatting + markdown ran on every parent re-render (load freeze).
export const RecipePrepSheetView = memo(function RecipePrepSheetView({
  tree,
  hideGrid = false,
  recipeMap = EMPTY_RECIPE_MAP,
  decisions,
  onDecisionsChange,
  onPromoteOption,
  onSetSubRecipeDefault,
  isMutating,
}: {
  tree: RecipeTreeNode;
  /** Omit the ingredient × component grid disclosure — the print/export sheet
   * has its own dedicated "matrix" format, so it doesn't need the in-app one. */
  hideGrid?: boolean;
  recipeMap?: Readonly<Record<string, RecipeGraphOut | DecisionRecipeGraph>>;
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
}) {
  const recipe = tree.recipe;
  const decisionHandlers = useMemo<PrepDecisionHandlers>(
    () => ({
      rootRecipe: recipe,
      recipeMap,
      decisions,
      onDecisionsChange,
      onPromoteOption,
      onSetSubRecipeDefault,
      isMutating,
    }),
    [
      recipe,
      recipeMap,
      decisions,
      onDecisionsChange,
      onPromoteOption,
      onSetSubRecipeDefault,
      isMutating,
    ],
  );
  // Derived tree walks — memoized so RecipeDetail's streaming re-renders don't
  // re-run them (the tree itself is already stable from useRecipeTree).
  const components = useMemo(() => flattenComponents(tree), [tree]);
  const combined = useMemo(() => fullBatchNeeds(tree), [tree]);
  const usedByRecipe = useMemo(() => asUsedGramsByRecipe(tree), [tree]);
  const shoppingCost = useMemo(() => fullBatchCostByComponent(tree), [tree]);
  // The grid disclosure is collapsed by default; defer building/rendering it
  // (matrix walk + table) until the cook first opens it, then keep it mounted.

  return (
    <Panel tone="default" className="space-y-6 p-4 sm:p-6">
      <header className="border-b-2 border-primary pb-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <h2 className="my-0 font-heading text-2xl font-semibold tracking-tight">
            {recipe.name}
          </h2>
          {recipe.yield?.value ? (
            <span className="text-sm text-muted-foreground">
              {formatYield(recipe.yield)}
            </span>
          ) : null}
        </div>
        <span className="eyebrow">
          Prep sheet
          <span className="text-muted-foreground/50">
            {" · "}
            {countLabel(components.length, "component")}
          </span>
        </span>
      </header>

      <ShoppingList
        needs={combined}
        totalCost={shoppingCost.total}
        totalCostUpper={shoppingCost.totalUpper}
      />

      {/* The ingredient × component pivot, folded in as a disclosure (collapsed)
          so it's reachable without a sub-tab; its Total column + cost row mirror
          the shopping list. Omitted on the print/export sheet (its own "matrix"
          format covers the pivot) and never printed. */}
      {!hideGrid && (
        <Panel tone="muted" className="print:hidden">
          <Disclosure summary="Ingredient × component grid">
            <IngredientComponentGrid tree={tree} showCost />
          </Disclosure>
        </Panel>
      )}

      <Stack gap="lg">
        {components.map((node, i) => (
          <Component
            key={node.recipe.id}
            node={node}
            index={i}
            usedGrams={usedByRecipe.get(node.recipe.id)}
            decisionHandlers={decisionHandlers}
          />
        ))}
      </Stack>
    </Panel>
  );
});
