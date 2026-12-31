import type { MealRecipeId } from "@cubby/schemas/identifiers";
import type { ShoppingListDecisionNode } from "@cubby/schemas/meal";
import { mealScale } from "@cubby/schemas/meal-shared";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { type ExpandedState, flexRender } from "@tanstack/react-table";
import { cn } from "cn";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";

import {
  EntityRefLink,
  SelectableEntityChip,
} from "~/entity/components/entity-ref-link";
import RTable from "~/entity/table/table";
import { formatCalendarDay } from "~/lib/date-format";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { formatEstimate } from "~/lib/nutrition-format";
import {
  formatDisplayQuantity,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import { hasRecipeProductChoices } from "~/lib/recipe-decisions";
import { blockReasonText } from "~/lib/sub-recipe-reason";
import { DualCostCell } from "~/ui/data-ink/dual-cost-display";
import {
  PackageBuyDisplay,
  QuantityDisplay,
} from "~/ui/data-ink/quantity-display";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import {
  TreeExpandAllButton,
  TreeNodeCell,
} from "~/ui/data-ink/table/tree-node-cell";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { CheckIcon } from "~/ui/icons/check.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { MoreIcon } from "~/ui/icons/more.gen";
import { ResetIcon } from "~/ui/icons/reset.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { NoneValue } from "~/ui/primitives/none-value";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { SpokenMeasure } from "./meal-contributions";
import { statusClass } from "./meal-format";
import { mealEstimateText } from "./meal-measurement";
import type { MealTreeRow } from "./meal-tree-model";
import {
  formatDecisionBadgeText,
  summarizeRecipeDecisions,
} from "./recipe-decision-summary";
import {
  activeDecisionNodeOption,
  buildDecisionUpdateForExcluded,
  buildDecisionUpdateForOption,
  buildDecisionUpdateForSubRecipeOnHand,
  isDecisionNodeOptionActive,
  siblingSubRecipeLinePaths,
} from "./shopping-model";

const helper = createCubbyColumnHelper<MealTreeRow>();
const getRowId = (row: MealTreeRow) => row.id;
const getSubRows = (row: MealTreeRow) => row.subRows;

function InlineScaleControl({
  scale,
  disabled,
  recipeName,
  onCommit,
}: {
  scale: number;
  disabled?: boolean;
  recipeName: string;
  onCommit: (next: number) => void;
}) {
  const cancelCommit = useRef(false);
  const [draft, setDraft] = useState(String(scale));
  const [draftScale, setDraftScale] = useState(scale);
  if (draftScale !== scale) {
    setDraftScale(scale);
    setDraft(String(scale));
  }

  const commitValue = (next: number | null) => {
    if (
      next != null &&
      !cancelCommit.current &&
      mealScale.safeParse(next).success &&
      next !== scale
    ) {
      onCommit(next);
    } else {
      setDraft(String(scale));
    }
  };

  return (
    <div className="inline-flex items-center justify-end">
      <NumberInput
        size="xs"
        stepButtons
        align="right"
        endAdornment="×"
        step={0.25}
        min={mealScale.minValue ?? undefined}
        max={mealScale.maxValue ?? undefined}
        value={draftNumber(draft)}
        disabled={disabled}
        className="w-26 max-md:min-h-11"
        onClick={(e) => e.stopPropagation()}
        onValueChange={(value) => setDraft(numberDraft(value))}
        onValueCommitted={commitValue}
        onFocus={() => {
          cancelCommit.current = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.currentTarget.blur();
          } else if (e.key === "Escape") {
            e.preventDefault();
            cancelCommit.current = true;
            setDraft(String(scale));
            e.currentTarget.blur();
          }
        }}
        aria-label={`Scale for ${recipeName}`}
      />
    </div>
  );
}

