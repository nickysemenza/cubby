import { FILTER_ANY } from "@cubby/schemas/filter-sentinel-fields";
import type { RepairReferentialLivenessOut } from "@cubby/schemas/maintenance";
import {
  type ProblemKey,
  type ProblemsCount,
  problemsCountSchema,
} from "@cubby/schemas/problems";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { entityListHref } from "~/entity/entity-list-href";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { problems } from "~/integrations/tanstack-query/generated/domains/problems.gen";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { MaintenanceIcon } from "~/ui/icons/maintenance.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { SuccessIcon } from "~/ui/icons/success.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type IntegrityGroup = "invariant" | "hygiene" | "coverage";

type ScorecardRouteTarget =
  | {
      kind: "route";
      to:
        | "/work"
        | "/finance/triage"
        | "/system/pipelines"
        | "/system/sources"
        | "/cookbooks";
      label: string;
    }
  | {
      kind: "quality-view";
      view: "external-ids" | "lineage";
      label: string;
    }
  | {
      kind: "product-worklist";
      worklist:
        | "productsWithIslandedMappings"
        | "ingredientsWithPartialCoverage";
      label: string;
    }
  | { kind: "referential-liveness" };

type IntegrityCheckDefinition = {
  group: IntegrityGroup;
  title: string;
  description: string;
} & (
  | { skippedInCountsOnly: true; remediation?: never }
  | { skippedInCountsOnly?: false; remediation: ScorecardRouteTarget }
);

/**
 * Exhaustive classification of every `problems.report({ countsOnly: true }).byType`
 * detector into hard structural/financial invariants, data-quality hygiene
 * defects, and standing coverage backlogs.
 */
