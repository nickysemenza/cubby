import {
  AVAILABILITY_STATUS_LABELS,
  needRowLabel,
  type StockRange,
} from "@cubby/schemas/availability";
import type { UnexpandedSubRecipe } from "@cubby/schemas/meal";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import { useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import type { UnitSystemPreference } from "~/lib/quantity-presentation";
import { type HeatBucket, heatBucket } from "~/ui/data-ink/heat-scale";
import { totalCell } from "~/ui/data-ink/matrix-chrome";
import {
  RelationalMatrix,
  type RelationalMatrixColumn,
  type RelationalMatrixTrailingColumn,
} from "~/ui/data-ink/matrix/relational-matrix";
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
// Fixed layout: the trailing columns' `right-*` offsets are absolute, so they
// only line up if every trailing column is exactly `trailing` wide. 128px =
// right-32, so offsets are 0 / 32 / 64 (or 0 / 32 when Have is hidden because
// nothing has recorded stock).
const LAYOUT = { rowHeader: 224, column: 108, trailing: 128 };

/**
 * Softened cobalt heat ramp for split-ingredient rows so the largest source
 * stays legible without jarring 100%-saturated blocks.
 */
const SOFT_HEAT_CLASSES: Record<HeatBucket, string> = {
  0: "",
  1: "bg-chart-seq-1",
  2: "bg-chart-seq-1",
  3: "bg-chart-seq-2",
  4: "bg-chart-seq-2",
  5: "bg-chart-seq-3/75 text-foreground-strong",
};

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
  const matrixColumns = useMemo(
    (): RelationalMatrixColumn<ShoppingLineColumn>[] =>
      columns.map((column) => ({
        key: column.key,
        exportLabel: column.recipeName,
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
  // counted here either. Nor is a staple, whose Buy cell reads "Assumed".
  const shortCount = rows.filter(
    (r) => r.item.membership === "buy" && (r.shortfall ?? 0) > 0,
  ).length;

  const trailingColumns: RelationalMatrixTrailingColumn<ShoppingRow>[] = [
    {
      key: "need",
      header: "Need",
      align: "right",
      stickyRight: hasAnyRecordedStock ? "right-64" : "right-32",
      cellClassName: cn("whitespace-nowrap", totalCell),
      exportValue: ({ data: row }) => needText(row, preference),
      cell: ({ data: row }) => {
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
      },
    },
    ...(hasAnyRecordedStock
      ? [
          {
            key: "have",
            header: "Have",
            align: "right" as const,
            stickyRight: "right-32",
            cellClassName: "whitespace-nowrap text-muted-foreground",
            exportValue: ({ data: row }: { data: ShoppingRow }) =>
              haveText(row, preference),
            cell: ({ data: row }: { data: ShoppingRow }) =>
              haveText(row, preference),
          },
        ]
      : []),
    {
      key: "short",
      header: "Buy",
      align: "right",
      stickyRight: "right-0",
      cellClassName: "whitespace-nowrap",
      exportValue: ({ data: row }) => shortText(row, preference),
      cell: ({ data: row }) => {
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
          <span className={shortClass(row)}>{shortText(row, preference)}</span>
        );
      },
    },
  ];

  return (
    <div className="hidden overflow-hidden border border-border sm:block print:block">
      <RelationalMatrix<ShoppingRow, ShoppingLineColumn>
        cornerLabel="Ingredient"
        surface="background"
        rowIndent={false}
        columnHeaderLayout="horizontal"
        hideToolbar
        fixedLayout={LAYOUT}
        className="rounded-none border-0"
        caption="Ingredients by planned recipe"
        columns={matrixColumns}
        rows={rows.map((row) => ({
          id: row.key,
          depth: 0,
          hasChildren: false,
          childCount: 0,
          expanded: false,
          matched: true,
          data: row,
        }))}
        trailingColumns={trailingColumns}
        rowClassName={({ data: row }) => cn(row.isChecked && "opacity-60")}
        getRowExportLabel={({ data: row }) => needRowLabel(row.item)}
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
        renderRowHeader={({ data: row }) => {
          const statusLabel =
            row.item.membership === "usuallyOnHand"
              ? "Usually on hand"
              : AVAILABILITY_STATUS_LABELS[row.status];
          const showVisibleStatus =
            row.item.membership !== "usuallyOnHand" &&
            (row.status === "missing" || row.status === "short");
          return (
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
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-0.5 text-2xs",
                  row.item.membership === "usuallyOnHand"
                    ? "text-muted-foreground"
                    : statusClass(row.status),
                )}
                title={statusLabel}
              >
                <span aria-hidden="true">●</span>
                {showVisibleStatus ? (
                  <span className="font-medium">{statusLabel}</span>
                ) : (
                  <span className="sr-only">{statusLabel}</span>
                )}
              </span>
            </Row>
          );
        }}
        getCell={({ id, data: row }, column) => {
          const cell = cells.get(id);
          const value = cell?.values.get(column.key);
          if (value == null) {
            if (!cell?.values.has(column.key)) return null;
            return {
              content: "Quantity unresolved",
              exportText: "Quantity unresolved",
              tone: "muted",
            };
          }
          const unmet = cell?.unmet.get(column.key);
          const chains = cell?.via.get(column.key);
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
          // Shade multi-source rows against their own max; single-source rows
          // get no fill so split ingredients stand out cleanly.
          const heatClass =
            cell && cell.values.size >= 2
              ? SOFT_HEAT_CLASSES[heatBucket(value, cell.max)]
              : "";
          return {
            numericValue: value,
            className: heatClass,
            title: chains?.length ? `via ${chains.join("; ")}` : undefined,
            content: cell?.via.has(column.key) ? (
              <>
                <span className="text-muted-foreground" aria-hidden="true">
                  ↳{" "}
                </span>
                {display}
              </>
            ) : (
              display
            ),
          };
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
