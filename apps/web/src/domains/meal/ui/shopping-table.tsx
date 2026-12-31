import { type MatchingStock, needRowLabel } from "@cubby/schemas/availability";
import type { MealRecipeId } from "@cubby/schemas/identifiers";
import type {
  ShoppingListContribution,
  ShoppingListDecisionNode,
} from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { ExpandedState } from "@tanstack/react-table";
import { cn } from "cn";
import { useEffect, useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import RTable from "~/entity/table/table";
import { formatCalendarDay } from "~/lib/date-format";
import {
  computeDualCost,
  formatDisplayQuantity,
  type UnitSystemPreference,
} from "~/lib/quantity-presentation";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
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
import { Checkbox } from "~/ui/primitives/checkbox";
import { NoneValue } from "~/ui/primitives/none-value";

import {
  needText,
  shortClass,
  shortText,
  statusClass,
  statusLabel,
  stockRangeText,
} from "./meal-format";
import {
  stockNotes,
  StockProduct,
  StockQuantity,
  UnmetQuantity,
} from "./shopping-allocation";
import {
  buildDecisionUpdateForSubRecipeOnHand,
  findSubRecipeDecisionNodesForContribution,
  isOptionalPurchase,
  keyedContributions,
  rowStockUse,
  shoppingCostInputs,
  type ShoppingRow,
} from "./shopping-model";

type ShoppingIngredientTreeRow =
  | {
      id: string;
      kind: "category";
      categoryName: string;
      itemCount: number;
      uncheckedCount: number;
      rows: ShoppingRow[];
      subRows: ShoppingIngredientTreeRow[];
    }
  | {
      id: string;
      kind: "ingredient";
      row: ShoppingRow;
      subRows: ShoppingIngredientTreeRow[];
    }
  | {
      id: string;
      kind: "stock";
      parent: ShoppingRow;
      stock: MatchingStock;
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
  text: (row: ShoppingIngredientTreeRow) => {
    if (row.kind === "category") return row.categoryName;
    if (row.kind === "ingredient") {
      return `${needRowLabel(row.row.item)} ${row.row.item.categoryName ?? ""}`;
    }
    if (row.kind === "stock") {
      return `${row.parent.item.name} ${row.stock.name ?? ""}`;
    }
    return `${row.parent.item.name} ${row.contribution.recipeName} ${row.contribution.mealName}`;
  },
  placeholder: "Search ingredients",
};

const UNCATEGORIZED_LABEL = "Other";

/**
 * Shared recursive `(Category ->) Ingredient -> (Stock, Meal · Recipe · via Sub-recipe)`
 * tree table. An ingredient's children read as a ledger: the products on the
 * shelf, then each meal's turn at them in order (have, used, left, short).
 * Uses the unified `RTable` + `TreeNodeCell` pattern, auto-hides empty columns
 * (`Have`, `Used` and `Left` when no stock is recorded, redundant `Status` when all
 * rows are standard buys), and shows package-aware `Buy`, multi-unit `Need`,
 * and dual `Est. cost`.
 */
export function ShoppingTable({
  rows,
  excluded,
  preference = "auto",
  groupByCategory = false,
  onToggleCheck,
  decisionNodes,
  onUpdateDecisions,
  isUpdatingDecisions = false,
}: {
  rows: ShoppingRow[];
  excluded: ReadonlySet<string>;
  preference?: UnitSystemPreference;
  groupByCategory?: boolean;
  onToggleCheck: (key: string) => void;
  decisionNodes?: readonly ShoppingListDecisionNode[];
  onUpdateDecisions?: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
  isUpdatingDecisions?: boolean;
}) {
  const treeRows = useMemo<ShoppingIngredientTreeRow[]>(() => {
    const ingredientNodes: ShoppingIngredientTreeRow[] = rows.map((row) => {
      return {
        id: row.key,
        kind: "ingredient",
        row,
        subRows: [
          ...(row.item.stock ?? []).map((stock): ShoppingIngredientTreeRow => ({
            id: `${row.key}::stock:${stock.productId}`,
            kind: "stock",
            parent: row,
            stock,
            subRows: [],
          })),
          ...keyedContributions(row, excluded).map(
            ({ id, contribution }): ShoppingIngredientTreeRow => ({
              id,
              kind: "contribution",
              parent: row,
              contribution,
              subRows: [],
            }),
          ),
        ],
      };
    });

    if (!groupByCategory) return ingredientNodes;

    const byCategory = new Map<
      string,
      Extract<ShoppingIngredientTreeRow, { kind: "ingredient" }>[]
    >();
    for (const node of ingredientNodes) {
      if (node.kind !== "ingredient") continue;
      const label = node.row.item.categoryName?.trim() || UNCATEGORIZED_LABEL;
      const list = byCategory.get(label);
      if (list) list.push(node);
      else byCategory.set(label, [node]);
    }

    return [...byCategory.entries()]
      .sort(([a], [b]) => {
        if (a === UNCATEGORIZED_LABEL) return 1;
        if (b === UNCATEGORIZED_LABEL) return -1;
        return a.localeCompare(b);
      })
      .map(([categoryName, children]) => ({
        id: `cat:${categoryName}`,
        kind: "category" as const,
        categoryName,
        itemCount: children.length,
        uncheckedCount: children.filter((c) => !c.row.isChecked).length,
        rows: children.map((c) => c.row),
        subRows: children,
      }));
  }, [rows, excluded, groupByCategory]);

  const [expanded, setExpanded] = useState<ExpandedState>({});

  // When switching into category grouping, expand all category headers by default
  // so ingredients remain immediately visible without extra clicks.
  const categoryIdsKey = groupByCategory
    ? treeRows.map((r) => r.id).join("|")
    : "";
  useEffect(() => {
    if (!groupByCategory) {
      setExpanded({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const row of treeRows) {
      if (row.kind === "category") next[row.id] = true;
    }
    setExpanded(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Sync category group expansion only when mode or group ids change.
  }, [groupByCategory, categoryIdsKey]);

  const hasAnyRecordedStock = useMemo(
    () =>
      rows.some(
        (r) => (r.item.haveValue ?? 0) > 0 || (r.item.stock?.length ?? 0) > 0,
      ),
    [rows],
  );

  const hasAnyCost = useMemo(
    () =>
      rows.some(
        (r) => r.item.estimatedCost != null || r.item.checkoutCost != null,
      ),
    [rows],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ShoppingIngredientTreeRow>((add) => {
        add(
          helper.accessor(
            (item) => {
              if (item.kind === "category") return item.categoryName;
              if (item.kind === "stock") return item.stock.name;
              return item.kind === "ingredient"
                ? item.row.item.name
                : item.contribution.recipeName;
            },
            {
              id: "ingredient",
              header: "Ingredient",
              size: 460,
              minSize: 280,
              meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                entityColumnRole: "identity",
              }),
              cell: (info) => {
                const item = info.row.original;
                if (item.kind === "category") {
                  return (
                    <TreeNodeCell
                      depth={info.row.depth}
                      canExpand={info.row.getCanExpand()}
                      isExpanded={info.row.getIsExpanded()}
                      onToggle={() => info.row.getToggleExpandedHandler()()}
                      alignTopLevelLeaves
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-semibold text-foreground">
                          {item.categoryName}
                        </span>
                        <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                          {item.uncheckedCount < item.itemCount
                            ? `${item.uncheckedCount}/${item.itemCount} left`
                            : countLabel(item.itemCount, "item")}
                        </span>
                      </div>
                    </TreeNodeCell>
                  );
                }

                if (item.kind === "ingredient") {
                  const row = item.row;
                  const showInlineStatus =
                    row.status === "short" || row.status === "unconvertible";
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
                            aria-label={`Check ${needRowLabel(row.item)}`}
                            checked={row.isChecked}
                            onCheckedChange={() => onToggleCheck(row.key)}
                            className="shrink-0"
                          />
                        ) : null
                      }
                      trailing={
                        showInlineStatus ? (
                          <span
                            className={cn(
                              "shrink-0 text-2xs font-medium",
                              statusClass(row.status),
                            )}
                          >
                            {statusLabel(row.status)}
                          </span>
                        ) : null
                      }
                      childCount={
                        row.item.perMeal.length > 1
                          ? row.item.perMeal.length
                          : undefined
                      }
                    >
                      <div className="flex min-w-0 flex-col">
                        <div className="flex min-w-0 items-baseline gap-1.5">
                          {row.item.ingredientId ? (
                            <EntityRefLink
                              entity="ingredient"
                              id={row.item.ingredientId}
                              name={needRowLabel(row.item)}
                              bare
                              className={cn(
                                "min-w-0 truncate",
                                row.isChecked && "line-through",
                              )}
                            />
                          ) : (
                            <span
                              title={needRowLabel(row.item)}
                              className={cn(
                                "min-w-0 truncate",
                                row.isChecked && "line-through",
                              )}
                            >
                              {needRowLabel(row.item)}
                            </span>
                          )}
                        </div>
                        {!groupByCategory && row.item.categoryName ? (
                          <span className="truncate text-2xs text-muted-foreground">
                            {row.item.categoryName}
                          </span>
                        ) : null}
                      </div>
                    </TreeNodeCell>
                  );
                }

                if (item.kind === "stock") {
                  return (
                    <TreeNodeCell
                      depth={info.row.depth}
                      canExpand={false}
                      isExpanded={false}
                      onToggle={() => {}}
                    >
                      <StockProduct stock={item.stock} />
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
                    <span className="flex min-w-0 items-center gap-x-1.5 text-xs whitespace-nowrap">
                      <EntityRefLink
                        entity="meal"
                        id={c.mealId}
                        name={c.mealName}
                        qualifier={formatCalendarDay(c.date, "weekdayNumeric")}
                        bare
                        className="min-w-0 truncate text-muted-foreground"
                      />
                      <span className="text-muted-foreground">·</span>
                      <span className="flex min-w-0 items-center">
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
                          className="min-w-0 truncate font-medium"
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
                ? (item.row.item.shortfallUpper ?? item.row.shortfall)
                : null,
            {
              id: "buy",
              header: "Buy",
              size: 168,
              minSize: 148,
              meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                numeric: true,
              }),
              cell: ({ row: { original: item } }) => {
                if (item.kind === "category") return null;
                if (item.kind === "stock") {
                  const { incomparable } = stockNotes(
                    item.stock,
                    item.parent.item,
                    preference,
                  );
                  return incomparable ? (
                    <span
                      title={`${incomparable}: its unit does not convert to this need`}
                      className="block truncate text-2xs text-muted-foreground"
                    >
                      {incomparable}
                    </span>
                  ) : null;
                }
                if (item.kind === "contribution") {
                  return (
                    <UnmetQuantity
                      row={item.parent}
                      contribution={item.contribution}
                      preference={preference}
                      onToggleCheck={onToggleCheck}
                    />
                  );
                }
                const row = item.row;
                if (
                  row.item.membership === "buy" &&
                  row.item.quantityIssues.length === 0 &&
                  row.shortfall != null &&
                  (row.item.shortfallUpper ?? row.shortfall) > 0
                ) {
                  return (
                    <PackageBuyDisplay
                      shortfall={row.shortfall}
                      shortfallUpper={row.item.shortfallUpper}
                      optional={isOptionalPurchase(row.item)}
                      basisUnit={row.item.basisUnit}
                      presentation={row.item.presentation}
                      preference={preference}
                      className={cn(
                        "text-sm",
                        row.isChecked && "text-muted-foreground line-through",
                      )}
                    />
                  );
                }
                return (
                  <span
                    className={cn(
                      "font-mono text-xs tabular-nums",
                      shortClass(row),
                    )}
                  >
                    {shortText(row, preference)}
                  </span>
                );
              },
            },
          ),
        );

        add(
          helper.accessor(
            (item) => {
              if (item.kind === "category" || item.kind === "stock")
                return null;
              return item.kind === "ingredient"
                ? item.row.need
                : item.contribution.needValue;
            },
            {
              id: "need",
              header: "Need",
              size: 176,
              minSize: 160,
              meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                numeric: true,
              }),
              cell: ({ row: { original: item } }) => {
                if (item.kind === "category") return null;
                if (item.kind === "stock") {
                  const { held } = stockNotes(
                    item.stock,
                    item.parent.item,
                    preference,
                  );
                  return held ? (
                    <span
                      title={`${held} for another line of this list`}
                      className="block truncate text-2xs text-muted-foreground"
                    >
                      {held}
                    </span>
                  ) : null;
                }
                if (item.kind === "ingredient") {
                  const row = item.row;
                  if (
                    row.need != null &&
                    row.item.quantityIssues.length === 0
                  ) {
                    return (
                      <QuantityDisplay
                        value={row.need}
                        upperValue={row.item.needUpperValue}
                        basisUnit={row.item.basisUnit}
                        presentation={row.item.presentation}
                        preference={preference}
                        className="text-xs text-muted-foreground"
                      />
                    );
                  }
                  return (
                    <span className="text-xs text-warning-ink">
                      {needText(row, preference)}
                    </span>
                  );
                }
                const c = item.contribution;
                if (c.needValue != null) {
                  // Zest and juice come off one lime: say what this line adds
                  // when an earlier one already takes the rest.
                  const need = stockRangeText(
                    {
                      least: c.needValue,
                      most: c.needUpperValue ?? c.needValue,
                    },
                    item.parent.item,
                    preference,
                  );
                  const adds = c.allocation
                    ? stockRangeText(
                        c.allocation.demand,
                        item.parent.item,
                        preference,
                      )
                    : need;
                  return (
                    <span className="inline-flex flex-wrap items-baseline justify-end gap-x-1">
                      <QuantityDisplay
                        value={c.needValue}
                        upperValue={c.needUpperValue}
                        basisUnit={item.parent.item.basisUnit}
                        presentation={item.parent.item.presentation}
                        preference={preference}
                        className="text-xs text-muted-foreground"
                      />
                      {adds === need ? null : (
                        <span className="text-2xs text-muted-foreground">
                          adds {adds}
                        </span>
                      )}
                    </span>
                  );
                }
                return (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {c.amount == null
                      ? "Unspecified"
                      : formatDisplayQuantity(c.amount.value, c.amount.unit)}
                  </span>
                );
              },
            },
          ),
        );

        if (hasAnyRecordedStock) {
          add(
            helper.accessor(
              (item) =>
                item.kind === "ingredient" ? item.row.item.haveValue : null,
              {
                id: "have",
                header: "Have",
                size: 112,
                minSize: 80,
                meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                  numeric: true,
                }),
                cell: ({ row: { original: item } }) => {
                  if (item.kind === "category") return null;
                  if (item.kind !== "ingredient") {
                    const opening =
                      item.kind === "stock"
                        ? item.stock.quantities?.opening
                        : item.contribution.allocation?.opening;
                    return opening ? (
                      <StockQuantity
                        range={opening}
                        item={item.parent.item}
                        preference={preference}
                      />
                    ) : (
                      <NoneValue />
                    );
                  }
                  if (item.row.item.haveValue == null) return <NoneValue />;
                  return (
                    <QuantityDisplay
                      value={item.row.item.haveValue}
                      basisUnit={item.row.item.basisUnit}
                      presentation={item.row.item.presentation}
                      preference={preference}
                      showSecondary={false}
                      className="text-xs text-muted-foreground"
                    />
                  );
                },
              },
            ),
          );
        }

        if (hasAnyRecordedStock) {
          const turnOf = (item: ShoppingIngredientTreeRow) => {
            if (item.kind === "ingredient") return rowStockUse(item.row.item);
            if (item.kind === "stock") return item.stock.quantities;
            return item.kind === "contribution"
              ? item.contribution.allocation
              : null;
          };
          for (const [id, header] of [
            ["used", "Used"],
            ["left", "Left"],
          ] as const) {
            add(
              helper.accessor((item) => turnOf(item)?.[id].most ?? null, {
                id,
                header,
                size: 104,
                minSize: 80,
                meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                  numeric: true,
                }),
                cell: ({ row: { original: item } }) => {
                  if (item.kind === "category") return null;
                  const range = turnOf(item)?.[id];
                  return range ? (
                    <StockQuantity
                      range={range}
                      item={
                        item.kind === "ingredient"
                          ? item.row.item
                          : item.parent.item
                      }
                      preference={preference}
                    />
                  ) : (
                    <NoneValue />
                  );
                },
              }),
            );
          }
        }

        if (hasAnyCost) {
          add(
            helper.accessor(
              (item) => {
                if (item.kind === "category") {
                  const summary = computeDualCost(
                    shoppingCostInputs(item.rows),
                  );
                  return summary.checkoutUnknownCount === 0
                    ? summary.checkoutTotal
                    : null;
                }
                return item.kind === "ingredient"
                  ? item.row.item.checkoutCost
                  : null;
              },
              {
                id: "packCost",
                header: "Pack est.",
                size: 112,
                minSize: 96,
                meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                  numeric: true,
                  widthKind: "money",
                }),
                cell: ({ row: { original: item } }) => {
                  if (item.kind === "category") {
                    const summary = computeDualCost(
                      shoppingCostInputs(item.rows),
                    );
                    if (
                      summary.pricedCount === 0 ||
                      summary.checkoutUnknownCount > 0 ||
                      summary.checkoutTotal == null
                    ) {
                      return <NoneValue />;
                    }
                    return (
                      <CurrencyValue
                        value={summary.checkoutTotal}
                        className="text-xs font-medium"
                      />
                    );
                  }
                  if (item.kind !== "ingredient") return null;
                  const { checkoutCost } = item.row.item;
                  if (checkoutCost == null) return <NoneValue />;
                  return (
                    <CurrencyValue
                      value={checkoutCost}
                      className="text-xs font-medium"
                    />
                  );
                },
              },
            ),
          );
          add(
            helper.accessor(
              (item) => {
                if (item.kind === "category") {
                  const summary = computeDualCost(
                    shoppingCostInputs(item.rows),
                  );
                  return summary.pricedCount > 0 &&
                    summary.usedUnknownCount === 0
                    ? summary.usedTotal
                    : null;
                }
                return item.kind === "ingredient"
                  ? item.row.item.estimatedCost
                  : null;
              },
              {
                id: "usedCost",
                header: "Used est.",
                size: 112,
                minSize: 96,
                meta: attachCubbyColumnMeta<ShoppingIngredientTreeRow>({
                  numeric: true,
                  widthKind: "money",
                }),
                cell: ({ row: { original: item } }) => {
                  if (item.kind === "category") {
                    const summary = computeDualCost(
                      shoppingCostInputs(item.rows),
                    );
                    if (
                      summary.pricedCount === 0 ||
                      summary.usedUnknownCount > 0
                    ) {
                      return <NoneValue />;
                    }
                    return (
                      <CurrencyValue
                        value={summary.usedTotal}
                        className="text-xs text-muted-foreground"
                      />
                    );
                  }
                  if (item.kind !== "ingredient") return null;
                  const { estimatedCost } = item.row.item;
                  if (estimatedCost == null) return <NoneValue />;
                  return (
                    <CurrencyValue
                      value={estimatedCost}
                      className="text-xs text-muted-foreground"
                    />
                  );
                },
              },
            ),
          );
        }
      }),
    [
      decisionNodes,
      groupByCategory,
      hasAnyCost,
      hasAnyRecordedStock,
      isUpdatingDecisions,
      onToggleCheck,
      onUpdateDecisions,
      preference,
    ],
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
      preference,
      groupByCategory,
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
          : original.kind === "category"
            ? "bg-muted/35 font-medium"
            : undefined
      }
    />
  );
}