const INTEGRITY_SCORECARD_CHECKS: Record<ProblemKey, IntegrityCheckDefinition> =
  {
    // --- Hard structural & financial invariants (must sit at 0) ---
    referentialLivenessViolations: {
      group: "invariant",
      title: "Referential liveness",
      description: "Live records pointing at soft-deleted targets.",
      remediation: { kind: "referential-liveness" },
    },
    duplicateSettledMoney: {
      group: "invariant",
      title: "Duplicate settled money",
      description:
        "Over-allocated bank transactions or double-booked provider settlements.",
      remediation: {
        kind: "route",
        to: "/finance/triage",
        label: "Finance triage",
      },
    },
    cancellationConservationViolations: {
      group: "invariant",
      title: "Cancellation conservation",
      description:
        "Unlinked cancellation offsets or cancelled purchases with non-zero net spend or quantity.",
      remediation: {
        kind: "route",
        to: "/finance/triage",
        label: "Finance triage",
      },
    },
    conflictingOrderLineDecisions: {
      group: "invariant",
      title: "Conflicting order line decisions",
      description:
        "An order line has simultaneous decisions or a reviewed share refers to a missing expense.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    unappliedOrderCancellation: {
      group: "invariant",
      title: "Unapplied order cancellations",
      description:
        "Active purchases sitting beside current whole-order cancellation evidence.",
      remediation: {
        kind: "route",
        to: "/finance/triage",
        label: "Finance triage",
      },
    },
    invalidFinancialJson: {
      group: "invariant",
      title: "Invalid financial JSON",
      description:
        "Unreadable provider identity or reference payloads on accounts or transactions.",
      remediation: {
        kind: "route",
        to: "/system/pipelines",
        label: "Pipelines",
      },
    },
    incompleteTransactionImports: {
      group: "invariant",
      title: "Incomplete statement imports",
      description: "Statement imports with fewer stored rows than declared.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    dependencyCycles: {
      group: "invariant",
      title: "Dependency cycles",
      description:
        "Cycles in project/task blocked-by links or product component graphs.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    productIdentifiersOutsideIssuer: {
      group: "invariant",
      title: "Identifiers outside issuer",
      description:
        "Vendor product identifiers stored under a source that is not the issuer.",
      remediation: {
        kind: "quality-view",
        view: "external-ids",
        label: "External IDs",
      },
    },
    productsWithInvalidBarcodes: {
      group: "invariant",
      title: "Invalid stored barcodes",
      description: "Product barcodes failing GS1 check-digit validation.",
      remediation: {
        kind: "quality-view",
        view: "external-ids",
        label: "External IDs",
      },
    },
    toolsUsedOutsideOwnership: {
      group: "invariant",
      title: "Tools used outside ownership",
      description:
        "Project tool links dated outside the product's recorded ownership window.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    productsWithIslandedMappings: {
      group: "invariant",
      title: "Islanded unit mappings",
      description:
        "Products whose unit conversion graph splits into disconnected islands.",
      remediation: {
        kind: "product-worklist",
        worklist: "productsWithIslandedMappings",
        label: "Open products",
      },
    },

    // --- Data-quality & hygiene defects ---
    duplicateVendors: {
      group: "hygiene",
      title: "Duplicate vendors",
      description:
        "Multiple vendor records representing one business with split spend.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    duplicateProductIdentities: {
      group: "hygiene",
      title: "Duplicate product identities",
      description: "Live products sharing the same brand and model.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    duplicateIssuerOrderIds: {
      group: "hygiene",
      title: "Duplicate issuer order IDs",
      description:
        "Live purchases under one vendor sharing a normalized order ID.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    orphanedProducts: {
      group: "hygiene",
      title: "Orphaned products",
      description:
        "Products not stocked, purchased, or referenced by a recipe or project.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    unconnectedEntities: {
      group: "hygiene",
      title: "Unconnected records",
      description:
        "Checked entities with no live incoming or outgoing relationship edges.",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    shipmentFulfillmentAnomalies: {
      group: "hygiene",
      title: "Shipment fulfillment anomalies",
      description:
        "Open delivered shipments, phantom untracked packages, duplicate tracking, or unlinked Shop orders.",
      remediation: {
        kind: "route",
        to: "/system/sources",
        label: "Open Sources",
      },
    },
    cookbookSourceCoverageGaps: {
      group: "hygiene",
      title: "Cookbook source coverage gaps",
      description:
        "Cookbooks with missing, duplicate, orphaned, or uncovered source recipe IDs.",
      remediation: { kind: "route", to: "/cookbooks", label: "Open Cookbooks" },
    },
    ingredientsWithPartialCoverage: {
      group: "hygiene",
      title: "Partial conversion coverage",
      description:
        "Ingredient products with an incomplete persisted conversion graph.",
      remediation: {
        kind: "product-worklist",
        worklist: "ingredientsWithPartialCoverage",
        label: "Open products",
      },
    },

    // --- Standing coverage backlogs ---
    unsettledOrdersWithBankDuplicates: {
      group: "coverage",
      title: "Unsettled orders with nearby bank duplicates",
      description:
        "Unsettled or partially settled itemized orders with grouped bank-booked lump candidates (signed USD deltas, multi-lump subsets, compact-name/cross-Vendor charges, or delayed postings).",
      remediation: { kind: "route", to: "/work", label: "Review in Work" },
    },
    weightSoldProducts: {
      group: "coverage",
      title: "Weight-sold products without weight mapping",
      description:
        "Products bought by weight but recorded as a count without a weight mapping or by-weight Price.",
      remediation: {
        kind: "quality-view",
        view: "lineage",
        label: "Lineage",
      },
    },
    productsWithTitleDerivableSize: {
      group: "coverage",
      title: "Sizes stated in title without mapping",
      description:
        "Food or ingredient products stating a pack size in their name with no unit mapping.",
      remediation: {
        kind: "quality-view",
        view: "lineage",
        label: "Lineage",
      },
    },
    productsWithBetterUpcData: {
      group: "coverage",
      title: "Cached UPC proposals",
      description:
        "External UPC provider cache proposals; skipped during live count scans.",
      skippedInCountsOnly: true,
    },
  };

const ALL_PROBLEM_KEYS: readonly ProblemKey[] =
  problemsCountSchema.shape.byType.keyof().options;

const DISPLAY_ORDER: readonly ProblemKey[] = [
  "referentialLivenessViolations",
  "duplicateSettledMoney",
  "cancellationConservationViolations",
  "conflictingOrderLineDecisions",
  "unappliedOrderCancellation",
  "invalidFinancialJson",
  "incompleteTransactionImports",
  "dependencyCycles",
  "productIdentifiersOutsideIssuer",
  "productsWithInvalidBarcodes",
  "toolsUsedOutsideOwnership",
  "productsWithIslandedMappings",
  "duplicateVendors",
  "duplicateProductIdentities",
  "duplicateIssuerOrderIds",
  "orphanedProducts",
  "unconnectedEntities",
  "shipmentFulfillmentAnomalies",
  "cookbookSourceCoverageGaps",
  "ingredientsWithPartialCoverage",
  "unsettledOrdersWithBankDuplicates",
  "weightSoldProducts",
  "productsWithTitleDerivableSize",
  "productsWithBetterUpcData",
];

const displayRank = (key: ProblemKey): number => {
  const index = DISPLAY_ORDER.indexOf(key);
  return index === -1 ? DISPLAY_ORDER.length : index;
};

const keysForGroup = (group: IntegrityGroup): ProblemKey[] =>
  ALL_PROBLEM_KEYS.filter(
    (key) => INTEGRITY_SCORECARD_CHECKS[key].group === group,
  ).toSorted((a, b) => displayRank(a) - displayRank(b));

const INVARIANT_KEYS = keysForGroup("invariant");
const HYGIENE_KEYS = keysForGroup("hygiene");
const COVERAGE_KEYS = keysForGroup("coverage");

const COUNTS_ONLY_INPUT = {
  countsOnly: true,
  pageIndex: 0,
  pageSize: 25,
} as const;

const PRODUCT_WORKLIST_FILTERS = {
  productsWithIslandedMappings: {
    filters: [{ id: "conversionTopology", value: "true" }],
    sort: [{ id: "name", desc: false }],
  },
  ingredientsWithPartialCoverage: {
    filters: [
      { id: "ingredient", value: FILTER_ANY },
      { id: "conversionCoverage", value: "true" },
    ],
    sort: [{ id: "name", desc: false }],
  },
} as const;

export interface IntegrityScorecardOperations {
  problemsReport: typeof problems.report;
  repairReferentialLiveness: typeof maintenance.repairReferentialLiveness;
}

interface ScorecardRow {
  key: ProblemKey;
  def: IntegrityCheckDefinition;
  count: number;
  timedOut: boolean;
  skipped: boolean;
}

type ProblemsReportOutput = Awaited<ReturnType<typeof problems.report.call>>;

const isProblemsCount = (value: ProblemsReportOutput): value is ProblemsCount =>
  "byType" in value;

function ProductWorklistLink({
  worklist,
  label,
}: {
  worklist: "productsWithIslandedMappings" | "ingredientsWithPartialCoverage";
  label: string;
}) {
  const queryClient = useQueryClient();
  const metadata = useQuery(entityMetadataQueryOptions("product"));
  const href = useMemo(() => {
    if (!metadata.data) return null;
    try {
      return entityListHref(
        queryClient,
        "product",
        PRODUCT_WORKLIST_FILTERS[worklist],
        { worklist },
      );
    } catch {
      return null;
    }
  }, [metadata.data, queryClient, worklist]);

  if (href) {
    return (
      <a
        href={href}
        className="inline-flex items-center gap-1 text-xs text-link hover:underline"
      >
        {label}
        <ExternalLinkIcon className="size-3" />
      </a>
    );
  }
  return (
    <Link
      to="/products"
      className="inline-flex items-center gap-1 text-xs text-link hover:underline"
    >
      {label}
      <ExternalLinkIcon className="size-3" />
    </Link>
  );
}

function ReferentialLivenessActions({
  count,
  repairOp,
  onInspectGraph,
  onRepaired,
}: {
  count: number | null;
  repairOp: typeof maintenance.repairReferentialLiveness;
  onInspectGraph?: () => void;
  onRepaired: () => void;
}) {
  const [preview, setPreview] = useState<RepairReferentialLivenessOut | null>(
    null,
  );
  const [applied, setApplied] = useState<RepairReferentialLivenessOut | null>(
    null,
  );
  const previewMutation = useMutation({
    ...repairOp.mutationOptions(),
    onSuccess: (result) => {
      setPreview(result);
    },
  });
  const applyMutation = useMutation({
    ...repairOp.mutationOptions(),
    onSuccess: (result) => {
      setPreview(null);
      setApplied(result);
      onRepaired();
    },
  });

  if (count === null || (count === 0 && !applied)) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }

  const busy = previewMutation.isPending || applyMutation.isPending;
  const mutationError = applyMutation.error ?? previewMutation.error;

  return (
    <Stack gap="xs" className="items-end">
      {applied ? (
        <span className="font-mono text-2xs tabular-nums">
          <span className="text-positive">
            Repaired {formatCount(applied.resolvedViolations)}
          </span>
          {" · "}
          {formatCount(applied.remainingRepairable)} repairable ·{" "}
          {formatCount(applied.manualRequired)} manual
        </span>
      ) : null}
      {count > 0 ? (
        <Row gap="xs" align="center" justify="end" wrap>
          {onInspectGraph ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onInspectGraph}
            >
              Inspect graph
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => previewMutation.mutate({ dryRun: true })}
          >
            <MaintenanceIcon className="size-3" />
            {previewMutation.isPending ? "Checking…" : "Preview repair"}
          </Button>
          {preview && preview.repairable > 0 ? (
            <Button
              type="button"
              variant="destructive"
              size="xs"
              disabled={busy}
              onClick={() => applyMutation.mutate({ dryRun: false })}
            >
              {applyMutation.isPending
                ? "Repairing…"
                : "Repair current backlog"}
            </Button>
          ) : null}
        </Row>
      ) : null}
      {count > 0 && preview ? (
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          Preview found {formatCount(preview.repairable)} repairable ·{" "}
          {formatCount(preview.manualRequired)} manual
        </span>
      ) : null}
      {mutationError ? (
        <span className="text-2xs text-destructive">
          {mutationError instanceof Error
            ? mutationError.message
            : "Repair failed"}
        </span>
      ) : null}
    </Stack>
  );
}

