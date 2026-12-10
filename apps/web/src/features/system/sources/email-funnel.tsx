import type { SourcesOverview } from "@cubby/schemas/observability";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCompactRelative } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatCount, formatPercent } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Panel } from "~/ui/surfaces/panel";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Data = NonNullable<SourcesOverview["data"]>;
type VendorFunnel = Data["vendorFunnels"][number];
type DriftAlert = Data["templateDriftAlerts"][number];
type MailImportQueue = Data["mailImportQueue"];

const MONO = "font-mono tabular-nums whitespace-nowrap";
const NUM = `${MONO} text-right`;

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

const VENDOR_STAGES = [
  ["known", "Known"],
  ["related", "Related"],
  ["disregarded", "Disregarded"],
  ["previewReady", "Preview"],
  ["accepted", "Accepted"],
  ["linked", "Linked"],
  ["failed", "Failed"],
  ["unattributedCount", "Unattributed"],
] as const satisfies readonly (readonly [keyof VendorFunnel, string])[];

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
        Template drift · {alerts.length}{" "}
        {alerts.length === 1 ? "Vendor" : "Vendors"}
      </p>
      <ul className="mt-1 space-y-0.5">
        {alerts.map((alert) => (
          <li key={alert.vendorShortcode} className="flex flex-wrap gap-x-2">
            <span className="font-medium">{alert.vendorName}</span>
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

function VendorScorecard({
  vendors,
  overlapNote,
}: {
  vendors: readonly VendorFunnel[];
  overlapNote: string;
}) {
  return (
    <Section
      headingAs="h3"
      compact
      title="Per-Vendor funnel"
      count={vendors.length}
      caption={overlapNote}
    >
      <StaticTable
        rows={vendors}
        rowKey={(row) => row.vendorShortcode}
        className="min-w-3xl"
        emptyMessage="No Vendor has attributed Email yet."
        columns={[
          {
            id: "vendor",
            header: "Vendor",
            rowHeader: true,
            cell: (row) => (
              <EntityRefLink
                entity="vendor"
                id={row.vendorShortcode}
                name={row.vendorName}
              />
            ),
          },
          ...VENDOR_STAGES.map(([key, header]) => ({
            id: key,
            header,
            headClassName: "text-right",
            cellClassName: NUM,
            cell: (row: VendorFunnel) => formatCount(row[key]),
          })),
          {
            id: "progress",
            header: "Linked of related",
            cell: (row) => (
              <ProgressMeter
                variant="row"
                value={countedProgress({
                  done: row.linked,
                  failed: row.failed,
                  total: row.related,
                  unit: "emails",
                })}
              />
            ),
          },
        ]}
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
      : [`${queue.lastHourAvgEmailsPerRun}/run`]),
    ...(queue.lastHourMedianDurationSec === null
      ? []
      : [`${formatDuration(queue.lastHourMedianDurationSec * 1000)} median`]),
  ].join(" · ");
}

/** Mail import's live queue: what waits, what researches, and recent throughput. */
function ImportQueue({ queue }: { queue: MailImportQueue }) {
  const now = Date.now();
  const readyAge =
    queue.readyToImport > 0 && queue.newestReadyReceivedAt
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

/** Source-grain Email intake: one distinct count per stage, then each Vendor's share. */
export function EmailFunnel({ data }: { data: Data }) {
  const funnel = data.globalEmailFunnel;
  return (
    <Section
      headingAs="h2"
      title="Email intake"
      caption={funnel.approximateInboxNote}
    >
      <Stack gap="md">
        <ProgressMeter
          value={countedProgress({
            done: funnel.linked,
            failed: funnel.failed,
            active: funnel.pending,
            total: funnel.related,
            unit: "order-related emails linked",
          })}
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
        <VendorScorecard
          vendors={data.vendorFunnels}
          overlapNote={data.vendorOverlapNote}
        />
      </Stack>
    </Section>
  );
}
