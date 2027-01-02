import type {
  PlotShipmentRow,
  PlotShipmentRowsOutput,
  PlotUnit,
  ShipmentTimingExclusionReason,
} from "@cubby/schemas/plot";
import { humanize } from "@cubby/schemas/values/text-case";
import { defaultParseSearch, Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";

import {
  formatHumanDateRange,
  formatPlotValue,
} from "~/domains/plot/ui/plot-format";
import { PlotSeriesRoleBadge } from "~/domains/plot/ui/plot-legend";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatPercent } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import {
  RangePillCell,
  RangePillScaleHeader,
} from "~/ui/data-ink/range-pill-cell";
import { EChartRangePill } from "~/ui/data-ink/spark-echarts";
import { Picker } from "~/ui/forms/picker";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { NoneValue } from "~/ui/primitives/none-value";
import { Skeleton } from "~/ui/primitives/skeleton";
import { SortableHead } from "~/ui/primitives/sortable-head";
import {
  // oxlint-disable-next-line cubby/no-raw-table-primitive -- keyboard-navigable carrier rows and sortable shipment headers
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  describeCarrierTiming,
  entityInitials,
  formatExclusionReason,
  isNamedCarrierKey,
  isOtherCarrierKey,
  isUnknownCarrierKey,
  type RankedCarrierRow,
  type ShipmentTimingInclusion,
  type ShipmentTimingSortBy,
  type ShipmentTimingSortDir,
  type ShipmentTimingViewSpec,
} from "./shipment-timing-model";

/**
 * Carrier or merchant identity mark for shipment timing rows: shares
 * `EntityIdentityMark` image and fallback treatment without per-row entity fetches,
 * preserving unresolved, other, and multiple-merchant states.
 */
function ShipmentPartyMark({
  name,
  logoUrl,
  kind,
}: {
  name: string;
  logoUrl?: string | null;
  kind: "named" | "other" | "unresolved" | "multiple";
}) {
  if (kind === "unresolved") {
    return (
      <EntityIdentityMark
        entity="vendor"
        name={name}
        size="inline"
        displayImage={null}
        fallback={
          <span className="inline-flex size-full items-center justify-center rounded-chip bg-fill-2 text-muted-foreground">
            <UnknownIcon className="size-3" />
          </span>
        }
      />
    );
  }
  if (kind === "other" || kind === "multiple") {
    return (
      <EntityIdentityMark
        entity="shipment"
        name={name}
        size="inline"
        displayImage={null}
        fallback={
          <span className="inline-flex size-full items-center justify-center rounded-chip bg-fill-2 text-muted-foreground">
            <ShipmentIcon className="size-3" />
          </span>
        }
      />
    );
  }
  return (
    <EntityIdentityMark
      entity="vendor"
      name={name}
      size="inline"
      displayImage={logoUrl ? { url: logoUrl } : null}
      preview={false}
      fallback={
        <span className="inline-flex size-full items-center justify-center rounded-chip bg-fill-2 font-mono text-2xs font-semibold text-foreground-secondary">
          {entityInitials(name)}
        </span>
      }
    />
  );
}

/** Shared-scale p50–p90 timing pill with full accessible text label. */
function TimingRangePill({
  p50,
  p90,
  scale,
  unit,
  ariaLabel,
  color,
}: {
  p50: number | null;
  p90: number | null;
  scale: number;
  unit: Extract<PlotUnit, "days" | "hours">;
  ariaLabel: string;
  color?: string;
}) {
  if (p50 === null || p90 === null || scale <= 0) return null;
  return (
    <EChartRangePill
      min={0}
      max={scale}
      low={p50}
      high={p90}
      p50={p50}
      width={112}
      height={16}
      color={color}
      label={`${ariaLabel} (${formatPlotValue(p50, unit)} median, ${formatPlotValue(p90, unit)} p90)`}
    />
  );
}

const DEFAULT_VISIBLE_NAMED_CARRIERS = 8;

interface CarrierBreakdownTableProps {
  rows: readonly RankedCarrierRow[];
  timingSpec: ShipmentTimingViewSpec;
  timingScale: number;
  highlightedCarrier: string | null;
  carrierLogosByKey?: ReadonlyMap<string, string | null>;
  activityDateRange?: { from: string; to: string };
  deliveryDateRange?: { from: string; to: string };
  hasIncompatibleOther?: boolean;
  unfilteredLabel?: string | null;
  isUpdating?: boolean;
  onSelectCarrier: (row: RankedCarrierRow) => void;
  onClearHighlight: () => void;
  onInspectCarrier?: (row: RankedCarrierRow) => void;
}