function RemediationCell({
  row,
  repairOp,
  onInspectReferentialLiveness,
  onRepaired,
}: {
  row: ScorecardRow;
  repairOp: typeof maintenance.repairReferentialLiveness;
  onInspectReferentialLiveness?: () => void;
  onRepaired: () => void;
}) {
  const { remediation } = row.def;
  if (remediation?.kind === "referential-liveness") {
    return (
      <ReferentialLivenessActions
        count={row.skipped || row.timedOut ? null : row.count}
        repairOp={repairOp}
        onInspectGraph={onInspectReferentialLiveness}
        onRepaired={onRepaired}
      />
    );
  }
  if (!remediation || row.timedOut || row.count === 0) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  switch (remediation.kind) {
    case "route":
      return (
        <Link
          to={remediation.to}
          className="inline-flex items-center gap-1 text-xs text-link hover:underline"
        >
          {remediation.label}
          <ExternalLinkIcon className="size-3" />
        </Link>
      );
    case "quality-view":
      return (
        <Link
          to="/system/quality"
          search={{ view: remediation.view }}
          className="inline-flex items-center gap-1 text-xs text-link hover:underline"
        >
          {remediation.label}
          <ExternalLinkIcon className="size-3" />
        </Link>
      );
    case "product-worklist":
      return (
        <ProductWorklistLink
          worklist={remediation.worklist}
          label={remediation.label}
        />
      );
  }
}

