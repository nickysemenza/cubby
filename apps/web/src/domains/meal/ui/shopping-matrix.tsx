import { needRowLabel, type StockRange } from "@cubby/schemas/availability";
import type { UnexpandedSubRecipe } from "@cubby/schemas/meal";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import { useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import type { UnitSystemPreference } from "~/lib/quantity-presentation";
import { CrossTabTable } from "~/ui/data-ink/cross-tab-table";
import type { CrossTabColumn } from "~/ui/data-ink/group-columns";
import { HEAT_CLASSES, heatBucket } from "~/ui/data-ink/heat-scale";
import { totalCell } from "~/ui/data-ink/matrix-chrome";
import {
  PackageBuyDisplay,
  QuantityDisplay,
} from "~/ui/data-ink/quantity-display";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Row } from "~/ui/surfaces/row";

import {
  haveText,
  needText,
  shortClass,
  shortText,
  statusClass,
  stockRangeText,
} from "./meal-format";
import {
  isOptionalPurchase,
  isPartlyStocked,
  type ShoppingLineColumn,
  type ShoppingMealGroup,
  type ShoppingRow,
  unmetAcross,
  visibleContributions,
} from "./shopping-model";

// Rows are ingredients, columns are planned (meal, recipe) lines, cells are
// that line's scaled contribution — the cross-meal sum the list view keeps
// behind a disclosure triangle. Need/(Have)/Buy stay pinned right.
//
// Fixed layout: the pinned columns' `right-*` offsets are absolute, so they
// only line up if every pinned column is exactly `pinned` wide. 128px = right-32,
// so offsets are 0 / 32 / 64 (or 0 / 32 when Have is hidden because nothing has
// recorded stock).
const LAYOUT = { rowHeader: 224, column: 108, pinned: 128 };

const PINNED_WITHOUT_HAVE = [
  {
    key: "need",
    label: "Need",
    stickyRight: "right-32",
    className: cn("whitespace-nowrap", totalCell),
  },
  {
    key: "short",
    label: "Buy",
    stickyRight: "right-0",
    className: "whitespace-nowrap",
  },
];

const PINNED_WITH_HAVE = [
  {
    key: "need",
    label: "Need",
    stickyRight: "right-64",
    className: cn("whitespace-nowrap", totalCell),
  },
  {
    key: "have",
    label: "Have",
    stickyRight: "right-32",
    className: "whitespace-nowrap text-muted-foreground",
  },
  {
    key: "short",
    label: "Buy",
    stickyRight: "right-0",
    className: "whitespace-nowrap",
  },
];

