import type { PlotUnit } from "@cubby/schemas/plot";
import { humanize } from "@cubby/schemas/values/text-case";
import { cn } from "cn";
import { useMemo, useState } from "react";

import type {
  PlotShipmentRow,
  PlotShipmentRowsOutput,
} from "~/domains/plot/server/shipment-rows";
import { formatPlotValue } from "~/domains/plot/ui/plot-format";
import { PlotSeriesRoleBadge } from "~/domains/plot/ui/plot-legend";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatPercent } from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { EChartRangePill } from "~/ui/data-ink/spark-echarts";
import { Picker } from "~/ui/forms/picker";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { ShipmentIcon } from "~/ui/icons/shipment.gen";
import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { UnsortedIcon } from "~/ui/icons/unsorted.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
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
  type RankedCarrierRow,
  type ShipmentTimingViewSpec,
} from "./shipment-timing-model";

/** Carrier or merchant identity mark: mapped logo when present, initials or neutral icon otherwise. */
export function VendorMark({
  name,
  logoUrl,
  kind,
}: {
  name: string;
  logoUrl?: string | null;
  kind: "named" | "other" | "unresolved" | "multiple";
}) {
  if (logoUrl && kind === "named") {
    return (
      <img
        src={logoUrl}
        alt=""
        aria-hidden="true"
        className="size-4 shrink-0 rounded-[4px] border border-hairline-soft bg-sheet object-contain"
        loading="lazy"
      />
    );
  }
  if (kind === "unresolved") {
    return (
      <span
        aria-hidden="true"
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-fill-2 text-muted-foreground"
      >
        <UnknownIcon className="size-3" />
      </span>
    );
  }
  if (kind === "other" || kind === "multiple") {
    return (
      <span
        aria-hidden="true"
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-fill-2 text-muted-foreground"
      >
        <ShipmentIcon className="size-3" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-fill-2 font-mono text-2xs font-semibold text-foreground-secondary"
    >
      {entityInitials(name)}
    </span>
  );
}

/** Shared-scale p50–p90 timing pill with full accessible text label. */
export function TimingRangePill({
  p50,
  p90,
  scale,
  unit,
  ariaLabel,
  color,
  width = 112,
}: {
  p50: number | null;
  p90: number | null;
  scale: number;
  unit: Extract<PlotUnit, "days" | "hours">;
  ariaLabel: string;
  color?: string;
  width?: number;
}) {
  if (p50 === null || p90 === null || scale <= 0) return null;
  return (
    <EChartRangePill
      min={0}
      max={scale}
      low={p50}
      high={p90}
      p50={p50}
      width={width}
      height={16}
      color={color}
      label={`${ariaLabel} (${formatPlotValue(p50, unit)} median, ${formatPlotValue(p90, unit)} p90)`}
    />
  );
}

export interface CarrierBreakdownTableProps {
  rows: readonly RankedCarrierRow[];
  timingSpec: ShipmentTimingViewSpec;
  timingScale: number;
  highlightedCarrier: string | null;
  carrierLogosByKey?: ReadonlyMap<string, string | null>;
  onSelectCarrier: (row: RankedCarrierRow) => void;
  onInspectCarrier?: (row: RankedCarrierRow) => void;
}

/**
 * Ranked carrier breakdown table combining volume, share, period change, and
 * sample-backed timing on one shared scale. Preserves Other and Unassigned separately.
 */
export function CarrierBreakdownTable({
  rows,
  timingSpec,
  timingScale,
  highlightedCarrier,
  carrierLogosByKey,
  onSelectCarrier,
  onInspectCarrier,
}: CarrierBreakdownTableProps) {
  if (rows.length === 0) return null;

  return (
    <Panel tone="default" flush className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline-soft px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground-strong">
            Carrier breakdown
          </h3>
          <p className="text-xs text-muted-foreground">
            Volume, share, prior-period change, and{" "}
            {timingSpec.shortLabel.toLowerCase()} ({timingSpec.unit}) on one
            shared scale. Select a row to highlight.
          </p>
        </div>
        {highlightedCarrier ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              const current = rows.find((r) => r.key === highlightedCarrier);
              if (current) onSelectCarrier(current);
            }}
          >
            Clear highlight
          </Button>
        ) : null}
      </div>

      <Table aria-label="Carrier volume, share, change, and timing breakdown">
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className="sticky left-0 z-10 bg-card">
              Carrier
            </TableHead>
            <TableHead scope="col" className="text-right">
              Shipments
            </TableHead>
            <TableHead scope="col" className="text-right">
              Share
            </TableHead>
            <TableHead scope="col" className="text-right">
              Change
            </TableHead>
            <TableHead scope="col" className="text-right">
              {timingSpec.shortLabel} (p50 · p90)
            </TableHead>
            <TableHead scope="col" className="text-right">
              Coverage
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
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
                data-selected={isHighlighted || undefined}
                className={cn(
                  "cursor-pointer transition-opacity",
                  isHighlighted && "bg-fill-1",
                  isDimmed && "opacity-55 hover:opacity-100",
                )}
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest("a, button")) return;
                  onSelectCarrier(row);
                }}
              >
                <TableCell className="sticky left-0 z-10 bg-inherit">
                  <div className="flex min-w-0 items-center gap-2">
                    <ChartSwatch color={row.color} />
                    <VendorMark
                      name={row.label}
                      logoUrl={logoUrl}
                      kind={markKind}
                    />
                    {row.role === "named" && row.key.startsWith("VND-") ? (
                      <span className="min-w-0 truncate font-medium text-foreground-strong">
                        <EntityRefLink
                          entity="vendor"
                          id={row.key}
                          name={row.label}
                          bare
                        />
                      </span>
                    ) : (
                      <span className="min-w-0 truncate font-medium text-foreground-strong">
                        {row.label}
                      </span>
                    )}
                    <PlotSeriesRoleBadge series={{ role: row.role }} />
                    {onInspectCarrier && row.volumeSeries ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="ms-auto hidden text-muted-foreground sm:inline-flex"
                        onClick={(e) => {
                          e.stopPropagation();
                          onInspectCarrier(row);
                        }}
                      >
                        Inspect
                      </Button>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell className="text-right font-mono tabular-nums">
                  {formatCount(row.volumeCount)}
                </TableCell>
                <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                  {formatPercent(row.volumeShare, { maximumFractionDigits: 1 })}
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
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  {row.p50 !== null ? (
                    <div
                      className="inline-flex items-center justify-end gap-2"
                      aria-label={timingDescription}
                    >
                      <span className="hidden md:inline-flex">
                        <TimingRangePill
                          p50={row.p50}
                          p90={row.p90}
                          scale={timingScale}
                          unit={timingSpec.unit}
                          ariaLabel={row.label}
                          color={row.color}
                        />
                      </span>
                      <span className="font-mono tabular-nums">
                        <span className="font-medium text-foreground-strong">
                          {formatPlotValue(row.p50, timingSpec.unit)}
                        </span>
                        {row.p90 !== null ? (
                          <span className="text-muted-foreground">
                            {" "}
                            · p90 {formatPlotValue(row.p90, timingSpec.unit)}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  ) : (
                    <span className="text-muted-foreground">No sample</span>
                  )}
                </TableCell>
                <TableCell className="text-right font-mono text-muted-foreground tabular-nums">
                  {row.timingCohortCount > 0 ? (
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

export interface FallbackShipmentRecord {
  id: string;
  name: string;
  date: string;
  status: string;
  carrierId: string | null;
  carrierName: string;
  carrierLogoUrl?: string | null;
  merchantId: string | null;
  merchantName: string | null;
  merchantLogoUrl?: string | null;
  merchantCount?: number;
  purchaseId?: string | null;
  scanDate?: string | null;
  deliveryDate?: string | null;
}

type SortKey = "date" | "elapsed" | "carrier" | "merchant" | "status";

export interface ShipmentContributingTableProps {
  timingSpec: ShipmentTimingViewSpec;
  dateFrom: string;
  dateTo: string;
  /** Exact server-side contributing rows from `plot.shipmentRows` when wired. */
  rowsData?: PlotShipmentRowsOutput | null;
  /** Fallback shipment list records when `plot.shipmentRows` is not yet wired. */
  fallbackRecords?: readonly FallbackShipmentRecord[];
  isLoading?: boolean;
  highlightedCarrier: string | null;
  highlightedCarrierLabel: string | null;
  exclusionFilter: string | null;
  onClearCarrier: () => void;
  onClearExclusion: () => void;
  listHref: string;
  pivotHref: string;
}

const PAGE_SIZE = 20;

function formatStatusLabel(status: string): string {
  return humanize(status.replaceAll("_", " "));
}

/**
 * Paginated, sortable contributing records table below the Shipping plot.
 * Shows date, linked shipment, merchant, carrier, status, scan/start, delivery,
 * elapsed time, and exclusion reason, with direct links to the Shipment list and pivot.
 */
export function ShipmentContributingTable({
  timingSpec,
  dateFrom,
  dateTo,
  rowsData,
  fallbackRecords,
  isLoading = false,
  highlightedCarrier,
  highlightedCarrierLabel,
  exclusionFilter,
  onClearCarrier,
  onClearExclusion,
  listHref,
  pivotHref,
}: ShipmentContributingTableProps) {
  const [inclusion, setInclusion] = useState<"all" | "eligible" | "excluded">(
    "all",
  );
  const [sortBy, setSortBy] = useState<SortKey>("date");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);

  const normalizedRows: PlotShipmentRow[] = useMemo(() => {
    if (rowsData) return rowsData.rows;
    return (fallbackRecords ?? []).map((record) => ({
      shipmentId: record.id,
      shipmentName: record.name,
      cohortDate: record.date,
      orderDate: record.scanDate ?? null,
      purchaseId: record.purchaseId ?? null,
      dispatchDate: null,
      dispatchSourceKind: null,
      dispatchTimeBasis: null,
      carrierScanAt: null,
      carrierScanDate: record.scanDate ?? null,
      deliveredAt: null,
      deliveredDate: record.deliveryDate ?? null,
      status: record.status,
      carrierId: record.carrierId,
      carrierName: record.carrierName,
      carrierLogoUrl: record.carrierLogoUrl ?? null,
      merchantId: record.merchantId,
      merchantName: record.merchantName,
      merchantLogoUrl: record.merchantLogoUrl ?? null,
      merchantCount: record.merchantCount ?? (record.merchantId ? 1 : 0),
      eligible: false,
      elapsed: null,
      exclusionReason: null,
      legacyTimeBasis: false,
    }));
  }, [rowsData, fallbackRecords]);

  const filteredAndSorted = useMemo(() => {
    const filtered = normalizedRows.filter((row) => {
      if (highlightedCarrier && !rowsData) {
        if (highlightedCarrier === "__unknown_carrier__") {
          if (row.carrierId !== null) return false;
        } else if (highlightedCarrier !== "__other__") {
          if (row.carrierId !== highlightedCarrier) return false;
        }
      }
      if (exclusionFilter) {
        return row.exclusionReason === exclusionFilter;
      }
      if (rowsData) {
        if (inclusion === "eligible") return row.eligible;
        if (inclusion === "excluded") return !row.eligible;
      }
      return true;
    });

    const dir = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case "date":
          cmp = a.cohortDate.localeCompare(b.cohortDate);
          break;
        case "elapsed": {
          if (a.elapsed === null && b.elapsed === null) cmp = 0;
          else if (a.elapsed === null) return 1;
          else if (b.elapsed === null) return -1;
          else cmp = a.elapsed - b.elapsed;
          break;
        }
        case "carrier":
          cmp = a.carrierName.localeCompare(b.carrierName);
          break;
        case "merchant":
          cmp = (a.merchantName ?? "").localeCompare(b.merchantName ?? "");
          break;
        case "status":
          cmp = a.status.localeCompare(b.status);
          break;
      }
      return cmp !== 0 ? cmp * dir : a.shipmentId.localeCompare(b.shipmentId);
    });
  }, [
    normalizedRows,
    highlightedCarrier,
    rowsData,
    exclusionFilter,
    inclusion,
    sortBy,
    sortDir,
  ]);

  const totalPages = Math.max(
    1,
    Math.ceil(filteredAndSorted.length / PAGE_SIZE),
  );
  const safePage = Math.min(page, totalPages);
  const pageRows = filteredAndSorted.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE,
  );

  const toggleSort = (key: SortKey) => {
    if (sortBy === key) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(key);
      setSortDir(key === "date" || key === "elapsed" ? "desc" : "asc");
    }
    setPage(1);
  };

  const renderSortIcon = (key: SortKey) => {
    if (sortBy !== key) {
      return <UnsortedIcon aria-hidden="true" className="size-3 opacity-50" />;
    }
    return sortDir === "asc" ? (
      <SortAscendingIcon aria-hidden="true" className="size-3" />
    ) : (
      <SortDescendingIcon aria-hidden="true" className="size-3" />
    );
  };

  const renderScanCell = (row: PlotShipmentRow) => {
    if (timingSpec.id === "order") {
      return row.orderDate
        ? formatCalendarDay(row.orderDate, "dateShort")
        : "—";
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
    return row.carrierScanDate
      ? formatCalendarDay(row.carrierScanDate, "dateShort")
      : "—";
  };

  return (
    <Panel tone="default" flush className="overflow-hidden">
      <Stack gap="xs" className="border-b border-hairline-soft px-4 py-3">
        <Row align="center" justify="between" gap="sm" className="flex-wrap">
          <div>
            <h3 className="text-sm font-semibold text-foreground-strong">
              {rowsData ? "Contributing shipments" : "Matching shipments"}
            </h3>
            <p className="text-xs text-muted-foreground">
              {rowsData
                ? `${formatCount(rowsData.eligibleCount)} measured and ${formatCount(rowsData.excludedCount)} excluded across ${formatCount(rowsData.totalCohort)} incoming packages delivered ${dateFrom} to ${dateTo}.`
                : `Recent shipments in ${dateFrom} to ${dateTo}. The Shipment list filters by activity date; timing metrics above group by confirmed delivery date.`}
            </p>
          </div>
          <Row gap="xs" align="center" className="flex-wrap">
            {rowsData ? (
              <Picker
                mode="segmented"
                compact
                label="Row inclusion"
                value={inclusion}
                onValueChange={(v) => {
                  setInclusion(v as "all" | "eligible" | "excluded");
                  setPage(1);
                }}
                options={[
                  { value: "all", label: "All" },
                  { value: "eligible", label: "Measured" },
                  { value: "excluded", label: "Excluded" },
                ]}
              />
            ) : null}
            <a
              href={listHref}
              className={cn(
                buttonVariants({ size: "sm", variant: "outline" }),
                "gap-1.5",
              )}
            >
              Open list
              <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            </a>
            <a
              href={pivotHref}
              className={cn(
                buttonVariants({ size: "sm", variant: "ghost" }),
                "gap-1.5",
              )}
            >
              Open pivot
              <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            </a>
          </Row>
        </Row>

        {highlightedCarrierLabel || exclusionFilter ? (
          <Row gap="xs" align="center" className="flex-wrap pt-1">
            {highlightedCarrierLabel ? (
              <Badge variant="secondary" size="sm" className="gap-1.5">
                <span>Carrier: {highlightedCarrierLabel}</span>
                <button
                  type="button"
                  onClick={onClearCarrier}
                  aria-label={`Clear carrier filter ${highlightedCarrierLabel}`}
                  className="hover:text-foreground-strong"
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
                  onClick={onClearExclusion}
                  aria-label="Clear exclusion filter"
                  className="hover:text-foreground-strong"
                >
                  ×
                </button>
              </Badge>
            ) : null}
          </Row>
        ) : null}
      </Stack>

      {isLoading && pageRows.length === 0 ? (
        <div className="p-4">
          <Skeleton className="h-44 w-full rounded-control" />
        </div>
      ) : pageRows.length === 0 ? (
        <div className="px-4 py-8 text-center text-xs text-muted-foreground">
          No shipments match the current selection.
        </div>
      ) : (
        <>
          <Table aria-label="Shipment records">
            <TableHeader>
              <TableRow>
                <TableHead
                  scope="col"
                  aria-sort={
                    sortBy === "date"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort("date")}
                    className="inline-flex items-center gap-1 font-medium"
                  >
                    Date {renderSortIcon("date")}
                  </button>
                </TableHead>
                <TableHead scope="col" className="sticky left-0 z-10 bg-card">
                  Shipment
                </TableHead>
                <TableHead
                  scope="col"
                  aria-sort={
                    sortBy === "merchant"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort("merchant")}
                    className="inline-flex items-center gap-1 font-medium"
                  >
                    Merchant {renderSortIcon("merchant")}
                  </button>
                </TableHead>
                <TableHead
                  scope="col"
                  aria-sort={
                    sortBy === "carrier"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort("carrier")}
                    className="inline-flex items-center gap-1 font-medium"
                  >
                    Carrier {renderSortIcon("carrier")}
                  </button>
                </TableHead>
                <TableHead
                  scope="col"
                  aria-sort={
                    sortBy === "status"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort("status")}
                    className="inline-flex items-center gap-1 font-medium"
                  >
                    Status {renderSortIcon("status")}
                  </button>
                </TableHead>
                <TableHead scope="col">{timingSpec.scanColumnLabel}</TableHead>
                <TableHead scope="col">Delivery</TableHead>
                <TableHead
                  scope="col"
                  className="text-right"
                  aria-sort={
                    sortBy === "elapsed"
                      ? sortDir === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() => toggleSort("elapsed")}
                    className="inline-flex items-center gap-1 font-medium"
                  >
                    Elapsed {renderSortIcon("elapsed")}
                  </button>
                </TableHead>
                <TableHead scope="col">Exclusion</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pageRows.map((row) => {
                const isMultiMerchant = row.merchantCount > 1;
                return (
                  <TableRow key={row.shipmentId}>
                    <TableCell className="font-mono whitespace-nowrap text-muted-foreground tabular-nums">
                      {formatCalendarDay(row.cohortDate, "dateShort")}
                    </TableCell>
                    <TableCell className="sticky left-0 z-10 max-w-[240px] truncate bg-inherit">
                      <EntityRefLink
                        entity="shipment"
                        id={row.shipmentId}
                        name={row.shipmentName}
                      />
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {isMultiMerchant ? (
                        <span className="inline-flex items-center gap-1.5">
                          <VendorMark
                            name="Multiple merchants"
                            kind="multiple"
                          />
                          <Badge variant="secondary" size="xs">
                            Multiple merchants
                          </Badge>
                        </span>
                      ) : row.merchantId && row.merchantName ? (
                        <span className="inline-flex items-center gap-1.5">
                          <VendorMark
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
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5">
                        <VendorMark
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
                          <span className="text-muted-foreground">
                            {row.carrierName}
                          </span>
                        )}
                      </span>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <Badge
                        variant={
                          row.status === "delivered" ? "positive" : "secondary"
                        }
                        size="xs"
                      >
                        {formatStatusLabel(row.status)}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-mono whitespace-nowrap text-muted-foreground tabular-nums">
                      {renderScanCell(row)}
                    </TableCell>
                    <TableCell className="font-mono whitespace-nowrap text-muted-foreground tabular-nums">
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
                        <span className="text-muted-foreground">—</span>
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
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          {filteredAndSorted.length > PAGE_SIZE ? (
            <Row
              align="center"
              justify="between"
              className="border-t border-hairline-soft px-4 py-2.5 text-xs text-muted-foreground"
            >
              <span className="font-mono tabular-nums">
                Showing {formatCount((safePage - 1) * PAGE_SIZE + 1)}–
                {formatCount(
                  Math.min(safePage * PAGE_SIZE, filteredAndSorted.length),
                )}{" "}
                of {formatCount(filteredAndSorted.length)}
              </span>
              <Row gap="xs">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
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