function StatusBadge({ row }: { row: ScorecardRow }) {
  if (row.skipped) {
    return (
      <Badge variant="outline" size="sm">
        Not counted
      </Badge>
    );
  }
  if (row.timedOut) {
    return (
      <Badge variant="warning" size="sm">
        <ErrorIcon className="size-3" />
        Timed out
      </Badge>
    );
  }
  if (row.count === 0) {
    return (
      <Badge variant="positive" size="sm">
        <SuccessIcon className="size-3" />
        Healthy
      </Badge>
    );
  }
  if (row.def.group === "invariant") {
    return (
      <Badge variant="destructive" size="sm">
        <ErrorIcon className="size-3" />
        Violation
      </Badge>
    );
  }
  if (row.def.group === "hygiene") {
    return (
      <Badge variant="warning" size="sm">
        Needs review
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" size="sm">
      Backlog
    </Badge>
  );
}

function CountValue({ row }: { row: ScorecardRow }) {
  if (row.skipped || row.timedOut) {
    return (
      <span className="font-mono text-muted-foreground tabular-nums">—</span>
    );
  }
  return (
    <span
      className={cn(
        "font-mono tabular-nums",
        row.count === 0 && "text-muted-foreground",
        row.count > 0 &&
          row.def.group === "invariant" &&
          "font-medium text-destructive",
        row.count > 0 &&
          row.def.group === "hygiene" &&
          "font-medium text-warning-ink",
        row.count > 0 && row.def.group === "coverage" && "text-foreground",
      )}
    >
      {formatCount(row.count)}
    </span>
  );
}

function ScorecardTable({
  ariaLabel,
  rows,
  emptyMessage,
  repairOp,
  onInspectReferentialLiveness,
  onRepaired,
}: {
  ariaLabel: string;
  rows: readonly ScorecardRow[];
  emptyMessage: string;
  repairOp: typeof maintenance.repairReferentialLiveness;
  onInspectReferentialLiveness?: () => void;
  onRepaired: () => void;
}) {
  const columns: StaticTableColumn<ScorecardRow>[] = useMemo(
    () => [
      {
        id: "check",
        header: "Check",
        rowHeader: true,
        cell: (row) => (
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium text-foreground">
                {row.def.title}
              </span>
              <span className="font-mono text-2xs text-muted-foreground">
                {row.key}
              </span>
            </div>
            <span className="text-xs text-muted-foreground">
              {row.def.description}
            </span>
          </div>
        ),
      },
      {
        id: "status",
        header: "Status",
        width: "120px",
        cellClassName: "whitespace-nowrap align-top",
        cell: (row) => <StatusBadge row={row} />,
      },
      {
        id: "count",
        header: "Count",
        width: "90px",
        headClassName: "text-right",
        cellClassName: "text-right whitespace-nowrap align-top",
        cell: (row) => <CountValue row={row} />,
      },
      {
        id: "action",
        header: "Remediation",
        width: "210px",
        headClassName: "text-right",
        cellClassName: "text-right whitespace-nowrap align-top",
        cell: (row) => (
          <RemediationCell
            row={row}
            repairOp={repairOp}
            onInspectReferentialLiveness={onInspectReferentialLiveness}
            onRepaired={onRepaired}
          />
        ),
      },
    ],
    [onInspectReferentialLiveness, onRepaired, repairOp],
  );

  return (
    <StaticTable
      aria-label={ariaLabel}
      rows={rows}
      rowKey={(row) => row.key}
      columns={columns}
      emptyMessage={emptyMessage}
    />
  );
}

/**
 * Unified integrity scorecard backed by `problems.report({ countsOnly: true })`.
 * Groups hard structural/financial invariants alongside data-quality/hygiene
 * defects and standing coverage backlogs so healthy (`0`) and non-zero states
 * are visible in one place.
 */
export function IntegrityScorecard({
  operations,
  onInspectReferentialLiveness,
  onRepaired,
}: {
  operations: IntegrityScorecardOperations;
  onInspectReferentialLiveness?: () => void;
  onRepaired: () => void;
}) {
  const [nonZeroOnly, setNonZeroOnly] = useState(false);

  const reportQuery = useQuery({
    ...operations.problemsReport.queryOptions(COUNTS_ONLY_INPUT),
    select: (result) => {
      if (!isProblemsCount(result))
        throw new Error("The integrity scan did not return counts.");
      return result;
    },
  });

  const report = reportQuery.data;
  const incompleteSet = useMemo(
    () => new Set<ProblemKey>(report?.incompleteTypes ?? []),
    [report?.incompleteTypes],
  );

  const buildRows = (keys: readonly ProblemKey[]): ScorecardRow[] => {
    if (!report) return [];
    return keys.map((key) => {
      const def = INTEGRITY_SCORECARD_CHECKS[key];
      const skipped = Boolean(def.skippedInCountsOnly);
      const timedOut = !skipped && incompleteSet.has(key);
      return {
        key,
        def,
        count: skipped ? 0 : report.byType[key],
        timedOut,
        skipped,
      };
    });
  };

  const invariantRows = buildRows(INVARIANT_KEYS);
  const hygieneRows = buildRows(HYGIENE_KEYS);
  const coverageRows = buildRows(COVERAGE_KEYS);

  const invariantTotal = invariantRows.reduce(
    (sum, row) => sum + (row.timedOut || row.skipped ? 0 : row.count),
    0,
  );
  const invariantFailing = invariantRows.filter(
    (row) => !row.timedOut && !row.skipped && row.count > 0,
  ).length;
  const invariantHealthy = invariantRows.filter(
    (row) => !row.timedOut && !row.skipped && row.count === 0,
  ).length;

  const hygieneTotal = hygieneRows.reduce(
    (sum, row) => sum + (row.timedOut || row.skipped ? 0 : row.count),
    0,
  );
  const hygieneClear = hygieneRows.filter(
    (row) => !row.timedOut && !row.skipped && row.count === 0,
  ).length;
  const invariantTimedOut = invariantRows.some((row) => row.timedOut);
  const hygieneTimedOut = hygieneRows.some((row) => row.timedOut);
  const hygieneOpen = hygieneRows.filter(
    (row) => !row.timedOut && !row.skipped && row.count > 0,
  ).length;

  const filterRows = (rows: readonly ScorecardRow[]) =>
    nonZeroOnly ? rows.filter((row) => row.count > 0 || row.timedOut) : rows;

  const visibleInvariants = filterRows(invariantRows);
  const visibleHygiene = filterRows(hygieneRows);
  const visibleCoverage = filterRows(coverageRows);

  const handleRefresh = () => {
    void reportQuery.refetch();
    onRepaired();
  };

  return (
    <Section
      headingAs="h2"
      title="Integrity scorecard"
      caption="Live invariant and data-quality counters from problems.report."
      actions={
        <Row gap="xs" align="center">
          <Button
            type="button"
            size="sm"
            variant={nonZeroOnly ? "secondary" : "outline"}
            aria-pressed={nonZeroOnly}
            onClick={() => setNonZeroOnly((prev) => !prev)}
          >
            Non-zero only
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={reportQuery.isFetching}
            onClick={handleRefresh}
          >
            <RefreshIcon className="size-3.5" />
            {reportQuery.isFetching ? "Refreshing…" : "Refresh"}
          </Button>
        </Row>
      }
    >
      {reportQuery.isError ? (
        <QueryError query={reportQuery} title="integrity scorecard" />
      ) : reportQuery.isLoading || !report ? (
        <Stack gap="xs" aria-busy="true" aria-label="Loading integrity counts">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-2/3" />
        </Stack>
      ) : (
        <Stack gap="lg">
          <KeyNumbers
            layout="strip"
            label="Integrity summary"
            items={[
              {
                id: "invariants",
                label: "Hard invariants",
                value: formatCount(invariantTotal),
                tone:
                  invariantTotal > 0
                    ? "destructive"
                    : invariantTimedOut
                      ? "warning"
                      : "positive",
                context:
                  invariantFailing > 0
                    ? `${formatCount(invariantFailing)} of ${formatCount(invariantRows.length)} failing`
                    : `${formatCount(invariantHealthy)}/${formatCount(invariantRows.length)} healthy`,
              },
              {
                id: "hygiene",
                label: "Hygiene defects",
                value: formatCount(hygieneTotal),
                tone:
                  hygieneTotal > 0 || hygieneTimedOut ? "warning" : "positive",
                context:
                  hygieneOpen > 0
                    ? `${formatCount(hygieneOpen)} of ${formatCount(hygieneRows.length)} open`
                    : `${formatCount(hygieneClear)}/${formatCount(hygieneRows.length)} clear`,
              },
              {
                id: "coverage",
                label: "Coverage backlog",
                value: formatCount(report.coverageTotal),
                context: "Standing worklists",
              },
              {
                id: "total-defects",
                label: "Total defects",
                value: formatCount(report.total),
                tone:
                  report.total === 0
                    ? incompleteSet.size > 0
                      ? "warning"
                      : "positive"
                    : invariantTotal > 0
                      ? "destructive"
                      : "warning",
                context:
                  incompleteSet.size > 0
                    ? `Lower bound (${formatCount(incompleteSet.size)} timed out)`
                    : "All fast and coverage checks",
              },
            ]}
          />

          {incompleteSet.size > 0 ? (
            <Panel tone="muted" className="text-xs text-warning-ink">
              Some detectors timed out during this scan (
              {[...incompleteSet].join(", ")}). Their counts are omitted from
              totals; refresh to retry.
            </Panel>
          ) : null}

          <Section
            headingAs="h3"
            compact
            title="Hard integrity invariants"
            count={
              invariantFailing > 0
                ? `${formatCount(invariantTotal)} violations`
                : `${formatCount(invariantHealthy)}/${formatCount(invariantRows.length)} healthy`
            }
            caption="Structural and financial invariants that must remain at zero."
          >
            <ScorecardTable
              ariaLabel="Hard integrity invariants"
              rows={visibleInvariants}
              emptyMessage="All hard integrity invariants are healthy."
              repairOp={operations.repairReferentialLiveness}
              onInspectReferentialLiveness={onInspectReferentialLiveness}
              onRepaired={handleRefresh}
            />
          </Section>

          <Section
            headingAs="h3"
            compact
            title="Data quality and hygiene"
            count={
              hygieneOpen > 0
                ? `${formatCount(hygieneTotal)} open`
                : `${formatCount(hygieneClear)}/${formatCount(hygieneRows.length)} clear`
            }
            caption="Deduplication, orphan cleanup, fulfillment anomalies, and conversion gaps."
          >
            <ScorecardTable
              ariaLabel="Data quality and hygiene"
              rows={visibleHygiene}
              emptyMessage="All data-quality and hygiene checks are clear."
              repairOp={operations.repairReferentialLiveness}
              onRepaired={handleRefresh}
            />
          </Section>

          <Section
            headingAs="h3"
            compact
            title="Coverage backlogs"
            count={formatCount(report.coverageTotal)}
            caption="Standing enrichment populations tracked separately from defects."
          >
            <ScorecardTable
              ariaLabel="Coverage backlogs"
              rows={visibleCoverage}
              emptyMessage="No non-zero coverage backlogs."
              repairOp={operations.repairReferentialLiveness}
              onRepaired={handleRefresh}
            />
          </Section>
        </Stack>
      )}
    </Section>
  );
}
