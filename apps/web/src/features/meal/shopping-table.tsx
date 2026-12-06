import type { MealRecipeId } from "@cubby/schemas/identifiers";
import type { ShoppingListDecisionNode } from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { entityDetailLink } from "~/entity/entities";
import RTable from "~/entity/table/table";
import { formatCalendarDay } from "~/lib/date-format";
import { StaticTable } from "~/ui/data-table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-table/table-meta";
import { useLocalTable } from "~/ui/data-table/use-local-table";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Checkbox } from "~/ui/primitives/checkbox";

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
  toggleInSet,
  visibleContributions,
} from "./shopping-model";

const helper = createCubbyColumnHelper<ShoppingRow>();
const rowId = (row: ShoppingRow) => row.key;
const search = {
  text: (row: ShoppingRow) => row.item.name,
  placeholder: "Search ingredients",
};

function MealBreakdown({
  row,
  excluded,
  decisionNodes,
  onUpdateDecisions,
  isUpdatingDecisions = false,
}: {
  row: ShoppingRow;
  excluded: ReadonlySet<string>;
  decisionNodes?: readonly ShoppingListDecisionNode[];
  onUpdateDecisions?: (
    mealRecipeId: MealRecipeId,
    decisions: RecipeDecisions,
  ) => void;
  isUpdatingDecisions?: boolean;
}) {
  return (
    <StaticTable
      aria-label={`Meals needing ${row.item.name}`}
      rows={visibleContributions(row.item, excluded)}
      rowKey={(contribution) =>
        `${contribution.lineIndex}:${contribution.via.map((v) => v.recipeId).join("/")}`
      }
      columns={[
        {
          id: "meal",
          header: "Meal",
          cell: (c) => (
            <Link
              {...entityDetailLink("meal", c.mealId)}
              className="hover:underline"
            >
              {c.mealName || "Meal"} ·{" "}
              {formatCalendarDay(c.date, "weekdayNumeric")}
            </Link>
          ),
        },
        {
          id: "recipe",
          header: "Recipe",
          cell: (c) => {
            const via = c.via.at(-1);
            const subRecipeMatch =
              via && decisionNodes
                ? findSubRecipeDecisionNodesForContribution(c, decisionNodes)
                : null;
            const expandableNodes = subRecipeMatch?.nodes.filter(
              (node) => !node.excluded && node.subRecipeMode !== "on_hand",
            );
            return (
              <span className="inline-flex flex-wrap items-center gap-x-1 gap-y-0.5">
                <span>
                  {c.scale !== 1 ? `${c.scale}× ` : ""}
                  <Link
                    {...entityDetailLink("recipe", c.recipeId)}
                    className="hover:underline"
                  >
                    {c.recipeName}
                  </Link>
                </span>
                {via ? (
                  <span title={c.via.map((v) => v.name).join(" → ")}>
                    · via{" "}
                    <Link
                      {...entityDetailLink("recipe", via.recipeId)}
                      className="hover:underline"
                    >
                      {via.name}
                    </Link>
                  </span>
                ) : null}
                {onUpdateDecisions &&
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
                    className="ml-1 inline-flex items-center rounded-sm border border-border bg-background px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:border-positive/40 hover:bg-positive/10 hover:text-positive disabled:opacity-50"
                  >
                    Already made
                  </button>
                ) : null}
              </span>
            );
          },
        },
        {
          id: "need",
          header: "Need",
          headClassName: "text-right",
          cellClassName: "text-right",
          cell: (c) =>
            c.needValue == null
              ? c.amount == null
                ? "Unspecified"
                : formatAmount(c.amount.value, c.amount.unit)
              : formatAmount(c.needValue, row.item.basisUnit),
        },
      ]}
    />
  );
}

