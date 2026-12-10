import type { MealRecipeId } from "@cubby/schemas/identifiers";
import type {
  ShoppingListContribution,
  ShoppingListDecisionNode,
} from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import type { ExpandedState } from "@tanstack/react-table";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import RTable from "~/entity/table/table";
import { formatCalendarDay } from "~/lib/date-format";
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
import { Checkbox } from "~/ui/primitives/checkbox";
import { NoneValue } from "~/ui/primitives/none-value";

import {
  formatAmount,
  haveText,
  needText,
  shortClass,
  shortText,
  statusClass,
  statusLabel,
} from "./meal-format";
import {
  buildDecisionUpdateForSubRecipeOnHand,
  findSubRecipeDecisionNodesForContribution,
  type ShoppingRow,
  visibleContributions,
} from "./shopping-model";

type ShoppingIngredientTreeRow =
  | {
      id: string;
      kind: "ingredient";
      row: ShoppingRow;
      subRows: ShoppingIngredientTreeRow[];
    }
  | {
      id: string;
      kind: "contribution";
      parent: ShoppingRow;
      contribution: ShoppingListContribution;
      subRows: ShoppingIngredientTreeRow[];
    };

const helper = createCubbyColumnHelper<ShoppingIngredientTreeRow>();
const getRowId = (row: ShoppingIngredientTreeRow) => row.id;
const getSubRows = (row: ShoppingIngredientTreeRow) =>
  row.subRows.length > 0 ? row.subRows : undefined;

const search = {
  text: (row: ShoppingIngredientTreeRow) =>
    row.kind === "ingredient"
      ? row.row.item.name
      : `${row.parent.item.name} ${row.contribution.recipeName} ${row.contribution.mealName ?? ""}`,
  placeholder: "Search ingredients",
};

/**
 * Shared recursive `Ingredient -> (Meal · Recipe · via Sub-recipe)` tree table.
 * Uses the unified `RTable` + `TreeNodeCell` pattern so expanding an ingredient
 * reveals its meal/recipe provenance in-line with aligned quantities.
 */
