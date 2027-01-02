import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { TIER1_NUTRIENTS, isNutrientKey } from "@cubby/schemas/usda-food";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatServingSize } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Picker } from "~/ui/forms/picker";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { showErrorToast } from "~/ui/primitives/error-details";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Stack } from "~/ui/surfaces/stack";

import {
  type RepairComparisonRow,
  type RepairPreviewProduct,
  type SharedUsdaGroup,
  buildSharedUsdaGroups,
  canHotkeyApproveRepair,
  highlightPackageUnitInTitle,
  parseNutritionSource,
  visibleProductComparisons,
} from "./nutrition-repair-model";

type BreakdownMode = "changes" | "all";

function CoverageMetricBadge({
  label,
  before,
  after,
  total,
}: {
  label: string;
  before: number;
  after: number;
  total: number;
}) {
  const changed = before !== after;
  return (
    <Badge
      variant={changed ? "positive" : "secondary"}
      className="tabular-nums"
    >
      {changed
        ? `${label}: ${formatCount(before)} → ${formatCount(after)} of ${formatCount(total)}`
        : `${label}: ${formatCount(after)}/${formatCount(total)}`}
    </Badge>
  );
}

function HighlightedTitleSnippet({
  title,
  pkg,
}: {
  title: string;
  pkg?: { value: number; unit: "oz" | "lb" | "g" | "kg" };
}) {
  const parts = pkg ? highlightPackageUnitInTitle(title, pkg) : null;
  if (!parts) {
    return (
      <span>
        “<ShortcodeProse>{title}</ShortcodeProse>”
      </span>
    );
  }
  return (
    <span>
      “<ShortcodeProse>{parts.before}</ShortcodeProse>
      <mark className="rounded-chip bg-warning-surface px-1 py-0.5 font-mono text-2xs font-semibold text-warning-ink">
        {parts.match}
      </mark>
      <ShortcodeProse>{parts.after}</ShortcodeProse>”
    </span>
  );
}

function ComparisonDeltaLine({ row }: { row: RepairComparisonRow }) {
  return (
    <div className="text-xs leading-snug tabular-nums">
      <span className="font-medium text-foreground-strong">{row.basis}:</span>{" "}
      {row.before === row.after ? (
        <span className="text-muted-foreground">{row.after}</span>
      ) : (
        <>
          <span className="text-muted-foreground">{row.before}</span>{" "}
          <span aria-hidden="true" className="text-muted-foreground">
            →
          </span>{" "}
          <span className="text-foreground">{row.after}</span>
        </>
      )}
    </div>
  );
}

function isRedundantSharedUsdaNote(
  part: string,
  sharedGroup: SharedUsdaGroup | undefined,
): boolean {
  if (!sharedGroup) return false;
  const lower = part.toLowerCase();
  if (lower === "usda generic reference" || lower === "confirm raw form") {
    return true;
  }
  if (
    sharedGroup.description &&
    lower === sharedGroup.description.toLowerCase()
  ) {
    return true;
  }
  return false;
}

interface ProductRowModel {
  product: RepairPreviewProduct;
  selected: boolean;
  sharedGroup: SharedUsdaGroup | undefined;
  allComparisons: RepairComparisonRow[];
  visibleChanges: RepairComparisonRow[];
}

function ProductSourceCell({ row }: { row: ProductRowModel }) {
  const { product: item, sharedGroup } = row;
  const { change } = item;
  const parsed = parseNutritionSource(change.source);
  const filteredNotes = parsed.otherParts.filter(
    (part) => !isRedundantSharedUsdaNote(part, sharedGroup),
  );
  const showGenericNote =
    row.selected &&
    Boolean(item.change.fdcId && item.genericReference) &&
    item.genericReference !== sharedGroup?.genericReference;

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="min-w-0">
        <EntityRefLink entity="product" id={item.id} name={item.name} />
      </div>
      {item.deliberateSelection ? (
        <div className="rounded border border-warning/30 bg-warning-surface px-2 py-1 text-xs text-warning-ink">
          Check the variant and serving against the package before selecting
          this match.
        </div>
      ) : null}
      {showGenericNote ? (
        <p className="text-xs text-muted-foreground">
          New products matching {item.genericReference} will also use this
          reference when they have no label, barcode or USDA link.
        </p>
      ) : null}
      {parsed.quotedTitle ? (
        <div className="text-xs break-words text-muted-foreground">
          From title:{" "}
          <HighlightedTitleSnippet
            title={parsed.quotedTitle}
            pkg={change.packageAmount}
          />
          {parsed.verifyNetWeight ? " · Verify single-package net weight." : ""}
        </div>
      ) : null}
      {filteredNotes.length > 0 ? (
        <div className="text-xs break-words text-muted-foreground">
          <ShortcodeProse>{filteredNotes.join(" · ")}</ShortcodeProse>
        </div>
      ) : null}
      {change.label?.source?.startsWith("Package label ") &&
      change.label.source !== change.source ? (
        <div className="text-xs break-words text-muted-foreground">
          <ShortcodeProse>{change.label.source}</ShortcodeProse>
        </div>
      ) : null}
    </div>
  );
}