/** Shared interactive rows; checked shopping state stays separate from bulk selection. */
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
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Streamed rows arrive before their handlers attach.
  const hydrated = useHydrated();
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ShoppingRow>((add) => {
        add(
          helper.display({
            id: "check",
            header: "Checked",
            size: 60,
            meta: attachCubbyColumnMeta<ShoppingRow>({}),
            cell: ({ row: { original: row } }) =>
              row.item.membership === "buy" ? (
                <Checkbox
                  aria-label={`Check ${row.item.name}`}
                  checked={row.isChecked}
                  onCheckedChange={() => onToggleCheck(row.key)}
                />
              ) : null,
          }),
        );
        add(
          helper.accessor((row) => row.item.name, {
            id: "ingredient",
            header: "Ingredient",
            size: 320,
            meta: attachCubbyColumnMeta<ShoppingRow>({}),
            // The column fits its first rows, so a longer name later in the
            // list ends in an ellipsis (full name on hover) instead of being
            // cut off at the cell edge.
            cell: ({ row: { original: row } }) => (
              <span className="flex max-w-full min-w-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={!hydrated}
                  aria-label={`${expanded.has(row.key) ? "Collapse" : "Expand"} ${row.item.name}`}
                  aria-expanded={expanded.has(row.key)}
                  onClick={() =>
                    setExpanded((current) => toggleInSet(current, row.key))
                  }
                  className="flex min-h-8 shrink-0 items-center text-muted-foreground"
                >
                  {expanded.has(row.key) ? (
                    <CaretDownIcon className="size-3.5" />
                  ) : (
                    <CaretRightIcon className="size-3.5" />
                  )}
                </button>
                {row.item.ingredientId ? (
                  <Link
                    {...entityDetailLink("ingredient", row.item.ingredientId)}
                    title={row.item.name}
                    className={cn(
                      "min-w-0 truncate font-medium hover:underline",
                      row.isChecked && "line-through",
                    )}
                  >
                    {row.item.name}
                  </Link>
                ) : (
                  <span
                    title={row.item.name}
                    className={cn(
                      "min-w-0 truncate",
                      row.isChecked && "line-through",
                    )}
                  >
                    {row.item.name}
                  </span>
                )}
              </span>
            ),
          }),
        );
        add(
          helper.accessor(
            (row) =>
              row.item.membership === "usuallyOnHand"
                ? "Assumed available"
                : statusLabel(row.status),
            {
              id: "status",
              header: "Status",
              size: 160,
              meta: attachCubbyColumnMeta<ShoppingRow>({
                filterConfig: { placeholder: "Filter status" },
              }),
              cell: ({ row: { original: row }, getValue }) => (
                <span className={statusClass(row.status)}>{getValue()}</span>
              ),
            },
          ),
        );
        add(
          helper.accessor((row) => row.need, {
            id: "need",
            header: "Need",
            size: 110,
            meta: attachCubbyColumnMeta<ShoppingRow>({
              numeric: true,
            }),
            cell: ({ row }) => needText(row.original),
          }),
        );
        add(
          helper.accessor((row) => row.item.haveValue, {
            id: "have",
            header: "Have",
            size: 110,
            meta: attachCubbyColumnMeta<ShoppingRow>({
              numeric: true,
            }),
            cell: ({ row }) => haveText(row.original),
          }),
        );
        add(
          helper.accessor((row) => row.shortfall, {
            id: "short",
            header: "Short",
            size: 110,
            meta: attachCubbyColumnMeta<ShoppingRow>({
              numeric: true,
            }),
            cell: ({ row: { original: row } }) => (
              <span className={shortClass(row)}>{shortText(row)}</span>
            ),
          }),
        );
      }),
    [expanded, hydrated, onToggleCheck],
  );
  const table = useLocalTable({
    rows,
    columns,
    getRowId: rowId,
    search,
    rowContentVersion: expanded,
  });
  return (
    <RTable
      table={table}
      printable
      embedded
      ariaLabel="Shopping ingredients"
      withoutImages="Shopping needs are computed ingredient aggregates, including unresolved ingredient names."
      onRowClick={(row) =>
        setExpanded((current) => toggleInSet(current, row.id))
      }
      getRowClassName={(row) =>
        row.original.isChecked ? "opacity-60" : undefined
      }
      rowDetail={{
        openIds: expanded,
        render: (row) => (
          <MealBreakdown
            row={row.original}
            excluded={excluded}
            decisionNodes={decisionNodes}
            onUpdateDecisions={onUpdateDecisions}
            isUpdatingDecisions={isUpdatingDecisions}
          />
        ),
      }}
    />
  );
}