function InlineDecisionControls({
  node,
  allNodes,
  disabled,
  onUpdateDecisions,
}: {
  node: ShoppingListDecisionNode;
  allNodes: readonly ShoppingListDecisionNode[];
  disabled?: boolean;
  onUpdateDecisions?: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
}) {
  if (!onUpdateDecisions) return null;
  const siblingPaths = siblingSubRecipeLinePaths(allNodes, node);
  const activeOption = activeDecisionNodeOption(node) ?? node.options[0];
  const canMarkOnHand =
    !node.excluded &&
    node.subRecipeId != null &&
    (activeOption ? activeOption.kind === "recipe" : true);
  const isOnHand = node.subRecipeMode === "on_hand";

  return (
    <span className="inline-flex shrink-0 flex-wrap items-center gap-1">
      {canMarkOnHand ? (
        <button
          type="button"
          disabled={disabled}
          aria-pressed={isOnHand}
          onClick={(e) => {
            e.stopPropagation();
            onUpdateDecisions(
              node.mealRecipeId,
              buildDecisionUpdateForSubRecipeOnHand(
                node,
                !isOnHand,
                siblingPaths,
                "all",
              ),
            );
          }}
          className={cn(
            "inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-2xs font-medium transition-colors disabled:opacity-50",
            isOnHand
              ? "border-positive/40 bg-positive/10 text-positive"
              : "border-border bg-sheet text-muted-foreground hover:border-foreground/30 hover:text-foreground",
          )}
        >
          {isOnHand ? <CheckIcon className="size-2.5" weight="bold" /> : null}
          Already made
        </button>
      ) : null}
      {node.optional ? (
        <button
          type="button"
          disabled={disabled}
          aria-pressed={node.excluded}
          onClick={(e) => {
            e.stopPropagation();
            onUpdateDecisions(
              node.mealRecipeId,
              buildDecisionUpdateForExcluded(node, !node.excluded),
            );
          }}
          className={cn(
            "inline-flex items-center rounded-sm border px-1.5 py-0.5 text-2xs font-medium transition-colors disabled:opacity-50",
            node.excluded
              ? "border-border bg-muted text-muted-foreground"
              : "border-border bg-sheet text-muted-foreground hover:border-foreground/30 hover:text-foreground",
          )}
        >
          {node.excluded ? "Skipped" : "Optional"}
        </button>
      ) : null}
    </span>
  );
}

function DecisionOptionsInline({
  node,
  allNodes,
  disabled,
  onUpdateDecisions,
}: {
  node: ShoppingListDecisionNode;
  allNodes: readonly ShoppingListDecisionNode[];
  disabled?: boolean;
  onUpdateDecisions?: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
}) {
  const siblingPaths = siblingSubRecipeLinePaths(allNodes, node);
  const hasMixedKinds = new Set(node.options.map((opt) => opt.kind)).size > 1;
  return (
    <span
      className={cn(
        "inline-flex flex-wrap items-center gap-1",
        node.excluded && "opacity-55",
      )}
    >
      {node.options.map((opt, idx) => {
        const isActive = isDecisionNodeOptionActive(node, opt);
        const amountLabel = opt.amount
          ? formatDisplayQuantity(opt.amount.value, opt.amount.unit)
          : null;
        return (
          <Fragment key={opt.optionIndex ?? `default-${opt.targetId}`}>
            {idx > 0 ? (
              <span className="text-2xs text-muted-foreground">or</span>
            ) : null}
            <SelectableEntityChip
              entity={opt.kind}
              id={opt.targetId}
              name={opt.name}
              selected={isActive}
              disabled={disabled || node.excluded || !onUpdateDecisions}
              showTypeCode={hasMixedKinds}
              fact={amountLabel}
              badge={
                isActive && node.decisionSource === "recipe_default"
                  ? "default"
                  : null
              }
              onSelect={() => {
                if (!onUpdateDecisions) return;
                onUpdateDecisions(
                  node.mealRecipeId,
                  buildDecisionUpdateForOption(
                    node,
                    opt.optionIndex,
                    siblingPaths,
                    "all",
                  ),
                );
              }}
            />
          </Fragment>
        );
      })}
    </span>
  );
}

export interface MealDependencyTreeProps {
  mode: "meal" | "shopping";
  rows: readonly MealTreeRow[];
  /** Unit-system preference shared across Shopping & Meal views. */
  preference?: UnitSystemPreference;
  /** Default expansion: `"roots"` expands depth-0 rows on mount; `"all"` expands all; `"none"` starts collapsed. */
  defaultExpanded?: "roots" | "all" | "none";
  isShoppingLoading?: boolean;
  isPending?: boolean;
  onUpdateScale?: (mealRecipeId: MealRecipeId, scale: number) => void;
  onUpdateDecisions?: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
  onRemoveRecipe?: (mealRecipeId: MealRecipeId, recipeName: string) => void;
  onOpenPreparation?: (mealRecipeId: MealRecipeId) => void;
  onToggleCheck?: (shoppingKey: string) => void;
  /** Optional right-aligned toolbar controls (e.g. Tree | Matrix switcher). */
  toolbarEnd?: React.ReactNode;
}

