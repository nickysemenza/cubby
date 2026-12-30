import type { SourcesOverview } from "@cubby/schemas/observability";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import RTable from "~/entity/table/table";
import { formatCompactRelative } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount, formatPercent } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { useLocalTable } from "~/ui/data-ink/table/use-local-table";
import { Facts } from "~/ui/domain/facts";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Panel } from "~/ui/surfaces/panel";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Data = NonNullable<SourcesOverview["data"]>;
type VendorFunnel = Data["vendorFunnels"][number];
type DriftAlert = Data["templateDriftAlerts"][number];
type MailImportQueue = Data["mailImportQueue"];

const MONO = "font-mono tabular-nums whitespace-nowrap";

/** Distinct Email stage counts in pipeline order. */
const GLOBAL_STAGES = [
  ["known", "Known"],
  ["related", "Order-related"],
  ["disregarded", "Disregarded"],
  ["bodyDropped", "Body dropped"],
  ["previewReady", "Preview ready"],
  ["previewSkipped", "Preview skipped"],
  ["accepted", "Accepted"],
  ["linked", "Linked"],
  ["failed", "Failed"],
  ["pending", "Pending"],
  ["unsettled", "Unsettled"],
] as const satisfies readonly (readonly [
  keyof Data["globalEmailFunnel"],
  string,
])[];

