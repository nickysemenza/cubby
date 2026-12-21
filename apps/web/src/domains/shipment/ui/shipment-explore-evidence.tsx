import type { PlotShipmentRowsInput } from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";

import { formatHumanDateRange } from "~/domains/plot/ui/plot-format";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { PIVOT_VIEW_ID } from "~/entity/entity-list/list-grouping";
import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import { plot } from "~/integrations/tanstack-query/generated/domains/plot.gen";
import { formatCount } from "~/lib/number-format";
import { CloseIcon } from "~/ui/icons/close.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  buildShipmentRowsQueryInput,
  buildShipmentsInsightsSearchFromRowsInput,
  encodeShippingRowsInput,
  formatExclusionReason,
  isNamedCarrierKey,
  isOtherCarrierKey,
  isUnknownCarrierKey,
  parseShippingRowsParam,
  SHIPMENT_TIMING_VIEWS,
} from "./shipment-timing-model";
import { ShipmentContributingTable } from "./shipment-timing-table";
import { buildShipmentsInsightsUrl } from "./shipments-insights-search";

const SHIPMENTS_INSIGHTS_PATH = "/shipments/insights";

function buildShipmentListUrl(opts: {
  dateFrom: string;
  dateTo: string;
  carrierKey: string | null;
  pivot?: boolean;
}): string {
  const params = new URLSearchParams();
  params.set("activityDate", `${opts.dateFrom}..${opts.dateTo}`);
  if (isNamedCarrierKey(opts.carrierKey)) {
    params.set("carrierId", opts.carrierKey);
  }
  if (opts.pivot) {
    params.set("view", PIVOT_VIEW_ID);
    params.set("groupBy", JSON.stringify([{ key: "carrierId" }]));
  }
  return `${generatedBrowserRoutes.shipment.routes.list}?${params.toString()}`;
}

export interface ShipmentExploreEvidenceProps {
  encoded: string;
  onChange: (encoded: string | undefined) => void;
}