function CarrierBreakdownLabelCell({
  row,
  logoUrl,
  markKind,
  isHighlighted,
  onSelectCarrier,
  onInspectCarrier,
}: {
  row: RankedCarrierRow;
  logoUrl: string | null;
  markKind: "named" | "other" | "unresolved";
  isHighlighted: boolean;
  onSelectCarrier: (row: RankedCarrierRow) => void;
  onInspectCarrier?: (row: RankedCarrierRow) => void;
}) {
  const isNamed = row.role === "named" && isNamedCarrierKey(row.key);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <ChartSwatch color={row.color} />
      <ShipmentPartyMark name={row.label} logoUrl={logoUrl} kind={markKind} />
      {isNamed ? (
        <span
          title={row.label}
          className="min-w-0 truncate font-medium text-foreground-strong"
        >
          <EntityRefLink entity="vendor" id={row.key} name={row.label} bare />
        </span>
      ) : (
        <button
          type="button"
          aria-pressed={isHighlighted}
          title={row.label}
          onClick={() => onSelectCarrier(row)}
          className="min-w-0 truncate rounded-xs text-left font-medium text-foreground-strong hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
        >
          {row.label}
        </button>
      )}
      <PlotSeriesRoleBadge series={{ role: row.role }} />
      {isNamed ? (
        <Button
          type="button"
          size="xs"
          variant={isHighlighted ? "secondary" : "ghost"}
          aria-pressed={isHighlighted}
          aria-label={`Highlight ${row.label}`}
          className="sr-only focus:not-sr-only"
          onClick={(e) => {
            e.stopPropagation();
            onSelectCarrier(row);
          }}
        >
          {isHighlighted ? "Highlighted" : "Highlight"}
        </Button>
      ) : null}
      {onInspectCarrier && row.volumeSeries ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="ms-auto inline-flex shrink-0 text-muted-foreground"
          onClick={(e) => {
            e.stopPropagation();
            onInspectCarrier(row);
          }}
        >
          Inspect
        </Button>
      ) : null}
    </div>
  );
}

function ShipmentTableHeaderControls({
  rowsData,
  exclusionFilter,
  inclusion,
  onInclusionChange,
  listHref,
  pivotHref,
}: {
  rowsData: PlotShipmentRowsOutput | null | undefined;
  exclusionFilter: ShipmentTimingExclusionReason | null;
  inclusion: ShipmentTimingInclusion;
  onInclusionChange: (next: ShipmentTimingInclusion) => void;
  listHref: string;
  pivotHref: string;
}) {
  const inclusionSpecs: ReadonlyArray<
    readonly [ShipmentTimingInclusion, string, number | undefined]
  > = [
    ["all", "All", rowsData?.totalCohort],
    ["eligible", "Measured", rowsData?.eligibleCount],
    ["excluded", "Excluded", rowsData?.excludedCount],
  ];
  const inclusionOptions = inclusionSpecs.map(([id, text, count]) => ({
    value: id,
    label: count === undefined ? text : `${text} (${formatCount(count)})`,
  }));
  const value = exclusionFilter ? "excluded" : inclusion;
  const handleValueChange = (v: string | null) => {
    if (v) onInclusionChange(v as ShipmentTimingInclusion);
  };
  const listUrl = new URL(listHref, "http://local");
  const pivotUrl = new URL(pivotHref, "http://local");

  return (
    <Row gap="xs" align="center" className="max-w-full flex-wrap">
      <div className="sm:hidden">
        <Picker
          mode="choose"
          compact
          label="Row inclusion"
          value={value}
          onValueChange={handleValueChange}
          options={inclusionOptions}
        />
      </div>
      <div className="hidden sm:block">
        <Picker
          mode="segmented"
          compact
          label="Row inclusion"
          value={value}
          onValueChange={handleValueChange}
          options={inclusionOptions}
        />
      </div>
      <Link
        to={listUrl.pathname as "/shipments"}
        search={defaultParseSearch(listUrl.search) as never}
        title="Opens the Shipment list filtered by activity date"
        className={cn(
          buttonVariants({ size: "sm", variant: "outline" }),
          "gap-1.5",
        )}
      >
        Open list
        <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
      </Link>
      <Link
        to={pivotUrl.pathname as "/shipments"}
        search={defaultParseSearch(pivotUrl.search) as never}
        title="Opens the Shipment pivot filtered by activity date"
        className={cn(
          buttonVariants({ size: "sm", variant: "ghost" }),
          "gap-1.5",
        )}
      >
        Open pivot
        <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
      </Link>
    </Row>
  );
}