/** Vendors whose skip rate spiked while bank or Shop orders kept arriving. */
export function TemplateDriftAlerts({
  alerts,
}: {
  alerts: readonly DriftAlert[];
}) {
  if (!alerts.length) return null;
  return (
    <Panel
      tone="warning"
      className="text-sm"
      render={<section aria-label="Template drift alerts" />}
    >
      <p className="flex items-center gap-1.5 font-semibold text-warning-ink">
        <WarningIcon aria-hidden weight="bold" className="size-3.5" />
        Template drift · {formatCount(alerts.length)}{" "}
        {alerts.length === 1 ? "Vendor" : "Vendors"}
      </p>
      <ul className="mt-1 space-y-0.5">
        {alerts.map((alert) => (
          <li key={alert.vendorShortcode} className="flex flex-wrap gap-x-2">
            <EntityRefLink
              entity="vendor"
              id={alert.vendorShortcode}
              name={alert.vendorName}
            />
            <span className={MONO}>
              skip {formatPercent(alert.baselineSkipRate)} →{" "}
              {formatPercent(alert.recentSkipRate)}
            </span>
            <span className="text-muted-foreground">
              {formatCount(alert.independentOrderCount)} bank/Shop orders still
              arriving · {alert.reason}
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const vendorHelper = createCubbyColumnHelper<VendorFunnel>();

const unlinkedOf = (row: VendorFunnel) => Math.max(0, row.related - row.linked);
const hasVendorIssue = (row: VendorFunnel) =>
  row.failed > 0 || unlinkedOf(row) > 0;
const hasRelatedOrFailed = (row: VendorFunnel) =>
  row.related > 0 || row.failed > 0;

const NUMERIC_FUNNEL_COLUMNS = [
  ["linked", "Linked", 80],
  ["related", "Related", 85],
  ["known", "Known", 80],
  ["previewReady", "Preview", 80],
  ["accepted", "Accepted", 85],
  ["unattributedCount", "Unattributed", 100],
] as const satisfies readonly (readonly [
  (
    | "linked"
    | "related"
    | "known"
    | "previewReady"
    | "accepted"
    | "unattributedCount"
  ),
  string,
  number,
])[];

function LinkedEmailsMeter({
  linked,
  failed,
  related,
  pending,
  variant,
  unit,
  relatedNoun,
  linkedSuffix,
}: {
  linked: number;
  failed: number;
  related: number;
  pending?: number;
  variant?: "row";
  unit: string;
  relatedNoun: string;
  linkedSuffix?: string;
}) {
  const exceeds = linked > related;
  return (
    <ProgressMeter
      variant={variant}
      value={countedProgress({
        done: exceeds ? related : linked,
        failed,
        ...(pending !== undefined ? { active: pending } : {}),
        total: related,
        unit,
      })}
      label={
        exceeds ? (
          <>
            <b className="font-medium text-foreground">{formatCount(linked)}</b>{" "}
            linked across {formatCount(related)} {relatedNoun}
          </>
        ) : (
          <>
            <b className="font-medium text-foreground">{formatCount(linked)}</b>{" "}
            of {formatCount(related)} {relatedNoun}
            {linkedSuffix ? ` ${linkedSuffix}` : ""}
          </>
        )
      }
    />
  );
}

const vendorFunnelColumns = createCubbyColumnCollection<VendorFunnel>((add) => {
  add(
    vendorHelper.accessor("vendorName", {
      id: "vendor",
      header: "Vendor",
      size: 200,
      meta: attachCubbyColumnMeta<VendorFunnel>({
        entityColumnRole: "identity",
      }),
      cell: ({ row }) => (
        <EntityRefLink
          entity="vendor"
          id={row.original.vendorShortcode}
          name={row.original.vendorName}
        />
      ),
    }),
  );
  add(
    vendorHelper.accessor("failed", {
      id: "failed",
      header: "Failed",
      size: 80,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<VendorFunnel>({ numeric: true }),
      cell: ({ getValue }) => {
        const value = getValue();
        return value > 0 ? (
          <span className="font-medium text-warning-ink">
            {formatCount(value)}
          </span>
        ) : (
          <span className="text-muted-foreground">0</span>
        );
      },
    }),
  );
  add(
    vendorHelper.accessor(unlinkedOf, {
      id: "unlinked",
      header: "Unlinked",
      size: 90,
      sortDescFirst: true,
      meta: attachCubbyColumnMeta<VendorFunnel>({ numeric: true }),
      cell: ({ getValue }) => {
        const value = getValue();
        return value > 0 ? (
          <span>{formatCount(value)}</span>
        ) : (
          <span className="text-muted-foreground">0</span>
        );
      },
    }),
  );
  for (const [key, header, size] of NUMERIC_FUNNEL_COLUMNS) {
    add(
      vendorHelper.accessor(key, {
        id: key,
        header,
        size,
        sortDescFirst: true,
        meta: attachCubbyColumnMeta<VendorFunnel>({ numeric: true }),
        cell: ({ getValue }) => formatCount(getValue()),
      }),
    );
  }
  add(
    vendorHelper.accessor(
      (row) => (row.related > 0 ? row.linked / row.related : -1),
      {
        id: "progress",
        header: "Linked of related",
        size: 190,
        sortDescFirst: true,
        cell: ({ row }) => {
          const { linked, failed, related } = row.original;
          return (
            <LinkedEmailsMeter
              variant="row"
              linked={linked}
              failed={failed}
              related={related}
              unit="emails"
              relatedNoun="emails"
            />
          );
        },
      },
    ),
  );
});

const vendorFunnelSearch = {
  text: (row: VendorFunnel) => `${row.vendorName} ${row.vendorShortcode}`,
  placeholder: "Search vendors…",
};

/** Sortable, filterable RTable of per-vendor email intake, hiding vendors with no related or failed emails by default. */
export function VendorFunnelTable({
  vendors,
  overlapNote,
}: {
  vendors: readonly VendorFunnel[];
  overlapNote: string;
}) {
  const [showZero, setShowZero] = useState(false);
  const [issuesOnly, setIssuesOnly] = useState(false);

  const zeroCount = useMemo(
    () => vendors.filter((row) => !hasRelatedOrFailed(row)).length,
    [vendors],
  );
  const issueCount = useMemo(
    () => vendors.filter(hasVendorIssue).length,
    [vendors],
  );

  const rows = useMemo(() => {
    return vendors.filter((row) => {
      if (issuesOnly) return hasVendorIssue(row);
      if (!showZero) return hasRelatedOrFailed(row);
      return true;
    });
  }, [vendors, showZero, issuesOnly]);

  const table = useLocalTable({
    rows,
    columns: vendorFunnelColumns,
    getRowId: (row) => row.vendorShortcode,
    initialSorting: [
      { id: "failed", desc: true },
      { id: "unlinked", desc: true },
    ],
    search: vendorFunnelSearch,
  });

  return (
    <Section
      headingAs="h3"
      compact
      title="Per-Vendor funnel"
      count={rows.length}
      caption={`${overlapNote} Single-vendor detail also lives in each Vendor's Operator inspector.`}
    >
      <RTable
        table={table}
        embedded
        showColumnMenu
        ariaLabel="Per-Vendor email funnel"
        emptyState="No Vendor matches this filter."
        withoutImages="Rows summarize per-vendor email intake counts."
        additionalToolbarContent={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={issuesOnly ? "secondary" : "outline"}
              aria-pressed={issuesOnly}
              onClick={() => setIssuesOnly((prev) => !prev)}
            >
              Failed or unlinked ({formatCount(issueCount)})
            </Button>
            {zeroCount > 0 && !issuesOnly ? (
              <Button
                type="button"
                size="sm"
                variant={showZero ? "secondary" : "outline"}
                aria-pressed={showZero}
                onClick={() => setShowZero((prev) => !prev)}
              >
                {showZero
                  ? `Showing ${formatCount(zeroCount)} with no related or failed`
                  : `+ ${formatCount(zeroCount)} with no related or failed`}
              </Button>
            ) : null}
          </div>
        }
      />
    </Section>
  );
}

/** "12 emails · 3 runs · 4/run · 2m 5s median" for the last hour's completed Mail imports. */
function lastHourThroughput(queue: MailImportQueue) {
  if (queue.lastHourCompletedRuns === 0) return "No completed runs";
  return [
    `${formatCount(queue.lastHourCompletedEmails)} ${queue.lastHourCompletedEmails === 1 ? "email" : "emails"}`,
    `${formatCount(queue.lastHourCompletedRuns)} ${queue.lastHourCompletedRuns === 1 ? "run" : "runs"}`,
    ...(queue.lastHourAvgEmailsPerRun === null
      ? []
      : [`${formatCount(queue.lastHourAvgEmailsPerRun, 1)}/run`]),
    ...(queue.lastHourMedianDurationSec === null
      ? []
      : [`${formatDuration(queue.lastHourMedianDurationSec * 1000)} median`]),
  ].join(" · ");
}

/** Mail import's live queue: what waits, what researches, and recent throughput. */
function ImportQueue({ queue }: { queue: MailImportQueue }) {
  const now = useDisplayNow();
  const readyAge =
    now !== undefined && queue.readyToImport > 0 && queue.newestReadyReceivedAt
      ? [
          `newest ${formatCompactRelative(queue.newestReadyReceivedAt, now)}`,
          ...(queue.oldestReadyReceivedAt
            ? [
                `oldest ${formatCompactRelative(queue.oldestReadyReceivedAt, now)}`,
              ]
            : []),
        ].join(" · ")
      : null;
  return (
    <Section headingAs="h3" compact title="Import queue">
      <Facts
        layout="inline"
        facts={[
          {
            id: "readyToImport",
            label: "Ready to import",
            value: readyAge
              ? `${formatCount(queue.readyToImport)} (${readyAge})`
              : formatCount(queue.readyToImport),
            className: "font-mono tabular-nums",
          },
          {
            id: "waitingClassification",
            label: "Waiting classification",
            value: formatCount(queue.waitingClassification),
            className: "font-mono tabular-nums",
          },
          {
            id: "researching",
            label: "Researching",
            value: formatCount(queue.researching),
            className: "font-mono tabular-nums",
          },
          {
            id: "activeRuns",
            label: "Active runs",
            value: `${formatCount(queue.activeRuns)} / ${formatCount(queue.maxActiveRuns)}`,
            ...(queue.activeRuns >= queue.maxActiveRuns
              ? { tone: "warning" as const }
              : {}),
            className: "font-mono tabular-nums",
          },
          {
            id: "lastHour",
            label: "Last hour",
            value: lastHourThroughput(queue),
            className: "font-mono tabular-nums",
          },
        ]}
      />
    </Section>
  );
}

export function EmailFunnelSummary({ data }: { data: Data }) {
  const funnel = data.globalEmailFunnel;
  return (
    <Section
      headingAs="h2"
      title="Email intake"
      caption={funnel.approximateInboxNote}
    >
      <Stack gap="md">
        <LinkedEmailsMeter
          linked={funnel.linked}
          failed={funnel.failed}
          pending={funnel.pending}
          related={funnel.related}
          unit="order-related emails linked"
          relatedNoun="order-related emails"
          linkedSuffix="linked"
        />
        <Facts
          layout="inline"
          facts={GLOBAL_STAGES.map(([key, label]) => ({
            id: key,
            label,
            value: formatCount(funnel[key]),
            className: "font-mono tabular-nums",
          }))}
        />
        <ImportQueue queue={data.mailImportQueue} />
      </Stack>
    </Section>
  );
}