function ProposedChangeCell({ row }: { row: ProductRowModel }) {
  const { product: item, sharedGroup } = row;
  const { change } = item;
  const usdaLabel = item.fdcDescription ?? item.genericReference;

  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs tabular-nums">
      {change.packageAmount ? (
        <div className="flex flex-wrap items-baseline gap-1.5">
          <span className="font-medium text-foreground-strong">
            Package weight
          </span>
          <span className="text-muted-foreground">Unknown</span>
          <span aria-hidden="true" className="text-muted-foreground">
            →
          </span>
          <span className="font-mono font-semibold text-foreground-strong">
            {change.packageAmount.value} {change.packageAmount.unit}
          </span>
        </div>
      ) : null}
      {change.label || change.servingGrams ? (
        <div className="flex flex-wrap items-baseline gap-1.5">
          <span className="font-medium text-foreground-strong">1 serving</span>
          <span aria-hidden="true" className="text-muted-foreground">
            →
          </span>
          <span className="font-mono font-semibold text-foreground-strong">
            {change.label
              ? formatServingSize(change.label.servingGrams)
              : change.servingGrams && formatServingSize(change.servingGrams)}
          </span>
        </div>
      ) : null}
      {change.fdcId ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {sharedGroup ? (
            <Badge variant="info" size="sm">
              Shared USDA FDC {change.fdcId}
            </Badge>
          ) : (
            <>
              <span className="font-medium text-foreground-strong">
                USDA link
              </span>
              <a
                className="inline-flex items-center gap-1 font-mono text-link underline"
                href={`https://fdc.nal.usda.gov/food-details/${change.fdcId}/nutrients`}
                target="_blank"
                rel="noreferrer"
              >
                FDC {change.fdcId}
                <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
                <span className="sr-only"> (opens in new tab)</span>
              </a>
              {usdaLabel ? (
                <span className="text-muted-foreground">· {usdaLabel}</span>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {change.label ? (
        <Disclosure summary="Label nutrients per serving">
          {Object.entries(change.label.nutrients).map(([key, value]) =>
            isNutrientKey(key) ? (
              <div key={key}>
                {TIER1_NUTRIENTS[key].displayName} · {value}{" "}
                {TIER1_NUTRIENTS[key].unit.toLowerCase().replace("ug", "µg")}
              </div>
            ) : null,
          )}
        </Disclosure>
      ) : null}
    </div>
  );
}

function NutritionImpactCell({
  row,
  showAll,
  isUpdating,
}: {
  row: ProductRowModel;
  showAll: boolean;
  isUpdating: boolean;
}) {
  if (!row.selected) {
    return (
      <span className="text-xs text-muted-foreground">
        Excluded from approval
      </span>
    );
  }
  if (isUpdating) {
    return <span className="text-xs text-muted-foreground">Updating…</span>;
  }
  const displayRows = showAll ? row.allComparisons : row.visibleChanges;
  if (displayRows.length === 0) {
    return (
      <span className="text-xs text-muted-foreground">
        {row.sharedGroup && row.sharedGroup.sharedComparisons.length > 0
          ? "Matches shared USDA link"
          : "No displayed nutrition changes"}
      </span>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {displayRows.map((comparison) => (
        <ComparisonDeltaLine key={comparison.basis} row={comparison} />
      ))}
    </div>
  );
}

export function NutritionRepair({
  questionId,
  onDone,
  renderSecondaryActions,
  canHotkeyApprove = false,
  approveRef,
  answered = false,
  disabled = false,
}: {
  questionId: string;
  onDone: () => void;
  renderSecondaryActions?: (saving: boolean) => ReactNode;
  canHotkeyApprove?: boolean;
  approveRef?: RefObject<(() => void) | null>;
  answered?: boolean;
  disabled?: boolean;
}) {
  const [selected, setSelected] = useState<ProductShortcode[]>();
  const [mode, setMode] = useState<BreakdownMode>("changes");
  const read = useQuery({
    ...product.nutritionRepairPreview.queryOptions({ questionId, selected }),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const save = useMutation(product.approveNutritionRepair.mutationOptions());

  const data = read.data;
  const products = data?.products;
  const bulkSelectableIds = useMemo(
    () =>
      products
        ?.filter((product) => !product.deliberateSelection)
        .map((product) => product.id) ?? [],
    [products],
  );
  const chosen = useMemo(() => {
    if (selected === undefined) return bulkSelectableIds;
    if (!products) return [];
    const validIds = new Set(products.map((product) => product.id));
    return selected.filter((id) => validIds.has(id));
  }, [bulkSelectableIds, products, selected]);
  const chosenSet = useMemo(() => new Set(chosen), [chosen]);
  const busy =
    disabled || read.isFetching || read.isPlaceholderData || save.isPending;

  const hotkeyActive = canHotkeyApproveRepair({
    canHotkey: canHotkeyApprove && !answered,
    busy,
    isError: read.isError,
    data,
    chosenCount: chosen.length,
  });

  const submitApprove = useCallback(() => {
    if (!data || busy || chosen.length === 0) return;
    save.mutate(
      { questionId, selected: chosen, revision: data.revision },
      {
        onSuccess: () => {
          toast.success("Package details saved.");
          onDone();
        },
        onError: (error) => {
          showErrorToast(error, "Couldn’t save these changes");
          void read.refetch();
        },
      },
    );
  }, [busy, chosen, data, onDone, questionId, read, save]);

  useEffect(() => {
    if (!approveRef) return;
    approveRef.current = hotkeyActive ? submitApprove : null;
    return () => {
      approveRef.current = null;
    };
  }, [approveRef, hotkeyActive, submitApprove]);

  const sharedUsdaGroups = useMemo(
    () =>
      data
        ? buildSharedUsdaGroups(data.products, data.comparisons, chosenSet)
        : [],
    [chosenSet, data],
  );
  const sharedByFdc = useMemo(
    () => new Map(sharedUsdaGroups.map((group) => [group.fdcId, group])),
    [sharedUsdaGroups],
  );

  const rows: ProductRowModel[] = useMemo(() => {
    if (!data) return [];
    return data.products.map((item) => {
      const isSelected = chosenSet.has(item.id);
      const sharedGroup =
        item.change.fdcId != null
          ? sharedByFdc.get(item.change.fdcId)
          : undefined;
      const allComparisons = data.comparisons.filter(
        (c) => c.productId === item.id,
      );
      return {
        product: item,
        selected: isSelected,
        sharedGroup,
        allComparisons,
        visibleChanges: visibleProductComparisons(allComparisons, sharedGroup),
      };
    });
  }, [chosenSet, data, sharedByFdc]);

  const hasHiddenRows = rows.some(
    (row) => row.visibleChanges.length < row.allComparisons.length,
  );
  const anyVisibleNutritionChange = rows.some(
    (r) => r.selected && r.visibleChanges.length > 0,
  );
  const showAll = mode === "all";
  const showImpactColumn = showAll || anyVisibleNutritionChange;

  const toggleProduct = useCallback(
    (id: ProductShortcode, include: boolean) => {
      setSelected(
        include
          ? chosen.includes(id)
            ? chosen
            : [...chosen, id]
          : chosen.filter((v) => v !== id),
      );
    },
    [chosen],
  );

  const renderInclusion = useCallback(
    (row: ProductRowModel) => (
      <div className="pt-0.5">
        <Checkbox
          aria-label={`Include ${row.product.name}`}
          checked={row.selected}
          disabled={busy}
          onCheckedChange={(include) =>
            toggleProduct(row.product.id, Boolean(include))
          }
        />
      </div>
    ),
    [busy, toggleProduct],
  );

  const columns: StaticTableColumn<ProductRowModel>[] = useMemo(() => {
    const cols: StaticTableColumn<ProductRowModel>[] = [
      {
        id: "include",
        header: "",
        headClassName: "w-9 px-2.5",
        cellClassName: "w-9 px-2.5 align-top",
        cell: renderInclusion,
      },
      {
        id: "product",
        header: "Product & source",
        cellClassName: "whitespace-normal break-words align-top",
        cell: (row) => <ProductSourceCell row={row} />,
      },
      {
        id: "change",
        header: "Proposed change",
        cellClassName: "whitespace-normal break-words align-top",
        cell: (row) => <ProposedChangeCell row={row} />,
      },
    ];
    if (showImpactColumn) {
      cols.push({
        id: "impact",
        header: "Nutrition impact",
        cellClassName: "whitespace-normal break-words align-top",
        cell: (row) => (
          <NutritionImpactCell
            row={row}
            showAll={showAll}
            isUpdating={read.isPlaceholderData}
          />
        ),
      });
    }
    return cols;
  }, [read.isPlaceholderData, renderInclusion, showAll, showImpactColumn]);

  const approveLabel = save.isPending
    ? "Saving…"
    : data && data.products.length === 1 && chosen.length === 1
      ? "Approve change"
      : `Approve selected (${chosen.length})`;

  const footer = answered ? null : (
    <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-hairline-soft pt-3 pointer-coarse:gap-3">
      <Button
        size="sm"
        variant="default"
        disabled={busy || !data || read.isError || chosen.length === 0}
        aria-keyshortcuts={hotkeyActive ? "A" : undefined}
        onClick={submitApprove}
      >
        {hotkeyActive ? (
          <Kbd className="border-primary-foreground/35 bg-primary-hover text-primary-foreground">
            A
          </Kbd>
        ) : null}
        {approveLabel}
      </Button>
      {renderSecondaryActions?.(save.isPending)}
    </div>
  );

  if (read.isError) {
    return (
      <Stack gap="sm" className="text-sm">
        <InlineLoadFailure
          title="nutrition repair proposal"
          error={read.error}
          isRetrying={read.isFetching}
          onRetry={() => void read.refetch()}
          live="alert"
        />
        {footer}
      </Stack>
    );
  }

  if (!data) {
    return (
      <Stack gap="sm" className="text-sm">
        <LoadingLine label="Checking package details…" />
        {footer}
      </Stack>
    );
  }

  const { before, after } = data.coverage;
  const multiProduct = data.products.length > 1;
  const allBulkSelected =
    bulkSelectableIds.length > 0 &&
    bulkSelectableIds.every((id) => chosenSet.has(id));

  return (
    <Stack gap="sm" className="text-sm">
      <div
        aria-live="polite"
        className="flex flex-wrap items-center gap-1.5 text-xs"
      >
        <Badge variant="secondary" className="tabular-nums">
          {formatCount(after.total)} linked{" "}
          {after.total === 1 ? "product" : "products"}
        </Badge>
        <CoverageMetricBadge
          label="Weights"
          before={before.weights}
          after={after.weights}
          total={after.total}
        />
        <CoverageMetricBadge
          label="Calories"
          before={before.calories}
          after={after.calories}
          total={after.total}
        />
        <CoverageMetricBadge
          label="Servings"
          before={before.servings}
          after={after.servings}
          total={after.total}
        />
        {read.isPlaceholderData ? (
          <span className="text-muted-foreground">Updating coverage…</span>
        ) : null}
      </div>
      {after.calories === 1 && after.total > 1 ? (
        <p className="text-xs text-muted-foreground">
          One product supplies the calorie estimate for this ingredient.
        </p>
      ) : null}

      {sharedUsdaGroups.map((group) => (
        <div
          key={group.fdcId}
          className="flex flex-col gap-1.5 rounded-well border border-hairline-soft bg-well/50 px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Badge variant="info" size="sm">
              Shared USDA link
            </Badge>
            <a
              className="inline-flex items-center gap-1 font-mono font-medium text-link underline"
              href={`https://fdc.nal.usda.gov/food-details/${group.fdcId}/nutrients`}
              target="_blank"
              rel="noreferrer"
            >
              FDC {group.fdcId}
              <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
              <span className="sr-only"> (opens in new tab)</span>
            </a>
            {group.description ? (
              <span className="font-medium text-foreground-strong">
                {group.description}
              </span>
            ) : null}
            <span className="text-muted-foreground tabular-nums">
              ({formatCount(group.selectedCount)} of{" "}
              {formatCount(group.productCount)} selected)
            </span>
            {group.confirmRawForm ? (
              <Badge variant="secondary" size="sm">
                Confirm raw form
              </Badge>
            ) : null}
          </div>
          {group.sharedComparisons.length > 0 ? (
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {group.sharedComparisons.map((row) => (
                <ComparisonDeltaLine key={row.basis} row={row} />
              ))}
            </div>
          ) : null}
          {group.genericReference ? (
            <p className="text-muted-foreground">
              New products matching {group.genericReference} will also use this
              reference when they have no label, barcode or USDA link.
            </p>
          ) : null}
        </div>
      ))}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground tabular-nums">
          <span>
            {multiProduct
              ? `${formatCount(chosen.length)} of ${formatCount(data.products.length)} selected`
              : "1 proposed change"}
          </span>
          {multiProduct ? (
            <div className="flex items-center gap-1">
              {bulkSelectableIds.length > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy || allBulkSelected}
                  onClick={() =>
                    setSelected([...new Set([...chosen, ...bulkSelectableIds])])
                  }
                >
                  Select all
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                disabled={busy || chosen.length === 0}
                onClick={() => setSelected([])}
              >
                Clear
              </Button>
            </div>
          ) : null}
        </div>
        {hasHiddenRows ? (
          <Picker
            mode="segmented"
            compact
            label="Nutrition breakdown detail"
            value={mode}
            onValueChange={(next) => {
              if (next === "changes" || next === "all") setMode(next);
            }}
            options={[
              { value: "changes", label: "Changes" },
              {
                value: "all",
                label: "All rows",
                hint: formatCount(
                  rows.reduce((sum, r) => sum + r.allComparisons.length, 0),
                ),
              },
            ]}
          />
        ) : null}
      </div>

      <Panel tone="default" flush className="hidden overflow-x-auto md:block">
        <StaticTable
          columns={columns}
          rows={rows}
          rowKey={(row) => row.product.id}
          headClassName="bg-well/45 px-2.5 py-2 text-xs font-medium text-muted-foreground"
          cellClassName="px-2.5 py-2"
          rowClassName={(row) => cn(!row.selected && "bg-well/40")}
        />
      </Panel>

      <Panel
        tone="default"
        flush
        data-testid="nutrition-repair-mobile"
        className="flex flex-col divide-y divide-hairline-soft md:hidden"
      >
        {rows.map((row) => (
          <div
            key={row.product.id}
            className={cn(
              "flex items-start gap-2.5 px-3 py-2.5",
              !row.selected && "bg-well/40",
            )}
          >
            {renderInclusion(row)}
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <ProductSourceCell row={row} />
                {!row.selected ? (
                  <Badge variant="outline" size="xs">
                    Excluded
                  </Badge>
                ) : null}
              </div>
              <div className="rounded-well bg-well/60 px-2.5 py-1.5">
                <ProposedChangeCell row={row} />
              </div>
              {showImpactColumn ? (
                <NutritionImpactCell
                  row={row}
                  showAll={showAll}
                  isUpdating={read.isPlaceholderData}
                />
              ) : null}
            </div>
          </div>
        ))}
      </Panel>

      {data.recipes.length || data.portions.length ? (
        <Disclosure summary="Recipes and recent portions that may change">
          <p className="text-xs text-muted-foreground">
            A sample of direct recipes and recent portions. Saved substitutions
            may exclude this ingredient.
          </p>
          {data.recipes.map((r) => (
            <div key={r.id}>
              <EntityRefLink entity="recipe" id={r.id} name={r.name} />{" "}
              {r.amount}
            </div>
          ))}
          {data.portions.map((r) => (
            <div key={r.id}>
              {formatCalendarDay(r.date, "dateShort")}{" "}
              <EntityRefLink entity="meal" id={r.mealId} /> · {r.name}
            </div>
          ))}
        </Disclosure>
      ) : null}

      <p className="text-xs text-muted-foreground">
        Approval refreshes past calculations. Unchecked products will stay
        unchanged and leave this review.
      </p>

      {footer}
    </Stack>
  );
}