type IngredientRow = Extract<MealTreeRow, { kind: "ingredient" }>;

const needsBuying = (
  row: MealTreeRow,
): row is IngredientRow & { shortfall: number } =>
  row.kind === "ingredient" &&
  row.membership === "buy" &&
  !row.isTapWater &&
  row.shortfall != null &&
  (row.shortfallUpper ?? row.shortfall) > 0;

function treeHasAny(
  rows: readonly MealTreeRow[],
  predicate: (row: MealTreeRow) => boolean,
): boolean {
  for (const row of rows) {
    if (predicate(row)) return true;
    if (row.subRows.length > 0 && treeHasAny(row.subRows, predicate)) {
      return true;
    }
  }
  return false;
}

export function MealDependencyTree({
  mode,
  rows,
  preference = "auto",
  defaultExpanded = "roots",
  isShoppingLoading = false,
  isPending = false,
  onUpdateScale,
  onUpdateDecisions,
  onRemoveRecipe,
  onOpenPreparation,
  onToggleCheck,
  toolbarEnd,
}: MealDependencyTreeProps) {
  const [expanded, setExpanded] = useState<ExpandedState>(() => {
    if (defaultExpanded === "all") return true;
    if (defaultExpanded === "none") return {};
    const initial: Record<string, boolean> = {};
    for (const row of rows) {
      if (row.subRows.length > 0) initial[row.id] = true;
    }
    return initial;
  });

  // Expand newly-populated root rows once shopping data finishes loading so
  // the user sees sub-recipes/ingredients immediately without clicking.
  const rootIdsKey = rows.map((r) => `${r.id}:${r.subRows.length}`).join("|");
  useEffect(() => {
    if (defaultExpanded !== "roots") return;
    setExpanded((prev) => {
      if (prev === true) return prev;
      let changed = false;
      const next = { ...prev };
      for (const row of rows) {
        if (row.subRows.length > 0 && !(row.id in next)) {
          next[row.id] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Sync only when root shape changes.
  }, [rootIdsKey, defaultExpanded]);

  const hasAnyKcal = useMemo(
    () =>
      mode === "meal" &&
      treeHasAny(
        rows,
        (row) =>
          row.kind === "recipe" &&
          row.scaledTotals != null &&
          hasKnownEstimate(row.scaledTotals.nutrition.kcal),
      ),
    [mode, rows],
  );

  const anyNested = useMemo(
    () => rows.some((row) => row.subRows.length > 0),
    [rows],
  );

  // Recipes on a meal that buys nothing list no ingredients to buy or stock.
  const hasAnyIngredient = useMemo(
    () =>
      treeHasAny(rows, (row) => row.kind !== "meal" && row.kind !== "recipe"),
    [rows],
  );

  const hasAnyRecordedStock = useMemo(
    () =>
      mode === "shopping" &&
      treeHasAny(
        rows,
        (row) =>
          row.kind === "ingredient" &&
          row.haveValue != null &&
          row.haveValue > 0,
      ),
    [mode, rows],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<MealTreeRow>((add) => {
        add(
          helper.accessor(
            (row) => (row.kind === "decision" ? row.node.name : row.name),
            {
              id: "item",
              header: mode === "meal" ? "Recipe & ingredients" : "Meal & items",
              enableSorting: false,
              // A meal's table also holds cost, calories and commands beside
              // the page's side column.
              size: mode === "meal" ? 252 : 460,
              minSize: mode === "meal" ? 200 : 260,
              meta: attachCubbyColumnMeta({
                entityColumnRole: "identity",
              }),
              cell: (info) => {
                const row = info.row.original;
                const canExpand = info.row.getCanExpand();
                const isExpanded = info.row.getIsExpanded();
                const onToggle = () => info.row.getToggleExpandedHandler()();

                if (row.kind === "meal") {
                  return (
                    <TreeNodeCell
                      depth={info.row.depth}
                      canExpand={canExpand}
                      isExpanded={isExpanded}
                      onToggle={onToggle}
                      alignTopLevelLeaves={anyNested}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <EntityRefLink
                          entity="meal"
                          id={row.mealId}
                          name={row.name}
                          className="min-w-0 truncate font-semibold"
                        />
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {formatCalendarDay(row.date, "weekdayNumeric")}
                        </span>
                        <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                          · {countLabel(row.recipeCount, "recipe")}
                        </span>
                      </div>
                    </TreeNodeCell>
                  );
                }

                if (row.kind === "recipe") {
                  const decisionSummary = summarizeRecipeDecisions(
                    row.decisions,
                  );
                  const decisionBadge =
                    formatDecisionBadgeText(decisionSummary);
                  return (
                    <TreeNodeCell
                      depth={info.row.depth}
                      canExpand={canExpand}
                      isExpanded={isExpanded}
                      onToggle={onToggle}
                      alignTopLevelLeaves={anyNested}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <EntityRefLink
                          entity="recipe"
                          id={row.recipeId}
                          name={row.name}
                          className="min-w-0 truncate font-medium"
                        />
                        {row.ordinal ? (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            · {row.ordinal}
                          </span>
                        ) : null}
                        {mode === "shopping" && row.scale !== 1 ? (
                          <span className="shrink-0 font-mono text-2xs font-medium text-primary tabular-nums">
                            {row.scale}×
                          </span>
                        ) : null}
                        {decisionBadge ? (
                          <Badge
                            variant={
                              decisionSummary.onHandCount ===
                              decisionSummary.total
                                ? "positive"
                                : "secondary"
                            }
                            size="xs"
                            className="shrink-0 font-sans tracking-normal normal-case"
                          >
                            {decisionBadge}
                          </Badge>
                        ) : null}
                        {mode === "shopping" && row.ingredientCount > 0 ? (
                          <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums max-md:hidden">
                            {" "}
                            {countLabel(row.ingredientCount, "item")}
                          </span>
                        ) : null}
                      </div>
                    </TreeNodeCell>
                  );
                }

                if (row.kind === "subrecipe") {
                  const reasonLabel = row.unexpandedReason
                    ? blockReasonText(row.unexpandedReason)
                    : null;
                  const { decisionNode } = row;
                  return (
                    <TreeNodeCell
                      depth={info.row.depth}
                      canExpand={canExpand}
                      isExpanded={isExpanded}
                      onToggle={onToggle}
                      dimmed={row.isOnHand || row.isExcluded}
                      trailing={
                        decisionNode ? (
                          <InlineDecisionControls
                            node={decisionNode}
                            allNodes={row.allMealRecipeNodes}
                            disabled={isPending}
                            onUpdateDecisions={onUpdateDecisions}
                          />
                        ) : null
                      }
                    >
                      <Row align="center" gap="xs" wrap>
                        {decisionNode && decisionNode.options.length > 1 ? (
                          <DecisionOptionsInline
                            node={decisionNode}
                            allNodes={row.allMealRecipeNodes}
                            disabled={isPending}
                            onUpdateDecisions={onUpdateDecisions}
                          />
                        ) : (
                          <EntityRefLink
                            entity="recipe"
                            id={row.recipeId}
                            name={row.name}
                            className={cn(row.isExcluded && "line-through")}
                          />
                        )}
                        {reasonLabel ? (
                          <span
                            className="inline-flex items-center gap-1 text-2xs text-warning-ink"
                            title={reasonLabel}
                          >
                            <WarningIcon className="size-3 shrink-0" />
                            {reasonLabel}
                          </span>
                        ) : null}
                      </Row>
                    </TreeNodeCell>
                  );
                }

                if (row.kind === "decision") {
                  return (
                    <TreeNodeCell
                      depth={info.row.depth}
                      canExpand={canExpand}
                      isExpanded={isExpanded}
                      onToggle={onToggle}
                      dimmed={row.node.excluded}
                      trailing={
                        <InlineDecisionControls
                          node={row.node}
                          allNodes={row.allMealRecipeNodes}
                          disabled={isPending}
                          onUpdateDecisions={onUpdateDecisions}
                        />
                      }
                    >
                      {row.node.options.length > 1 ? (
                        <DecisionOptionsInline
                          node={row.node}
                          allNodes={row.allMealRecipeNodes}
                          disabled={isPending}
                          onUpdateDecisions={onUpdateDecisions}
                        />
                      ) : (
                        <span
                          className={cn(
                            "text-sm",
                            row.node.excluded &&
                              "text-muted-foreground line-through",
                          )}
                        >
                          {row.node.name}
                        </span>
                      )}
                    </TreeNodeCell>
                  );
                }

                // Leaf ingredient row
                return (
                  <TreeNodeCell
                    depth={info.row.depth}
                    canExpand={false}
                    isExpanded={false}
                    onToggle={onToggle}
                    dimmed={row.isChecked || row.membership === "usuallyOnHand"}
                    leading={
                      mode === "shopping" &&
                      row.membership === "buy" &&
                      onToggleCheck ? (
                        <Checkbox
                          checked={row.isChecked}
                          onCheckedChange={() => onToggleCheck(row.shoppingKey)}
                          aria-label={`Check ${row.name}`}
                          className="shrink-0"
                        />
                      ) : null
                    }
                  >
                    {row.ingredientId ? (
                      <EntityRefLink
                        entity="ingredient"
                        id={row.ingredientId}
                        name={row.name}
                        bare
                        className={cn(
                          "text-sm",
                          row.isChecked && "line-through",
                        )}
                      />
                    ) : (
                      <span
                        className={cn(
                          "text-sm",
                          row.isChecked && "line-through",
                        )}
                      >
                        {row.name}
                      </span>
                    )}
                  </TreeNodeCell>
                );
              },
            },
          ),
        );

        add(
          helper.display({
            id: "amount",
            header: mode === "meal" ? "Amount" : "Need",
            size: 164,
            minSize: 164,
            meta: attachCubbyColumnMeta({ numeric: true }),
            cell: (info) => {
              const row = info.row.original;
              if (row.kind === "meal") return <NoneValue />;
              if (row.kind === "recipe") {
                if (mode === "meal" && onUpdateScale) {
                  return (
                    <InlineScaleControl
                      scale={row.scale}
                      disabled={isPending}
                      recipeName={row.name}
                      onCommit={(next) => onUpdateScale(row.mealRecipeId, next)}
                    />
                  );
                }
                return (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {row.scale}×
                  </span>
                );
              }
              if (row.kind === "subrecipe" || row.kind === "decision") {
                return row.amountLabel ? (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {row.amountLabel}
                  </span>
                ) : (
                  <NoneValue />
                );
              }
              if (row.contributionNeedValue != null) {
                return (
                  <QuantityDisplay
                    value={row.contributionNeedValue}
                    upperValue={row.contributionNeedUpperValue}
                    basisUnit={row.basisUnit}
                    presentation={row.presentation}
                    preference={preference}
                    className="text-xs"
                  />
                );
              }
              return (
                <span className="font-mono text-xs tabular-nums">
                  {row.contributionAmount}
                </span>
              );
            },
          }),
        );

        if (mode === "meal") {
          add(
            helper.display({
              id: "cost",
              header: "Est. cost",
              size: 144,
              minSize: 128,
              meta: attachCubbyColumnMeta({
                numeric: true,
                widthKind: "money",
              }),
              cell: (info) => {
                const row = info.row.original;
                if (row.kind === "recipe") {
                  if (
                    !hasRecipeProductChoices(row.decisions) &&
                    (row.usedCost != null || row.checkoutCost != null)
                  ) {
                    return (
                      <DualCostCell
                        usedCost={row.usedCost}
                        checkoutCost={row.checkoutCost}
                        hasAllocatedStock={row.hasAllocatedStock}
                        emphasize="used"
                        className="text-xs"
                      />
                    );
                  }
                  if (row.scaledTotals) {
                    return (
                      <span className="font-mono text-xs tabular-nums">
                        {formatEstimate(row.scaledTotals.cost, "cost")}
                      </span>
                    );
                  }
                  return <NoneValue />;
                }
                if (
                  row.kind === "subrecipe" &&
                  (row.usedCost != null || row.checkoutCost != null)
                ) {
                  return (
                    <DualCostCell
                      usedCost={row.usedCost}
                      checkoutCost={row.checkoutCost}
                      hasAllocatedStock={row.hasAllocatedStock}
                      emphasize="used"
                      className="text-xs text-muted-foreground"
                    />
                  );
                }
                if (
                  row.kind === "ingredient" &&
                  row.estimatedCost != null &&
                  row.estimatedCost > 0
                ) {
                  return (
                    <DualCostCell
                      usedCost={row.estimatedCost}
                      checkoutCost={row.checkoutCost}
                      hasAllocatedStock={row.hasAllocatedStock}
                      emphasize="used"
                      className="text-xs text-muted-foreground"
                    />
                  );
                }
                return <NoneValue />;
              },
            }),
          );

          if (hasAnyKcal) {
            add(
              helper.display({
                id: "calories",
                header: "Kcal",
                size: 80,
                minSize: 72,
                meta: attachCubbyColumnMeta({
                  numeric: true,
                  widthKind: "money",
                }),
                cell: (info) => {
                  const row = info.row.original;
                  if (row.kind === "recipe" && row.scaledTotals) {
                    const text = mealEstimateText(
                      row.scaledTotals.nutrition.kcal,
                      "kcal",
                      "kcal",
                    );
                    return (
                      <span className="font-mono text-xs tabular-nums">
                        <SpokenMeasure {...text} />
                      </span>
                    );
                  }
                  return <NoneValue />;
                },
              }),
            );
          }
        } else if (hasAnyRecordedStock) {
          add(
            helper.display({
              id: "have",
              header: "Have",
              size: 108,
              minSize: 80,
              meta: attachCubbyColumnMeta({
                numeric: true,
              }),
              cell: (info) => {
                const row = info.row.original;
                if (row.kind !== "ingredient") return <NoneValue />;
                if (row.haveValue == null) return <NoneValue />;
                return (
                  <QuantityDisplay
                    value={row.haveValue}
                    basisUnit={row.basisUnit}
                    presentation={row.presentation}
                    preference={preference}
                    showSecondary={false}
                    className="text-xs text-muted-foreground"
                  />
                );
              },
            }),
          );
        }

        if (hasAnyIngredient || isShoppingLoading) {
          add(
            helper.display({
              id: "status",
              header: mode === "meal" ? "Buy / Pantry" : "Buy",
              size: 144,
              minSize: 144,
              meta: attachCubbyColumnMeta({ numeric: true }),
              cell: (info) => {
                const row = info.row.original;
                if (row.kind === "meal" || row.kind === "recipe") {
                  if (isShoppingLoading && row.ingredientCount === 0) {
                    return (
                      <span className="text-2xs text-muted-foreground">
                        Checking…
                      </span>
                    );
                  }
                  if (row.ingredientCount === 0) return <NoneValue />;
                  return row.buyCount > 0 ? (
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {row.buyCount} to buy
                    </span>
                  ) : (
                    <span className="text-xs text-positive">Stocked</span>
                  );
                }
                if (row.kind === "subrecipe") {
                  if (row.isOnHand) {
                    return (
                      <span className="text-xs text-positive">
                        Already made
                      </span>
                    );
                  }
                  if (row.isExcluded) {
                    return (
                      <span className="text-xs text-muted-foreground">
                        Skipped
                      </span>
                    );
                  }
                  if (row.ingredientCount === 0) return <NoneValue />;
                  return row.buyCount > 0 ? (
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {row.buyCount} to buy
                    </span>
                  ) : (
                    <span className="text-xs text-positive">Stocked</span>
                  );
                }
                if (row.kind === "decision") {
                  return row.node.excluded ? (
                    <span className="text-xs text-muted-foreground">
                      Skipped
                    </span>
                  ) : (
                    <NoneValue />
                  );
                }
                // Ingredient leaf
                if (needsBuying(row)) {
                  return (
                    <PackageBuyDisplay
                      shortfall={row.shortfall}
                      shortfallUpper={row.shortfallUpper}
                      optional={row.status === "ok"}
                      basisUnit={row.basisUnit}
                      presentation={row.presentation}
                      preference={preference}
                      className={cn(
                        "text-xs",
                        row.isChecked && "text-muted-foreground line-through",
                      )}
                    />
                  );
                }
                return (
                  <span
                    className={cn(
                      "font-mono text-xs tabular-nums",
                      row.membership === "covered"
                        ? "text-positive"
                        : row.membership === "usuallyOnHand" || row.isTapWater
                          ? "text-muted-foreground"
                          : statusClass(row.status),
                    )}
                  >
                    {row.shortLabel}
                  </span>
                );
              },
            }),
          );
        }

        if (mode === "meal") {
          add(
            helper.display({
              id: "actions",
              header: "",
              size: 112,
              minSize: 112,
              meta: attachCubbyColumnMeta({
                numeric: true,
                entityColumnRole: "action",
              }),
              cell: (info) => {
                const row = info.row.original;
                if (row.kind !== "recipe") return null;
                const decisionSummary = summarizeRecipeDecisions(row.decisions);
                return (
                  <Row
                    align="center"
                    justify="end"
                    gap="xs"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {onOpenPreparation ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => onOpenPreparation(row.mealRecipeId)}
                      >
                        Portions
                      </Button>
                    ) : null}
                    {(onRemoveRecipe ||
                      (onUpdateDecisions && decisionSummary.total > 0)) && (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              className="size-7"
                              aria-label={`More actions for ${row.name}`}
                            />
                          }
                        >
                          <MoreIcon className="size-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          {onUpdateDecisions && decisionSummary.total > 0 ? (
                            <DropdownMenuItem
                              disabled={isPending}
                              onClick={() =>
                                onUpdateDecisions(row.mealRecipeId, {})
                              }
                            >
                              <ResetIcon className="size-4" />
                              Reset choices
                            </DropdownMenuItem>
                          ) : null}
                          {onRemoveRecipe ? (
                            <DropdownMenuItem
                              variant="destructive"
                              disabled={isPending}
                              onClick={() =>
                                onRemoveRecipe(row.mealRecipeId, row.name)
                              }
                            >
                              <DeleteIcon className="size-4" />
                              Remove recipe
                            </DropdownMenuItem>
                          ) : null}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </Row>
                );
              },
            }),
          );
        }
      }),
    [
      mode,
      preference,
      hasAnyKcal,
      hasAnyRecordedStock,
      hasAnyIngredient,
      anyNested,
      isPending,
      isShoppingLoading,
      onUpdateScale,
      onUpdateDecisions,
      onRemoveRecipe,
      onOpenPreparation,
      onToggleCheck,
    ],
  );

  const isMobile = useIsMobile();
  const table = useLocalTable({
    rows,
    columns,
    getRowId,
    getSubRows,
    expanded,
    onExpandedChange: setExpanded,
    rowContentVersion: {
      mode,
      preference,
      isPending,
      isShoppingLoading,
    },
  });

  const hasExpandable = table
    .getCoreRowModel()
    .flatRows.some((row) => row.getCanExpand());
  const allExpanded = table.getIsAllRowsExpanded();
  const expandAll = hasExpandable ? (
    <TreeExpandAllButton
      allExpanded={allExpanded}
      hasExpandable={hasExpandable}
      onToggleAll={() => table.toggleAllRowsExpanded(!allExpanded)}
    />
  ) : undefined;

  if (isMobile)
    return (
      <Stack gap="xs" className="min-w-0">
        <Row align="center" justify="between" gap="sm" wrap>
          {expandAll}
          {toolbarEnd}
        </Row>
        <RecordList
          aria-label={
            mode === "meal" ? "Recipes and ingredients" : "Meals and items"
          }
        >
          {table.getRowModel().rows.map((row) => {
            const drawn = (id: string) => {
              const cell = row
                .getVisibleCells()
                .find(({ column }) => column.id === id);
              return cell
                ? flexRender(cell.column.columnDef.cell, cell.getContext())
                : null;
            };
            const { kind } = row.original;
            // A recipe's controls need the row's full width, so they sit on
            // the line below its name.
            if (kind === "recipe" && mode === "meal")
              return (
                <RecordRow
                  key={row.id}
                  stacked
                  clip={false}
                  primary={drawn("item")}
                  secondary={
                    <Row
                      align="center"
                      justify="between"
                      gap="sm"
                      wrap
                      className={cn("pt-1", anyNested && "ps-7.5")}
                    >
                      <Row align="center" gap="sm" wrap>
                        {drawn("amount")}
                        {row.original.ingredientCount > 0 || isShoppingLoading
                          ? drawn("status")
                          : null}
                      </Row>
                      {drawn("actions")}
                    </Row>
                  }
                />
              );
            return (
              <RecordRow
                key={row.id}
                stacked
                clip={false}
                primary={drawn("item")}
                trailing={
                  kind === "ingredient" ||
                  ((kind === "subrecipe" || kind === "decision") &&
                    row.original.amountLabel)
                    ? drawn("amount")
                    : null
                }
                secondary={
                  kind === "ingredient" ? (
                    <span
                      className="block"
                      style={{ paddingInlineStart: `${row.depth + 2}rem` }}
                    >
                      {needsBuying(row.original) ? "Buy " : null}
                      {drawn("status")}
                    </span>
                  ) : null
                }
              />
            );
          })}
        </RecordList>
      </Stack>
    );

  return (
    <RTable
      table={table}
      embedded
      withoutImages="Hierarchical recipe and ingredient ledger"
      additionalToolbarContent={expandAll}
      actions={toolbarEnd}
    />
  );
}