function ShipmentExploreEvidenceContent({
  rowsInput,
  onChange,
}: {
  rowsInput: PlotShipmentRowsInput;
  onChange: (encoded: string | undefined) => void;
}) {
  const timingSpec = SHIPMENT_TIMING_VIEWS[rowsInput.basis];

  const rowsQuery = useQuery({
    ...plot.shipmentRows.queryOptions(rowsInput),
    placeholderData: (prev) => prev,
  });

  const matchedRowsData =
    rowsQuery.data?.basis === rowsInput.basis ? rowsQuery.data : undefined;
  const rowsIsUpdating = Boolean(
    matchedRowsData && (rowsQuery.isPlaceholderData || rowsQuery.isFetching),
  );

  const resolvedNamedCarrierName = isNamedCarrierKey(rowsInput.carrier)
    ? (matchedRowsData?.rows.find((row) => row.carrierId === rowsInput.carrier)
        ?.carrierName ?? null)
    : null;

  const appliedCarrierLabel = !rowsInput.carrier
    ? null
    : isUnknownCarrierKey(rowsInput.carrier)
      ? "Unknown carrier"
      : isOtherCarrierKey(rowsInput.carrier)
        ? "Other carriers"
        : (resolvedNamedCarrierName ?? "Selected carrier");

  const updateRowsInput = (patch: {
    carrier?: string | null;
    excludeCarriers?: readonly string[];
    inclusion?: PlotShipmentRowsInput["inclusion"];
    exclusionReason?: PlotShipmentRowsInput["exclusionReason"] | null;
    sortBy?: PlotShipmentRowsInput["sortBy"];
    sortDir?: PlotShipmentRowsInput["sortDir"];
    page?: number;
  }) => {
    const nextCarrier =
      patch.carrier !== undefined ? patch.carrier : (rowsInput.carrier ?? null);
    const nextExcludeCarriers =
      patch.excludeCarriers !== undefined
        ? patch.excludeCarriers
        : isOtherCarrierKey(nextCarrier)
          ? rowsInput.excludeCarriers
          : undefined;
    const nextExclusionReason =
      patch.exclusionReason !== undefined
        ? patch.exclusionReason
        : (rowsInput.exclusionReason ?? null);
    const nextInput = buildShipmentRowsQueryInput({
      dateFrom: rowsInput.dateFrom,
      dateTo: rowsInput.dateTo,
      basis: rowsInput.basis,
      carrier: nextCarrier,
      excludeCarriers: nextExcludeCarriers,
      inclusion: patch.inclusion ?? rowsInput.inclusion,
      exclusionReason: nextExclusionReason,
      sortBy: patch.sortBy ?? rowsInput.sortBy,
      sortDir: patch.sortDir ?? rowsInput.sortDir,
      page: patch.page ?? rowsInput.page,
      pageSize: rowsInput.pageSize,
    });
    onChange(encodeShippingRowsInput(nextInput));
  };

  const reportHref = buildShipmentsInsightsUrl(
    SHIPMENTS_INSIGHTS_PATH,
    buildShipmentsInsightsSearchFromRowsInput(rowsInput),
  );
  const listHref = buildShipmentListUrl({
    dateFrom: rowsInput.dateFrom,
    dateTo: rowsInput.dateTo,
    carrierKey: rowsInput.carrier ?? null,
  });
  const pivotHref = buildShipmentListUrl({
    dateFrom: rowsInput.dateFrom,
    dateTo: rowsInput.dateTo,
    carrierKey: rowsInput.carrier ?? null,
    pivot: true,
  });

  const deliveryWindowLabel = formatHumanDateRange(
    rowsInput.dateFrom,
    rowsInput.dateTo,
  );
  const excludedTopCount =
    isOtherCarrierKey(rowsInput.carrier) && rowsInput.excludeCarriers?.length
      ? rowsInput.excludeCarriers.length
      : 0;

  return (
    <Stack gap="sm">
      <Panel
        tone="default"
        flush
        className="border-hairline-strong bg-fill-1/50 px-4 py-3"
      >
        <Row align="start" justify="between" gap="sm" className="flex-wrap">
          <Stack gap="tight" className="min-w-0 grow basis-48">
            <Row gap="xs" align="center" className="flex-wrap">
              <h2 className="text-sm font-semibold text-foreground-strong">
                Transferred shipping evidence
              </h2>
              <Badge variant="outline" size="xs">
                Original delivery window · independent of charts
              </Badge>
            </Row>
            <p className="text-xs text-muted-foreground">
              Delivery window {deliveryWindowLabel} ({timingSpec.shortLabel}).
              Chart range and filter changes in Explore do not alter this
              delivery-cohort table.
            </p>
            <Row gap="xs" align="center" className="flex-wrap pt-1 text-xs">
              {isUnknownCarrierKey(rowsInput.carrier) ? (
                <Badge variant="secondary" size="xs">
                  Carrier: Unknown carrier
                </Badge>
              ) : isOtherCarrierKey(rowsInput.carrier) ? (
                <Badge variant="secondary" size="xs">
                  Carrier: Other carriers
                  {excludedTopCount > 0
                    ? ` (excluding ${formatCount(excludedTopCount)} top named)`
                    : ""}
                </Badge>
              ) : isNamedCarrierKey(rowsInput.carrier) ? (
                <Badge variant="secondary" size="xs" className="gap-1">
                  <span>Carrier:</span>
                  <EntityRefLink
                    entity="vendor"
                    id={rowsInput.carrier}
                    name={resolvedNamedCarrierName ?? undefined}
                    bare
                  />
                </Badge>
              ) : null}
              {rowsInput.exclusionReason ? (
                <Badge variant="warning" size="xs">
                  Excluded: {formatExclusionReason(rowsInput.exclusionReason)}
                </Badge>
              ) : rowsInput.inclusion !== "all" ? (
                <Badge variant="secondary" size="xs">
                  Rows:{" "}
                  {rowsInput.inclusion === "eligible" ? "Measured" : "Excluded"}
                </Badge>
              ) : null}
            </Row>
          </Stack>

          <Row gap="xs" align="center" className="shrink-0 flex-wrap">
            <a
              href={reportHref}
              className={cn(
                buttonVariants({ size: "sm", variant: "outline" }),
                "gap-1.5",
              )}
            >
              Open Shipment insights
              <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            </a>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onChange(undefined)}
              aria-label="Dismiss shipping evidence"
              className="gap-1 text-muted-foreground hover:text-foreground"
            >
              <CloseIcon aria-hidden="true" className="size-3.5" />
              Dismiss
            </Button>
          </Row>
        </Row>
      </Panel>

      <ShipmentContributingTable
        timingSpec={timingSpec}
        dateFrom={rowsInput.dateFrom}
        dateTo={rowsInput.dateTo}
        rowsData={matchedRowsData}
        error={rowsQuery.error}
        isLoading={rowsQuery.isLoading || !matchedRowsData}
        isUpdating={rowsIsUpdating}
        inclusion={rowsInput.inclusion}
        onInclusionChange={(nextInclusion) =>
          updateRowsInput({
            inclusion: nextInclusion,
            exclusionReason:
              nextInclusion === "excluded"
                ? (rowsInput.exclusionReason ?? null)
                : null,
            page: 1,
          })
        }
        sortBy={rowsInput.sortBy}
        sortDir={rowsInput.sortDir}
        onSortChange={(nextSortBy, nextSortDir) =>
          updateRowsInput({
            sortBy: nextSortBy,
            sortDir: nextSortDir,
            page: 1,
          })
        }
        page={rowsInput.page}
        pageSize={rowsInput.pageSize}
        onPageChange={(nextPage) => updateRowsInput({ page: nextPage })}
        appliedCarrier={rowsInput.carrier ?? null}
        appliedCarrierLabel={appliedCarrierLabel}
        onClearAppliedCarrier={() =>
          updateRowsInput({
            carrier: null,
            excludeCarriers: [],
            page: 1,
          })
        }
        exclusionFilter={rowsInput.exclusionReason ?? null}
        onSelectExclusion={(reason) =>
          updateRowsInput({
            exclusionReason: reason,
            inclusion: reason ? "excluded" : rowsInput.inclusion,
            page: 1,
          })
        }
        highlightedCarrier={null}
        unfilteredLabel="Original delivery window · independent of charts"
        listHref={listHref}
        pivotHref={pivotHref}
      />
    </Stack>
  );
}

