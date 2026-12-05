import type { SourcesOverview } from "@cubby/schemas/observability";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { Link } from "@tanstack/react-router";

import { formatCount, formatPercent } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-table/static-table";
import { countedProgress, ProgressMeter } from "~/ui/feedback/progress-meter";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { Facts } from "~/ui/records/facts";

type Data = NonNullable<SourcesOverview["data"]>;
type VendorFunnel = Data["vendorFunnels"][number];
type DriftAlert = Data["templateDriftAlerts"][number];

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
    <section
      aria-label="Template drift alerts"
      className="rounded-sm border border-warning bg-warning-surface px-3 py-2 text-sm"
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
    </section>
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
              <Link
                to="/vendors/$shortcode"
                params={{ shortcode: row.vendorShortcode }}
                className="text-link hover:underline"
              >
                {row.vendorName}
              </Link>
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
        <VendorScorecard
          vendors={data.vendorFunnels}
          overlapNote={data.vendorOverlapNote}
        />
      </Stack>
    </Section>
  );
}