/**
 * Ranked carrier breakdown table combining activity-date volume/share/change
 * and delivery-date sample-backed timing on one shared scale. Preserves Other
 * and Unassigned separately and never displays unavailable volume as zero.
 */
export function CarrierBreakdownTable({
  rows,
  timingSpec,
  timingScale,
  highlightedCarrier,
  carrierLogosByKey,
  activityDateRange,
  deliveryDateRange,
  hasIncompatibleOther = false,
  unfilteredLabel,
  isUpdating = false,
  onSelectCarrier,
  onClearHighlight,
  onInspectCarrier,
}: CarrierBreakdownTableProps) {
  const [showAllNamed, setShowAllNamed] = useState(false);

  if (rows.length === 0) return null;

  const namedRows = rows.filter((r) => r.role === "named");
  const tailRows = rows.filter((r) => r.role !== "named");
  const hasOverflowNamed = namedRows.length > DEFAULT_VISIBLE_NAMED_CARRIERS;
  const visibleNamedRows =
    showAllNamed || !hasOverflowNamed
      ? namedRows
      : (() => {
          const top = namedRows.slice(0, DEFAULT_VISIBLE_NAMED_CARRIERS);
          if (
            highlightedCarrier &&
            !top.some((r) => r.key === highlightedCarrier)
          ) {
            const selected = namedRows.find(
              (r) => r.key === highlightedCarrier,
            );
            if (selected) return [...top, selected];
          }
          return top;
        })();
  const visibleRows = [...visibleNamedRows, ...tailRows];

  const activityRangeText = activityDateRange
    ? formatHumanDateRange(activityDateRange.from, activityDateRange.to)
    : null;
  const deliveryRangeText = deliveryDateRange
    ? formatHumanDateRange(deliveryDateRange.from, deliveryDateRange.to)
    : null;

  return (
    <Panel
      tone="default"
      flush
      aria-busy={isUpdating || undefined}
      className={cn(
        "overflow-hidden transition-opacity",
        isUpdating && "opacity-75",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline-soft px-4 py-3">
        <div>
          <Row gap="xs" align="center" className="flex-wrap">
            <h3 className="text-sm font-semibold text-foreground-strong">
              Carrier breakdown
            </h3>
            {unfilteredLabel ? (
              <Badge variant="outline" size="xs">
                {unfilteredLabel}
              </Badge>
            ) : null}
            {isUpdating ? (
              <Badge variant="secondary" size="xs">
                Updating…
              </Badge>
            ) : null}
          </Row>
          <p className="text-xs text-muted-foreground">
            Activity volume
            {activityRangeText ? ` (${activityRangeText})` : " (activity date)"}
            , share, and prior-period change alongside{" "}
            {timingSpec.shortLabel.toLowerCase()}
            {deliveryRangeText
              ? ` (${deliveryRangeText})`
              : " (delivery date)"}{" "}
            in {timingSpec.unit} on one shared scale. Select a row to highlight
            without changing totals.
            {hasIncompatibleOther
              ? " Other rows are shown separately by cohort because activity and delivery folded different carriers."
              : ""}
          </p>
        </div>
        <Row gap="xs" align="center">
          {hasOverflowNamed ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setShowAllNamed((prev) => !prev)}
            >
              {showAllNamed
                ? `Show top ${DEFAULT_VISIBLE_NAMED_CARRIERS}`
                : `Show all ${formatCount(namedRows.length)} carriers`}
            </Button>
          ) : null}
          {highlightedCarrier ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onClearHighlight}
            >
              Clear highlight
            </Button>
          ) : null}
        </Row>
      </div>

      <Table aria-label="Carrier volume, share, change, and timing breakdown">
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className="sticky left-0 z-10 bg-card">
              Carrier
            </TableHead>
            <TableHead scope="col" className="text-right">
              Shipments (activity)
            </TableHead>
            <TableHead scope="col" className="text-right">
              Share
            </TableHead>
            <TableHead scope="col" className="text-right">
              Change
            </TableHead>
            <TableHead scope="col" className="text-right">
              {timingScale > 0 ? (
                <RangePillScaleHeader
                  title={`${timingSpec.shortLabel} (delivery)`}
                  minLabel={formatPlotValue(0, timingSpec.unit)}
                  maxLabel={formatPlotValue(timingScale, timingSpec.unit)}
                />
              ) : (
                `${timingSpec.shortLabel} (delivery)`
              )}
            </TableHead>
            <TableHead scope="col" className="text-right">
              Coverage (delivery)
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {visibleRows.map((row) => {
            const isHighlighted = highlightedCarrier === row.key;
            const isDimmed =
              highlightedCarrier !== null && highlightedCarrier !== row.key;
            const logoUrl = carrierLogosByKey?.get(row.key) ?? null;
            const markKind =
              row.role === "unresolved"
                ? "unresolved"
                : row.role === "other"
                  ? "other"
                  : "named";
            const timingDescription = describeCarrierTiming(
              row,
              timingSpec.unit,
            );

            return (
              <TableRow
                key={row.key}
                tabIndex={0}
                aria-selected={isHighlighted}
                data-selected={isHighlighted || undefined}
                className={cn(
                  "cursor-pointer transition-opacity focus-within:bg-fill-1/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
                  isHighlighted && "bg-fill-1",
                  isDimmed && "opacity-55 hover:opacity-100",
                )}
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest("a, button")) return;
                  onSelectCarrier(row);
                }}
                onKeyDown={(e) => {
                  if ((e.target as HTMLElement).closest("a, button")) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectCarrier(row);
                  }
                }}
              >
                <TableCell
                  className={cn(
                    "sticky left-0 z-10",
                    isHighlighted ? "bg-fill-1" : "bg-card",
                  )}
                >
                  <CarrierBreakdownLabelCell
                    row={row}
                    logoUrl={logoUrl}
                    markKind={markKind}
                    isHighlighted={isHighlighted}
                    onSelectCarrier={onSelectCarrier}
                    onInspectCarrier={onInspectCarrier}
                  />
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {row.volumeCount !== null ? (
                    formatCount(row.volumeCount)
                  ) : (
                    <span
                      className="text-muted-foreground"
                      title="Activity volume unavailable or folded into activity Other"
                    >
                      —
                    </span>
                  )}
                </TableCell>
                <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                  {row.volumeShare !== null
                    ? formatPercent(row.volumeShare, {
                        maximumFractionDigits: 1,
                      })
                    : "—"}
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {row.volumeDeltaText ? (
                    <span
                      className={cn(
                        row.volumeDeltaDirection === "up" &&
                          "text-foreground-strong",
                        row.volumeDeltaDirection === "down" &&
                          "text-muted-foreground",
                      )}
                    >
                      {row.volumeDeltaText}
                      {row.volumeDeltaPctText ? (
                        <span className="ms-1 text-muted-foreground">
                          ({row.volumeDeltaPctText})
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    <NoneValue />
                  )}
                </TableCell>
                <TableCell className="text-right">
                  {!row.timingAvailable ? (
                    <span
                      className="text-muted-foreground"
                      title="Delivery timing unavailable or folded into delivery Other"
                    >
                      —
                    </span>
                  ) : row.p50 !== null ? (
                    <RangePillCell
                      aria-label={timingDescription}
                      pill={
                        <TimingRangePill
                          p50={row.p50}
                          p90={row.p90}
                          scale={timingScale}
                          unit={timingSpec.unit}
                          ariaLabel={row.label}
                          color={row.color}
                        />
                      }
                      label={
                        <>
                          <span className="font-medium text-foreground-strong">
                            {formatPlotValue(row.p50, timingSpec.unit)}
                          </span>
                          {row.p90 !== null ? (
                            <span className="text-muted-foreground">
                              {" "}
                              · p90 {formatPlotValue(row.p90, timingSpec.unit)}
                            </span>
                          ) : null}
                        </>
                      }
                    />
                  ) : (
                    <span className="text-muted-foreground">No sample</span>
                  )}
                </TableCell>
                <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                  {row.timingAvailable && row.timingCohortCount > 0 ? (
                    <span>
                      {formatCount(row.timingSampleCount)}/
                      {formatCount(row.timingCohortCount)}
                      {row.timingCoverageShare !== null ? (
                        <span className="ms-1">
                          (
                          {formatPercent(row.timingCoverageShare, {
                            maximumFractionDigits: 0,
                          })}
                          )
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    "—"
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Panel>
  );
}

interface ShipmentContributingTableProps {
  timingSpec: ShipmentTimingViewSpec;
  dateFrom: string;
  dateTo: string;
  /** Exact server-side contributing rows from `plot.shipmentRows`. */
  rowsData: PlotShipmentRowsOutput | null | undefined;
  error?: unknown;
  onRetry?: () => void;
  isLoading?: boolean;
  isUpdating?: boolean;
  inclusion: ShipmentTimingInclusion;
  onInclusionChange: (inclusion: ShipmentTimingInclusion) => void;
  sortBy: ShipmentTimingSortBy;
  sortDir: ShipmentTimingSortDir;
  onSortChange: (
    sortBy: ShipmentTimingSortBy,
    sortDir: ShipmentTimingSortDir,
  ) => void;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  appliedCarrier: string | null;
  appliedCarrierLabel: string | null;
  onClearAppliedCarrier: () => void;
  exclusionFilter: ShipmentTimingExclusionReason | null;
  onSelectExclusion: (reason: ShipmentTimingExclusionReason | null) => void;
  /** Transient highlight (visual only; does not filter or alter totals). */
  highlightedCarrier: string | null;
  highlightedExcludeCarriers?: readonly string[];
  highlightedDeliveryRange?: { start: string; end: string } | null;
  unfilteredLabel?: string | null;
  listHref: string;
  pivotHref: string;
}

function formatStatusLabel(status: string): string {
  return humanize(status.replaceAll("_", " "));
}

function matchesHighlightedCarrier(
  row: PlotShipmentRow,
  highlightedCarrier: string | null,
  excludeCarriers?: readonly string[],
): boolean {
  if (!highlightedCarrier) return false;
  if (isUnknownCarrierKey(highlightedCarrier)) {
    return row.carrierId === null;
  }
  if (isOtherCarrierKey(highlightedCarrier)) {
    return (
      row.carrierId !== null && !(excludeCarriers ?? []).includes(row.carrierId)
    );
  }
  return row.carrierId === highlightedCarrier;
}

function matchesHighlightedDeliveryRange(
  row: PlotShipmentRow,
  range: { start: string; end: string },
): boolean {
  return row.cohortDate >= range.start && row.cohortDate <= range.end;
}

function renderScanCell(
  row: PlotShipmentRow,
  timingSpec: ShipmentTimingViewSpec,
) {
  if (timingSpec.id === "order") {
    if (!row.orderDate) return "—";
    const dateText = formatCalendarDay(row.orderDate, "dateShort");
    if (row.purchaseId) {
      return (
        <EntityRefLink
          entity="purchase"
          id={row.purchaseId}
          name={dateText}
          bare
        />
      );
    }
    return dateText;
  }
  if (timingSpec.id === "notice") {
    if (!row.dispatchDate) return "—";
    const basisTag =
      row.dispatchTimeBasis === "notification_received"
        ? " · notice"
        : row.dispatchSourceKind === "carrier_possession"
          ? " · scan"
          : "";
    return `${formatCalendarDay(row.dispatchDate, "dateShort")}${basisTag}`;
  }
  if (!row.carrierScanDate) return "—";
  return (
    <span title={row.carrierScanAt ?? undefined}>
      {formatCalendarDay(row.carrierScanDate, "dateShort")}
    </span>
  );
}

function ShipmentContributingRow({
  row,
  timingSpec,
  isHighlighted,
  isDimmed,
}: {
  row: PlotShipmentRow;
  timingSpec: ShipmentTimingViewSpec;
  isHighlighted: boolean;
  isDimmed: boolean;
}) {
  const isMultiMerchant = row.merchantCount > 1;
  return (
    <TableRow
      data-selected={isHighlighted || undefined}
      className={cn(
        "transition-opacity",
        isHighlighted && "bg-fill-1",
        isDimmed && "opacity-50",
      )}
    >
      <TableCell className="font-mono whitespace-nowrap text-muted-foreground tabular-nums">
        {formatCalendarDay(row.cohortDate, "dateShort")}
      </TableCell>
      <TableCell
        className={cn(
          "sticky left-0 z-10 max-w-[300px] min-w-[220px] overflow-hidden",
          isHighlighted ? "bg-fill-1" : "bg-card",
        )}
      >
        <EntityRefLink
          entity="shipment"
          id={row.shipmentId}
          name={row.shipmentName}
          className="max-w-full truncate"
        />
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {isMultiMerchant ? (
          <span className="inline-flex items-center gap-1.5">
            <ShipmentPartyMark name="Multiple merchants" kind="multiple" />
            <Badge variant="secondary" size="xs">
              Multiple merchants
            </Badge>
          </span>
        ) : row.merchantId && row.merchantName ? (
          <span className="inline-flex items-center gap-1.5">
            <ShipmentPartyMark
              name={row.merchantName}
              logoUrl={row.merchantLogoUrl}
              kind="named"
            />
            <EntityRefLink
              entity="vendor"
              id={row.merchantId}
              name={row.merchantName}
              bare
            />
          </span>
        ) : (
          <NoneValue />
        )}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        <span className="inline-flex items-center gap-1.5">
          <ShipmentPartyMark
            name={row.carrierName}
            logoUrl={row.carrierLogoUrl}
            kind={row.carrierId ? "named" : "unresolved"}
          />
          {row.carrierId ? (
            <EntityRefLink
              entity="vendor"
              id={row.carrierId}
              name={row.carrierName}
              bare
            />
          ) : (
            <span className="text-muted-foreground">{row.carrierName}</span>
          )}
        </span>
      </TableCell>
      <TableCell className="whitespace-nowrap">
        <Badge
          variant={row.status === "delivered" ? "positive" : "secondary"}
          size="xs"
        >
          {formatStatusLabel(row.status)}
        </Badge>
      </TableCell>
      <TableCell className="font-mono whitespace-nowrap text-muted-foreground tabular-nums">
        {renderScanCell(row, timingSpec)}
      </TableCell>
      <TableCell
        title={row.deliveredAt ?? undefined}
        className="font-mono whitespace-nowrap text-muted-foreground tabular-nums"
      >
        {row.deliveredDate
          ? formatCalendarDay(row.deliveredDate, "dateShort")
          : "—"}
      </TableCell>
      <TableCell className="text-right font-mono whitespace-nowrap tabular-nums">
        {row.elapsed !== null ? (
          <span className="font-medium text-foreground-strong">
            {formatPlotValue(row.elapsed, timingSpec.unit)}
          </span>
        ) : (
          <NoneValue />
        )}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {row.exclusionReason ? (
          <Badge variant="warning" size="xs">
            {formatExclusionReason(row.exclusionReason)}
          </Badge>
        ) : row.legacyTimeBasis ? (
          <Badge variant="outline" size="xs">
            Legacy date basis
          </Badge>
        ) : (
          <NoneValue />
        )}
      </TableCell>
    </TableRow>
  );
}

function ShipmentContributingEmptyState({
  isLoading,
  filteredTotal,
  currentPage,
  totalPages,
  onPageChange,
}: {
  isLoading: boolean;
  filteredTotal: number;
  currentPage: number;
  totalPages: number;
  onPageChange: (page: number) => void;
}) {
  if (isLoading) {
    return (
      <div className="p-4">
        <Skeleton className="h-44 w-full rounded-control" />
      </div>
    );
  }
  if (filteredTotal > 0) {
    return (
      <Stack
        gap="xs"
        className="items-center px-4 py-8 text-center text-xs text-muted-foreground"
      >
        <p>
          Page {formatCount(currentPage)} is past the last page (
          {formatCount(totalPages)} {totalPages === 1 ? "page" : "pages"} for{" "}
          {formatCount(filteredTotal)} matching{" "}
          {filteredTotal === 1 ? "shipment" : "shipments"}).
        </p>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => onPageChange(totalPages)}
        >
          Go to page {formatCount(totalPages)}
        </Button>
      </Stack>
    );
  }
  return (
    <div className="px-4 py-8 text-center text-xs text-muted-foreground">
      No contributing shipments match the current selection.
    </div>
  );
}

/**
 * Server-paginated, server-sorted contributing records table below the Shipping
 * plots. Backed directly by `plot.shipmentRows` so counts, exclusions, Other
 * complement, and percentiles reconcile with the delivery-cohort timing metrics.
 */
export function ShipmentContributingTable({
  timingSpec,
  dateFrom,
  dateTo,
  rowsData,
  error,
  onRetry,
  isLoading = false,
  isUpdating = false,
  inclusion,
  onInclusionChange,
  sortBy,
  sortDir,
  onSortChange,
  page,
  pageSize,
  onPageChange,
  appliedCarrier,
  appliedCarrierLabel,
  onClearAppliedCarrier,
  exclusionFilter,
  onSelectExclusion,
  highlightedCarrier,
  highlightedExcludeCarriers,
  highlightedDeliveryRange,
  unfilteredLabel,
  listHref,
  pivotHref,
}: ShipmentContributingTableProps) {
  if (error) {
    return (
      <InlineLoadFailure
        title="contributing shipment rows"
        error={error}
        onRetry={onRetry}
      />
    );
  }

  const rows = rowsData?.rows ?? [];
  const filteredTotal = rowsData?.filteredTotal ?? 0;
  const effectivePageSize = rowsData?.pageSize ?? pageSize;
  const totalPages = Math.max(1, Math.ceil(filteredTotal / effectivePageSize));
  const safePage = Math.min(Math.max(1, rowsData?.page ?? page), totalPages);
  const rangeStart =
    filteredTotal > 0 ? (safePage - 1) * effectivePageSize + 1 : 0;
  const rangeEnd = Math.min(safePage * effectivePageSize, filteredTotal);
  const hasTransientHighlight = Boolean(
    highlightedCarrier || highlightedDeliveryRange,
  );

  const toggleSort = (key: ShipmentTimingSortBy) => {
    if (sortBy === key) {
      onSortChange(key, sortDir === "asc" ? "desc" : "asc");
    } else {
      onSortChange(key, key === "date" || key === "elapsed" ? "desc" : "asc");
    }
  };

  const showExclusionChips =
    Boolean(rowsData && rowsData.exclusions.length > 0) &&
    (inclusion === "excluded" || exclusionFilter !== null);

  return (
    <Panel
      tone="default"
      flush
      aria-busy={isLoading || isUpdating || undefined}
      className={cn(
        "overflow-hidden transition-opacity",
        isUpdating && "opacity-75",
      )}
    >
      <Stack gap="xs" className="border-b border-hairline-soft px-4 py-3">
        <Row align="center" justify="between" gap="sm" className="flex-wrap">
          <div>
            <Row gap="xs" align="center" className="flex-wrap">
              <h3 className="text-sm font-semibold text-foreground-strong">
                Contributing shipments
              </h3>
              {unfilteredLabel ? (
                <Badge variant="outline" size="xs">
                  {unfilteredLabel}
                </Badge>
              ) : null}
              {isUpdating ? (
                <Badge variant="secondary" size="xs">
                  Updating…
                </Badge>
              ) : null}
            </Row>
            <p className="text-xs text-muted-foreground">
              {rowsData ? (
                <>
                  {formatCount(rowsData.eligibleCount)} measured and{" "}
                  {formatCount(rowsData.excludedCount)} excluded across{" "}
                  {formatCount(rowsData.totalCohort)} incoming{" "}
                  {rowsData.totalCohort === 1 ? "package" : "packages"}{" "}
                  delivered {rowsData.dateFrom} to {rowsData.dateTo}
                  {rowsData.p50 !== null
                    ? ` · p50 ${formatPlotValue(rowsData.p50, rowsData.unit)}${
                        rowsData.p90 !== null
                          ? `, p90 ${formatPlotValue(rowsData.p90, rowsData.unit)}`
                          : ""
                      }`
                    : ""}
                  {rowsData.legacyTimeBasisCount > 0
                    ? ` · ${formatCount(rowsData.legacyTimeBasisCount)} legacy date basis`
                    : ""}
                  {(rowsData.undatedDeliveryCount ?? 0) > 0
                    ? ` · ${formatCount(rowsData.undatedDeliveryCount!)} undated ${
                        rowsData.undatedDeliveryCount === 1
                          ? "delivery"
                          : "deliveries"
                      } outside window`
                    : ""}
                  .
                </>
              ) : (
                `Loading delivery-cohort packages (${dateFrom} to ${dateTo})…`
              )}
            </p>
          </div>
          <ShipmentTableHeaderControls
            rowsData={rowsData}
            exclusionFilter={exclusionFilter}
            inclusion={inclusion}
            onInclusionChange={onInclusionChange}
            listHref={listHref}
            pivotHref={pivotHref}
          />
        </Row>

        {appliedCarrierLabel || exclusionFilter ? (
          <Row gap="xs" align="center" className="flex-wrap pt-1">
            {appliedCarrier && appliedCarrierLabel ? (
              <Badge variant="secondary" size="sm" className="gap-1.5">
                <span>Carrier: {appliedCarrierLabel}</span>
                <button
                  type="button"
                  onClick={onClearAppliedCarrier}
                  aria-label={`Clear carrier filter ${appliedCarrierLabel}`}
                  className="relative inline-flex items-center justify-center rounded-xs px-0.5 hover:text-foreground-strong focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:size-11 pointer-coarse:after:-translate-1/2 pointer-coarse:after:content-['']"
                >
                  ×
                </button>
              </Badge>
            ) : null}
            {exclusionFilter ? (
              <Badge variant="warning" size="sm" className="gap-1.5">
                <span>Excluded: {formatExclusionReason(exclusionFilter)}</span>
                <button
                  type="button"
                  onClick={() => onSelectExclusion(null)}
                  aria-label="Clear exclusion filter"
                  className="relative inline-flex items-center justify-center rounded-xs px-0.5 hover:text-foreground-strong focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:size-11 pointer-coarse:after:-translate-1/2 pointer-coarse:after:content-['']"
                >
                  ×
                </button>
              </Badge>
            ) : null}
          </Row>
        ) : null}

        {showExclusionChips && rowsData ? (
          <Row gap="xs" align="center" className="flex-wrap pt-1">
            <span className="text-2xs font-medium text-muted-foreground">
              Exclusion reason:
            </span>
            {rowsData.exclusions.map((item) => {
              const active = exclusionFilter === item.reason;
              return (
                <button
                  key={item.reason}
                  type="button"
                  aria-label={`Filter excluded by ${formatExclusionReason(item.reason)} (${formatCount(item.count)})`}
                  onClick={() => onSelectExclusion(active ? null : item.reason)}
                  className="rounded-chip focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                >
                  <Badge
                    variant={active ? "warning" : "outline"}
                    size="xs"
                    className="cursor-pointer gap-1"
                  >
                    <span>{formatExclusionReason(item.reason)}</span>
                    <span className="font-mono tabular-nums">
                      {formatCount(item.count)}
                    </span>
                  </Badge>
                </button>
              );
            })}
          </Row>
        ) : null}
      </Stack>

      {rows.length === 0 ? (
        <ShipmentContributingEmptyState
          isLoading={isLoading}
          filteredTotal={filteredTotal}
          currentPage={rowsData?.page ?? page}
          totalPages={totalPages}
          onPageChange={onPageChange}
        />
      ) : (
        <>
          <Table aria-label="Contributing shipment records">
            <TableHeader>
              <TableRow>
                <SortableHead
                  column="date"
                  label="Date"
                  sort={{ key: sortBy, direction: sortDir }}
                  onSort={toggleSort}
                />
                <TableHead
                  scope="col"
                  className="sticky left-0 z-10 max-w-[300px] min-w-[220px] bg-card"
                >
                  Shipment
                </TableHead>
                <SortableHead
                  column="merchant"
                  label="Merchant"
                  sort={{ key: sortBy, direction: sortDir }}
                  onSort={toggleSort}
                />
                <SortableHead
                  column="carrier"
                  label="Carrier"
                  sort={{ key: sortBy, direction: sortDir }}
                  onSort={toggleSort}
                />
                <SortableHead
                  column="status"
                  label="Status"
                  sort={{ key: sortBy, direction: sortDir }}
                  onSort={toggleSort}
                />
                <TableHead scope="col">{timingSpec.scanColumnLabel}</TableHead>
                <TableHead scope="col">Delivery</TableHead>
                <SortableHead
                  column="elapsed"
                  label="Elapsed"
                  sort={{ key: sortBy, direction: sortDir }}
                  className="text-right"
                  onSort={toggleSort}
                />
                <TableHead scope="col">Exclusion</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => {
                const carrierMatch =
                  highlightedCarrier === null ||
                  matchesHighlightedCarrier(
                    row,
                    highlightedCarrier,
                    highlightedExcludeCarriers,
                  );
                const deliveryMatch =
                  !highlightedDeliveryRange ||
                  matchesHighlightedDeliveryRange(
                    row,
                    highlightedDeliveryRange,
                  );
                const isHighlighted =
                  hasTransientHighlight && carrierMatch && deliveryMatch;
                const isDimmed = hasTransientHighlight && !isHighlighted;

                return (
                  <ShipmentContributingRow
                    key={row.shipmentId}
                    row={row}
                    timingSpec={timingSpec}
                    isHighlighted={isHighlighted}
                    isDimmed={isDimmed}
                  />
                );
              })}
            </TableBody>
          </Table>

          {filteredTotal > effectivePageSize ? (
            <Row
              align="center"
              justify="between"
              className="border-t border-hairline-soft px-4 py-2.5 text-xs text-muted-foreground"
            >
              <span className="font-mono tabular-nums">
                Showing {formatCount(rangeStart)}–{formatCount(rangeEnd)} of{" "}
                {formatCount(filteredTotal)}
              </span>
              <Row gap="xs" align="center">
                <span className="font-mono tabular-nums">
                  Page {formatCount(safePage)} of {formatCount(totalPages)}
                </span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={safePage <= 1}
                  onClick={() => onPageChange(Math.max(1, safePage - 1))}
                >
                  Previous
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={safePage >= totalPages}
                  onClick={() =>
                    onPageChange(Math.min(totalPages, safePage + 1))
                  }
                >
                  Next
                </Button>
              </Row>
            </Row>
          ) : null}
        </>
      )}
    </Panel>
  );
}