/**
 * Displays a transferred Shipping Insights row-level evidence scope inside
 * Explore while keeping its original delivery-date cohort independent of the
 * Explore charts. Fails closed without issuing a query when `encoded` is invalid.
 */
export function ShipmentExploreEvidence({
  encoded,
  onChange,
}: ShipmentExploreEvidenceProps) {
  const rowsInput = parseShippingRowsParam(encoded);

  if (!rowsInput) {
    return (
      <Panel
        tone="default"
        flush
        role="alert"
        className="border-hairline-strong bg-fill-1/50 px-4 py-3"
      >
        <Row align="center" justify="between" gap="sm" className="flex-wrap">
          <Row gap="xs" align="center" className="min-w-0 grow basis-48">
            <WarningIcon
              aria-hidden="true"
              className="text-warning-foreground size-4 shrink-0"
            />
            <div className="min-w-0 text-xs">
              <div className="font-medium text-foreground-strong">
                Invalid shipping evidence scope
              </div>
              <p className="text-muted-foreground">
                The transferred shipping rows parameter could not be validated,
                so no shipment evidence query was run.
              </p>
            </div>
          </Row>
          <Row gap="xs" align="center" className="shrink-0">
            <a
              href={SHIPMENTS_INSIGHTS_PATH}
              className={cn(
                buttonVariants({ size: "sm", variant: "outline" }),
                "gap-1.5",
              )}
            >
              Open Shipment insights
              <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            </a>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onChange(undefined)}
              aria-label="Dismiss shipping evidence"
              className="gap-1 text-muted-foreground hover:text-foreground"
            >
              <CloseIcon aria-hidden="true" className="size-3.5" />
              Dismiss
            </Button>
          </Row>
        </Row>
      </Panel>
    );
  }

  return (
    <ShipmentExploreEvidenceContent rowsInput={rowsInput} onChange={onChange} />
  );
}