export function ShoppingMatrix({
  rows,
  columns,
  groups,
  unexpanded,
  excluded,
  preference = "auto",
  onToggleCheck,
}: {
  rows: ShoppingRow[];
  columns: ShoppingLineColumn[];
  groups: ShoppingMealGroup[];
  unexpanded: UnexpandedSubRecipe[];
  /**
   * Meals switched off. `columns` is already filtered by this, so the cell map
   * has to be too — otherwise a hidden contribution still counts toward the
   * row's max and its source count, and the shading rule below silently
   * disagrees with what's on screen.
   */
  excluded: ReadonlySet<string>;
  preference?: UnitSystemPreference;
  onToggleCheck: (key: string) => void;
}) {
  const hasAnyRecordedStock = useMemo(
    () => rows.some((r) => r.item.haveValue != null && r.item.haveValue > 0),
    [rows],
  );
  const pinnedColumns = hasAnyRecordedStock
    ? PINNED_WITH_HAVE
    : PINNED_WITHOUT_HAVE;
  const crossTabColumns = useMemo(
    (): CrossTabColumn<ShoppingLineColumn>[] =>
      columns.map((column) => ({
        key: column.key,
        data: column,
        groupKey: column.mealId,
      })),
    [columns],
  );

  const groupByMealId = useMemo(
    () => new Map(groups.map((g) => [g.mealId, g])),
    [groups],
  );

  /** Per row: cell values by column key, the row's own max, and provenance. */
  const cells = useMemo(() => {
    const byRow = new Map<
      string,
      {
        values: Map<string, number | null>;
        /** High ends, for the cells whose need is a range. */
        uppers: Map<string, number>;
        /** Sub-recipe chains the cell's value came through, if any. */
        via: Map<string, string[]>;
        /** What the line goes without, where stock covers only part of the row. */
        unmet: Map<string, StockRange>;
        max: number;
      }
    >();
    for (const row of rows) {
      const values = new Map<string, number | null>();
      const uppers = new Map<string, number>();
      const via = new Map<string, string[]>();
      let max = 0;
      for (const c of visibleContributions(row.item, excluded)) {
        const key = String(c.lineIndex);
        if (
          c.needValue != null &&
          (uppers.has(key) || c.needUpperValue != null)
        )
          uppers.set(
            key,
            (uppers.get(key) ?? values.get(key) ?? 0) +
              (c.needUpperValue ?? c.needValue),
          );
        values.set(
          key,
          c.needValue == null || (values.has(key) && values.get(key) == null)
            ? null
            : (values.get(key) ?? 0) + c.needValue,
        );
        if (c.via.length > 0) {
          const chain = c.via.map((v) => v.name).join(" → ");
          const seen = via.get(key);
          if (seen) {
            if (!seen.includes(chain)) seen.push(chain);
          } else via.set(key, [chain]);
        }
      }
      for (const v of values.values()) if (v != null && v > max) max = v;
      const unmet = new Map<string, StockRange>();
      if (row.item.membership === "buy" && isPartlyStocked(row.item)) {
        const contributions = visibleContributions(row.item, excluded);
        for (const key of values.keys()) {
          const short = unmetAcross(
            contributions.filter((c) => String(c.lineIndex) === key),
          );
          if (short && short.most > 0) unmet.set(key, short);
        }
      }
      byRow.set(row.key, { values, uppers, via, unmet, max });
    }
    return byRow;
  }, [rows, excluded]);

  /** Planned lines whose ingredients are incomplete, by column key. */
  const blockedByColumn = useMemo(() => {
    const byLine = new Map<string, string[]>();
    for (const u of unexpanded) {
      const key = String(u.lineIndex);
      const names = byLine.get(key);
      if (names) {
        if (!names.includes(u.name)) names.push(u.name);
      } else byLine.set(key, [u.name]);
    }
    return byLine;
  }, [unexpanded]);

  // An unknown shortfall isn't evidence you need to buy anything, so it isn't
  // counted here either.
  const shortCount = rows.filter((r) => (r.shortfall ?? 0) > 0).length;

  return (
    <div className="hidden overflow-hidden border border-[var(--border)] sm:block print:block">
      <CrossTabTable<ShoppingRow, ShoppingLineColumn>
        cornerLabel="Ingredient"
        surface="background"
        rowHover
        layout={LAYOUT}
        caption="Ingredients by planned recipe"
        columns={crossTabColumns}
        rows={rows.map((row) => ({ key: row.key, data: row }))}
        pinned={pinnedColumns}
        rowClassName={({ data: row }) => cn(row.isChecked && "opacity-60")}
        renderGroupHeader={(mealId, runColumns) => {
          const group = groupByMealId.get(mealId);
          const first = runColumns[0]?.data;
          return (
            <span className="tracking-normal normal-case">
              <EntityRefLink
                entity="meal"
                id={mealId}
                name={group?.label ?? "Meal"}
                bare
              />
              {first && (
                <span className="text-muted-foreground">
                  {" · "}
                  {formatCalendarDay(first.date, "weekdayNumeric")}
                </span>
              )}
            </span>
          );
        }}
        renderColumnHeader={({ key, data: column }) => {
          // The matrix is the only view where "which planned line is
          // incomplete" is a visible axis, so it localizes what the note above
          // can only state globally.
          const blocked = blockedByColumn.get(key);
          return (
            <>
              <EntityRefLink
                entity="recipe"
                id={column.recipeId}
                name={column.recipeName}
                bare
                className="truncate tracking-normal normal-case"
              />
              <Row justify="end" align="center" gap="tight">
                {column.scale !== 1 && (
                  <span className="text-2xs font-normal tracking-normal text-primary normal-case">
                    {column.scale}×
                  </span>
                )}
                {blocked && (
                  <span
                    title={`Missing ingredients from ${blocked.join(", ")}`}
                  >
                    <WarningIcon
                      aria-label={`Incomplete: ${blocked.join(", ")}`}
                      className="size-3 shrink-0 text-warning"
                    />
                  </span>
                )}
              </Row>
            </>
          );
        }}
        renderRowHeader={({ data: row }) => (
          <Row align="center" gap="snug">
            {row.item.membership === "buy" && (
              <Checkbox
                checked={row.isChecked}
                onCheckedChange={() => onToggleCheck(row.key)}
                className="shrink-0"
                aria-label={`Check ${needRowLabel(row.item)}`}
              />
            )}
            {row.item.ingredientId ? (
              <EntityRefLink
                entity="ingredient"
                id={row.item.ingredientId}
                name={needRowLabel(row.item)}
                bare
                className={cn("truncate", row.isChecked && "line-through")}
              />
            ) : (
              <span
                title={needRowLabel(row.item)}
                className={cn("truncate", row.isChecked && "line-through")}
              >
                {needRowLabel(row.item)}
              </span>
            )}
            <span
              className={cn(
                "shrink-0 text-2xs",
                row.item.membership === "usuallyOnHand"
                  ? "text-muted-foreground"
                  : statusClass(row.status),
              )}
              aria-hidden
            >
              ●
            </span>
          </Row>
        )}
        // Shading answers one question: when an ingredient is needed by several
        // planned lines, which ones drive it? So it's scaled against the row's
        // OWN max — every row is a different unit (500 g flour vs 2 eggs), and
        // a grid-wide scale would just paint whichever unit has the bigger
        // numbers, which is an artifact rather than information.
        //
        // Single-source rows get no fill at all. Against its own max a lone
        // cell is always the darkest bucket, so shading it says nothing while
        // drowning out the split rows that are the point.
        cellClassName={({ key }, column) => {
          const cell = cells.get(key);
          const value = cell?.values.get(column.key);
          if (value == null || !cell || cell.values.size < 2) return undefined;
          return HEAT_CLASSES[heatBucket(value, cell.max)];
        }}
        cellTitle={({ key }, column) => {
          const chains = cells.get(key)?.via.get(column.key);
          return chains?.length ? `via ${chains.join("; ")}` : undefined;
        }}
        renderCell={({ key, data: row }, column) => {
          const cell = cells.get(key);
          const value = cell?.values.get(column.key);
          if (value == null)
            return cell?.values.has(column.key) ? "Quantity unresolved" : null;
          const unmet = cell?.unmet.get(column.key);
          const quantity = (
            <QuantityDisplay
              value={value}
              upperValue={cell?.uppers.get(column.key)}
              basisUnit={row.item.basisUnit}
              presentation={row.item.presentation}
              preference={preference}
              showSecondary={false}
              className="text-xs"
            />
          );
          const display = unmet ? (
            <>
              {quantity}
              <span className="block text-2xs font-medium tabular-nums">
                {stockRangeText(unmet, row.item, preference)} short
              </span>
            </>
          ) : (
            quantity
          );
          // Marked when the value arrived entirely through a sub-recipe — the
          // chain itself is in the cell's title.
          return cell?.via.has(column.key) ? (
            <>
              <span className="text-muted-foreground" aria-hidden>
                ↳{" "}
              </span>
              {display}
            </>
          ) : (
            display
          );
        }}
        renderPinnedCell={({ data: row }, pinned) => {
          if (pinned.key === "need") {
            if (row.need != null && row.item.quantityIssues.length === 0) {
              return (
                <QuantityDisplay
                  value={row.need}
                  upperValue={row.item.needUpperValue}
                  basisUnit={row.item.basisUnit}
                  presentation={row.item.presentation}
                  preference={preference}
                  showSecondary={false}
                  className="text-xs"
                />
              );
            }
            return needText(row, preference);
          }
          if (pinned.key === "have") return haveText(row, preference);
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
                className="text-xs"
              />
            );
          }
          return (
            <span className={shortClass(row)}>
              {shortText(row, preference)}
            </span>
          );
        }}
        // Counts, not sums: adding grams down a column across flour, water and
        // salt is dimensionally meaningless.
        footer={[
          {
            key: "counts",
            label: countLabel(rows.length, "ingredient"),
            cell: (columnKey) => {
              const n = rows.filter((r) =>
                cells.get(r.key)?.values.has(columnKey),
              ).length;
              return n === 0 ? null : n;
            },
            pinnedCell: (pinnedKey) =>
              pinnedKey === "short" && shortCount > 0
                ? `${shortCount} short`
                : null,
          },
        ]}
      />
    </div>
  );
}