export function ShoppingTable({
  rows,
  excluded,
  onToggleCheck,
  decisionNodes,
  onUpdateDecisions,
  isUpdatingDecisions = false,
}: {
  rows: ShoppingRow[];
  excluded: ReadonlySet<string>;
  onToggleCheck: (key: string) => void;
  decisionNodes?: readonly ShoppingListDecisionNode[];
  onUpdateDecisions?: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
  isUpdatingDecisions?: boolean;
}) {
  const [expanded, setExpanded] = useState<ExpandedState>({});

  const treeRows = useMemo<ShoppingIngredientTreeRow[]>(
    () =>
      rows.map((row) => {
        const contributions = visibleContributions(row.item, excluded);
        return {
          id: row.key,
          kind: "ingredient",
          row,
          subRows: contributions.map((contribution, index) => ({
            id: `${row.key}::${contribution.lineIndex}:${contribution.via.map((v) => v.recipeId).join("/")}:${index}`,
            kind: "contribution",
            parent: row,
            contribution,
            subRows: [],
          })),
        };
      }),
    [rows, excluded],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ShoppingIngredientTreeRow>((add) => {
        add(
          helper.accessor(
            (item) =>
              item.kind === "ingredient"
                ? item.row.item.name
                : item.contribution.recipeName,
            {
              id: "ingredient",
              header: "Ingredient",
              size: 420,
              minSize: 220,
              meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                entityColumnRole: "identity",
              }),
              cell: (info) => {
                const item = info.row.original;
                if (item.kind === "ingredient") {
                  const row = item.row;
                  return (
                    <TreeNodeCell
                      depth={info.row.depth}
                      canExpand={info.row.getCanExpand()}
                      isExpanded={info.row.getIsExpanded()}
                      onToggle={() => info.row.getToggleExpandedHandler()()}
                      alignTopLevelLeaves
                      dimmed={row.isChecked}
                      leading={
                        row.item.membership === "buy" ? (
                          <Checkbox
                            aria-label={`Check ${row.item.name}`}
                            checked={row.isChecked}
                            onCheckedChange={() => onToggleCheck(row.key)}
                            className="shrink-0"
                          />
                        ) : null
                      }
                      childCount={
                        item.subRows.length > 1
                          ? item.subRows.length
                          : undefined
                      }
                    >
                      {row.item.ingredientId ? (
                        <EntityRefLink
                          entity="ingredient"
                          id={row.item.ingredientId}
                          name={row.item.name}
                          bare
                          className={cn(
                            "block min-w-0 truncate",
                            row.isChecked && "line-through",
                          )}
                        />
                      ) : (
                        <span
                          title={row.item.name}
                          className={cn(
                            "block min-w-0 truncate",
                            row.isChecked && "line-through",
                          )}
                        >
                          {row.item.name}
                        </span>
                      )}
                    </TreeNodeCell>
                  );
                }

                // Child contribution row: Meal · Recipe · via Sub-recipe + inline Already made
                const c = item.contribution;
                const via = c.via.at(-1);
                const subRecipeMatch =
                  via && decisionNodes
                    ? findSubRecipeDecisionNodesForContribution(
                        c,
                        decisionNodes,
                      )
                    : null;
                const expandableNodes = subRecipeMatch?.nodes.filter(
                  (node) => !node.excluded && node.subRecipeMode !== "on_hand",
                );

                return (
                  <TreeNodeCell
                    depth={info.row.depth}
                    canExpand={false}
                    isExpanded={false}
                    onToggle={() => {}}
                    trailing={
                      onUpdateDecisions &&
                      subRecipeMatch &&
                      expandableNodes &&
                      expandableNodes.length > 0 ? (
                        <button
                          type="button"
                          disabled={isUpdatingDecisions}
                          aria-label={`Mark ${subRecipeMatch.via.name} already made`}
                          onClick={(event) => {
                            event.stopPropagation();
                            const first = expandableNodes[0]!;
                            onUpdateDecisions(
                              first.mealRecipeId,
                              buildDecisionUpdateForSubRecipeOnHand(
                                first,
                                true,
                                expandableNodes.map((node) => node.linePath),
                                "all",
                              ),
                            );
                          }}
                          className="inline-flex shrink-0 items-center rounded-sm border border-border bg-sheet px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:border-positive/40 hover:bg-positive/10 hover:text-positive disabled:opacity-50"
                        >
                          Already made
                        </button>
                      ) : null
                    }
                  >
                    <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                      <EntityRefLink
                        entity="meal"
                        id={c.mealId}
                        name={c.mealName || "Meal"}
                        qualifier={formatCalendarDay(c.date, "weekdayNumeric")}
                        bare
                        className="text-muted-foreground"
                      />
                      <span className="text-muted-foreground">·</span>
                      <span>
                        {c.scale !== 1 ? (
                          <span className="mr-1 font-mono text-2xs text-primary tabular-nums">
                            {c.scale}×
                          </span>
                        ) : null}
                        <EntityRefLink
                          entity="recipe"
                          id={c.recipeId}
                          name={c.recipeName}
                          bare
                          className="font-medium"
                        />
                      </span>
                      {via ? (
                        <span
                          className="text-muted-foreground"
                          title={c.via.map((v) => v.name).join(" → ")}
                        >
                          via{" "}
                          <EntityRefLink
                            entity="recipe"
                            id={via.recipeId}
                            name={via.name}
                            bare
                          />
                        </span>
                      ) : null}
                    </span>
                  </TreeNodeCell>
                );
              },
            },
          ),
        );

        add(
          helper.accessor(
            (item) =>
              item.kind === "ingredient"
                ? item.row.item.membership === "usuallyOnHand"
                  ? "Assumed available"
                  : statusLabel(item.row.status)
                : "",
            {
              id: "status",
              header: "Status",
              size: 150,
              meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                filterConfig: { placeholder: "Filter status" },
              }),
              cell: ({ row: { original: item }, getValue }) =>
                item.kind === "ingredient" ? (
                  <span className={statusClass(item.row.status)}>
                    {getValue()}
                  </span>
                ) : (
                  <NoneValue />
                ),
            },
          ),
        );

        add(
          helper.accessor(
            (item) =>
              item.kind === "ingredient"
                ? item.row.need
                : item.contribution.needValue,
            {
              id: "need",
              header: "Need",
              size: 110,
              minSize: 80,
              meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                numeric: true,
                widthKind: "money",
              }),
              cell: ({ row: { original: item } }) => {
                if (item.kind === "ingredient") return needText(item.row);
                const c = item.contribution;
                return (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {c.needValue == null
                      ? c.amount == null
                        ? "Unspecified"
                        : formatAmount(c.amount.value, c.amount.unit)
                      : formatAmount(c.needValue, item.parent.item.basisUnit)}
                  </span>
                );
              },
            },
          ),
        );

        add(
          helper.accessor(
            (item) =>
              item.kind === "ingredient" ? item.row.item.haveValue : null,
            {
              id: "have",
              header: "Have",
              size: 110,
              minSize: 80,
              meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                numeric: true,
                widthKind: "money",
              }),
              cell: ({ row: { original: item } }) =>
                item.kind === "ingredient" ? haveText(item.row) : <NoneValue />,
            },
          ),
        );

        add(
          helper.accessor(
            (item) => (item.kind === "ingredient" ? item.row.shortfall : null),
            {
              id: "short",
              header: "Short",
              size: 110,
              minSize: 80,
              meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                numeric: true,
                widthKind: "money",
              }),
              cell: ({ row: { original: item } }) =>
                item.kind === "ingredient" ? (
                  <span className={shortClass(item.row)}>
                    {shortText(item.row)}
                  </span>
                ) : (
                  <NoneValue />
                ),
            },
          ),
        );
      }),
    [decisionNodes, isUpdatingDecisions, onToggleCheck, onUpdateDecisions],
  );

  const table = useLocalTable({
    rows: treeRows,
    columns,
    getRowId,
    getSubRows,
    expanded,
    onExpandedChange: setExpanded,
    search,
    rowContentVersion: {
      expanded,
      isUpdatingDecisions,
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
      printable
      withoutImages="Aggregated shopping list totals"
      additionalToolbarContent={
        hasExpandable ? (
          <TreeExpandAllButton
            allExpanded={allExpanded}
            hasExpandable={hasExpandable}
            onToggleAll={() => table.toggleAllRowsExpanded(!allExpanded)}
          />
        ) : undefined
      }
      getRowClassName={({ original }) =>
        original.kind === "ingredient" && original.row.isChecked
          ? "opacity-60"
          : undefined
      }
    />
  );
}
