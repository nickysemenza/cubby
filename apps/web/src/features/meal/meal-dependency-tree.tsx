import type { MealRecipeId } from "@cubby/schemas/identifiers";
import type { ShoppingListDecisionNode } from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { DotsThreeIcon } from "@phosphor-icons/react/dist/csr/DotsThree";
import { MinusIcon } from "@phosphor-icons/react/dist/csr/Minus";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { TrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import type { ExpandedState } from "@tanstack/react-table";
import { cn } from "cn";
import { Fragment, useEffect, useMemo, useState } from "react";

import {
  EntityRefLink,
  SelectableEntityChip,
} from "~/entity/components/entity-ref-link";
import RTable from "~/entity/table/table";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { compactEstimateText } from "~/lib/nutrition-format";
import { roundTo } from "~/lib/round-to";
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
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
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

import { formatAmount, statusClass } from "./meal-format";
import { formatCostEstimate } from "./meal-nutrition";
import type { MealTreeRow } from "./meal-tree-model";
import {
  formatDecisionBadgeText,
  summarizeRecipeDecisions,
} from "./recipe-decision-summary";
import {
  buildDecisionUpdateForExcluded,
  buildDecisionUpdateForOption,
  buildDecisionUpdateForSubRecipeOnHand,
  siblingSubRecipeLinePaths,
} from "./shopping-model";

const helper = createCubbyColumnHelper<MealTreeRow>();
const getRowId = (row: MealTreeRow) => row.id;
const getSubRows = (row: MealTreeRow) =>
  row.subRows.length > 0 ? row.subRows : undefined;

const UNEXPANDED_REASON_LABELS: Record<string, string> = {
  missingYield: "Missing yield",
  unconvertibleYield: "Unconvertible yield",
  missingAmount: "Missing amount",
  cycle: "Cycle",
  missingRecipe: "Missing recipe",
};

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
  const [draft, setDraft] = useState(String(scale));
  useEffect(() => {
    setDraft(String(scale));
  }, [scale]);

  const commit = (raw: string) => {
    const next = Number(raw);
    if (Number.isFinite(next) && next >= 0.01 && next !== scale) {
      onCommit(next);
    } else {
      setDraft(String(scale));
    }
  };

  const stepBy = (delta: number) => {
    const base = Number(draft);
    const current = Number.isFinite(base) ? base : scale;
    const next = Math.max(0.25, roundTo(current + delta, 2));
    setDraft(String(next));
    if (next !== scale) onCommit(next);
  };

  return (
    <div className="inline-flex items-center justify-end gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-6 text-muted-foreground hover:text-foreground"
        disabled={disabled || scale <= 0.25}
        aria-label={`Decrease scale for ${recipeName}`}
        onClick={(e) => {
          e.stopPropagation();
          stepBy(-0.25);
        }}
      >
        <MinusIcon className="size-3" />
      </Button>
      <NumberInput
        step={0.25}
        min={0.01}
        value={draftNumber(draft)}
        disabled={disabled}
        className="h-7 w-14 px-1.5 text-right font-mono text-xs tabular-nums"
        onValueChange={(value) => setDraft(numberDraft(value))}
        onBlur={() => commit(draft)}
        aria-label={`Scale for ${recipeName}`}
      />
      <span className="text-2xs text-muted-foreground">×</span>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-6 text-muted-foreground hover:text-foreground"
        disabled={disabled}
        aria-label={`Increase scale for ${recipeName}`}
        onClick={(e) => {
          e.stopPropagation();
          stepBy(0.25);
        }}
      >
        <PlusIcon className="size-3" />
      </Button>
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
  const canMarkOnHand = !node.excluded && node.subRecipeId != null;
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
        const isActive =
          !node.excluded && node.activeOptionIndex === opt.optionIndex;
        const amountLabel = opt.amount
          ? formatAmount(opt.amount.value, opt.amount.unit)
          : null;
        return (
          <Fragment key={opt.optionIndex}>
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
  /** Default expansion: `"roots"` expands depth-0 rows on mount; `true` expands all; `{}` starts collapsed. */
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

export function MealDependencyTree({
  mode,
  rows,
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
              size: 420,
              minSize: 240,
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
                      alignTopLevelLeaves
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
                      alignTopLevelLeaves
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
                        {row.ingredientCount > 0 ? (
                          <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                            {countLabel(row.ingredientCount, "item")}
                          </span>
                        ) : null}
                      </div>
                    </TreeNodeCell>
                  );
                }

                if (row.kind === "subrecipe") {
                  const hasChoices =
                    row.decisionNode != null &&
                    row.decisionNode.options.length > 1;
                  return (
                    <TreeNodeCell
                      depth={info.row.depth}
                      canExpand={canExpand}
                      isExpanded={isExpanded}
                      onToggle={onToggle}
                      dimmed={row.isOnHand || row.isExcluded}
                      trailing={
                        row.decisionNode ? (
                          <InlineDecisionControls
                            node={row.decisionNode}
                            allNodes={row.allMealRecipeNodes}
                            disabled={isPending}
                            onUpdateDecisions={onUpdateDecisions}
                          />
                        ) : null
                      }
                    >
                      <Row align="center" gap="xs" wrap>
                        {hasChoices && row.decisionNode ? (
                          <DecisionOptionsInline
                            node={row.decisionNode}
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
                        {row.unexpandedReason ? (
                          <span
                            className="inline-flex items-center gap-1 text-2xs text-warning-ink"
                            title={
                              UNEXPANDED_REASON_LABELS[row.unexpandedReason] ??
                              row.unexpandedReason
                            }
                          >
                            <WarningIcon className="size-3 shrink-0" />
                            {UNEXPANDED_REASON_LABELS[row.unexpandedReason] ??
                              row.unexpandedReason}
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
            header: mode === "meal" ? "Scale / Qty" : "Need",
            size: mode === "meal" ? 136 : 96,
            minSize: mode === "meal" ? 128 : 80,
            meta: attachCubbyColumnMeta({ numeric: true, widthKind: "money" }),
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
              header: "Cost",
              size: 100,
              minSize: 80,
              meta: attachCubbyColumnMeta({
                numeric: true,
                widthKind: "money",
              }),
              cell: (info) => {
                const row = info.row.original;
                if (row.kind === "recipe" && row.scaledTotals) {
                  return (
                    <span className="font-mono text-xs tabular-nums">
                      {formatCostEstimate(row.scaledTotals)}
                    </span>
                  );
                }
                if (
                  row.kind === "ingredient" &&
                  row.estimatedCost != null &&
                  row.estimatedCost > 0
                ) {
                  return (
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      ~{formatCurrency(row.estimatedCost)}
                    </span>
                  );
                }
                return <NoneValue />;
              },
            }),
          );

          add(
            helper.display({
              id: "calories",
              header: "Kcal",
              size: 88,
              minSize: 72,
              meta: attachCubbyColumnMeta({
                numeric: true,
                widthKind: "money",
              }),
              cell: (info) => {
                const row = info.row.original;
                if (row.kind === "recipe" && row.scaledTotals) {
                  const text = compactEstimateText(
                    row.scaledTotals.nutrition.kcal,
                    "kcal",
                  );
                  return (
                    <span className="font-mono text-xs tabular-nums">
                      {text}
                    </span>
                  );
                }
                return <NoneValue />;
              },
            }),
          );
        } else {
          add(
            helper.display({
              id: "have",
              header: "Have",
              size: 96,
              minSize: 80,
              meta: attachCubbyColumnMeta({
                numeric: true,
                widthKind: "money",
              }),
              cell: (info) => {
                const row = info.row.original;
                if (row.kind !== "ingredient") return <NoneValue />;
                return (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {row.haveLabel}
                  </span>
                );
              },
            }),
          );
        }

        add(
          helper.display({
            id: "status",
            header: mode === "meal" ? "Pantry" : "Short",
            size: 112,
            minSize: 88,
            meta: attachCubbyColumnMeta({ numeric: true, widthKind: "money" }),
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
                  <span className="font-mono text-xs text-warning-ink tabular-nums">
                    {row.buyCount} to buy
                  </span>
                ) : (
                  <span className="text-xs text-positive">Stocked</span>
                );
              }
              if (row.kind === "subrecipe") {
                if (row.isOnHand) {
                  return (
                    <span className="text-xs text-positive">Already made</span>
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
                  <span className="font-mono text-xs text-warning-ink tabular-nums">
                    {row.buyCount} to buy
                  </span>
                ) : (
                  <span className="text-xs text-positive">Stocked</span>
                );
              }
              if (row.kind === "decision") {
                return row.node.excluded ? (
                  <span className="text-xs text-muted-foreground">Skipped</span>
                ) : (
                  <NoneValue />
                );
              }
              // Ingredient leaf
              return (
                <span
                  className={cn(
                    "font-mono text-xs tabular-nums",
                    row.membership === "covered"
                      ? "text-positive"
                      : row.membership === "usuallyOnHand"
                        ? "text-muted-foreground"
                        : row.shortfall == null || row.shortfall > 0
                          ? statusClass(row.status)
                          : "text-muted-foreground",
                  )}
                >
                  {row.shortLabel}
                </span>
              );
            },
          }),
        );

        if (mode === "meal") {
          add(
            helper.display({
              id: "actions",
              header: "",
              size: 112,
              minSize: 104,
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
                          <DotsThreeIcon className="size-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          {onUpdateDecisions && decisionSummary.total > 0 ? (
                            <DropdownMenuItem
                              disabled={isPending}
                              onClick={() =>
                                onUpdateDecisions(row.mealRecipeId, {})
                              }
                            >
                              <ArrowCounterClockwiseIcon className="size-4" />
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
                              <TrashIcon className="size-4" />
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
      isPending,
      isShoppingLoading,
      onUpdateScale,
      onUpdateDecisions,
      onRemoveRecipe,
      onOpenPreparation,
      onToggleCheck,
    ],
  );

  const table = useLocalTable({
    rows,
    columns,
    getRowId,
    getSubRows,
    expanded,
    onExpandedChange: setExpanded,
    rowContentVersion: {
      mode,
      isPending,
      isShoppingLoading,
    },
  });

  const hasExpandable = table
    .getCoreRowModel()
    .flatRows.some((row) => row.getCanExpand());
  const allExpanded = table.getIsAllRowsExpanded();

  return (
    <RTable
      table={table}
      embedded
      withoutImages="Hierarchical recipe and ingredient ledger"
      additionalToolbarContent={
        hasExpandable ? (
          <TreeExpandAllButton
            allExpanded={allExpanded}
            hasExpandable={hasExpandable}
            onToggleAll={() => table.toggleAllRowsExpanded(!allExpanded)}
          />
        ) : undefined
      }
      actions={toolbarEnd}
    />
  );
}
