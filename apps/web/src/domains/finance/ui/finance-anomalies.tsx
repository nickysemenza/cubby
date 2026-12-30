import { FINANCE_ANOMALY_WINDOWS as WINDOWS } from "@cubby/schemas/observability";
import type {
  FinanceAnomalies as Anomalies,
  FinanceAnomaliesInput,
} from "@cubby/schemas/observability";
import type {
  PlotSeriesRequest,
  PlotSparklinesOutput,
} from "@cubby/schemas/plot";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { householdLocalDate } from "~/lib/household-date";
import { formatCount, formatPercent } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  SparkRange,
  SparkTrend,
  trailingYear,
  useSparklines,
} from "./spending-sparks";

/**
 * Rows each group draws before "Show more". A household with years of
 * history can carry thousands of unsettled rows; drawing them all buried the
 * category charts under a page tens of thousands of pixels tall.
 */
const GROUP_PAGE_SIZE = 10;

const money = (cents: number) => (
  <CurrencyValue value={cents / 100} tone={false} interactive={false} />
);

function Group<T>({
  title,
  caption,
  items,
  render,
}: {
  title: string;
  caption: string;
  items: readonly T[];
  render: (item: T) => ReactNode;
}) {
  const [limit, setLimit] = useState(GROUP_PAGE_SIZE);
  if (items.length === 0) return null;
  const remaining = items.length - limit;
  return (
    <Section
      headingAs="h3"
      compact
      title={title}
      count={formatCount(items.length)}
      caption={caption}
    >
      <RecordList aria-label={title}>
        {items.slice(0, limit).map(render)}
      </RecordList>
      {remaining > 0 ? (
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => setLimit((current) => current + GROUP_PAGE_SIZE * 5)}
        >
          Show {formatCount(Math.min(remaining, GROUP_PAGE_SIZE * 5))} more of{" "}
          {formatCount(remaining)}
        </Button>
      ) : null}
    </Section>
  );
}

function RowTrend({
  sparks,
  id,
  name,
  children,
}: {
  sparks: PlotSparklinesOutput | undefined;
  id: string;
  name: string;
  children: ReactNode;
}) {
  const entry = sparks?.seriesById[id];
  return (
    <span className="flex items-center gap-3">
      {entry ? (
        <span className="hidden items-center gap-2 sm:flex">
          <SparkTrend
            entry={entry}
            data={sparks}
            label={`${name} net spend, last 12 months`}
          />
          <SparkRange
            entry={entry}
            unit={sparks?.unit}
            label={`${name} monthly`}
          />
        </span>
      ) : null}
      {children}
    </span>
  );
}

function AnomalyGroups({
  data,
  sparkFilters,
}: {
  data: Anomalies;
  sparkFilters?: PlotSeriesRequest["filters"];
}) {
  const window = trailingYear(householdLocalDate());
  const categorySparks = useSparklines({
    metric: "expense.spending_net",
    dimension: "spendingCategory",
    categoryMode: "exact",
    ids: data.categorySpikes.map((spike) => spike.categoryShortcode),
    filters: sparkFilters,
    ...window,
  }).data;
  const vendorSparks = useSparklines({
    metric: "expense.spending_net",
    dimension: "vendor",
    ids: data.missingRecurringBills.map((bill) => bill.vendorShortcode),
    filters: sparkFilters,
    ...window,
  }).data;
  const total =
    data.missingRecurringBills.length +
    data.categorySpikes.length +
    data.unsettledPurchases.length +
    data.unmatchedSettlements.length;
  if (total === 0)
    return <EmptyState size="inline">No anomalies detected</EmptyState>;
  // One tally per check; a clear check stays on the strip, muted, so the
  // reader sees what was checked as well as what tripped.
  const tally = (label: string, count: number, context: string) => ({
    label,
    value: formatCount(count),
    tone: count > 0 ? ("warning" as const) : ("muted" as const),
    context,
  });
  return (
    <Stack gap="md">
      <KeyNumbers
        layout="strip"
        label="Anomaly counts"
        items={[
          tally(
            "Missing bills",
            data.missingRecurringBills.length,
            "Past the expected date",
          ),
          tally(
            "Spending spikes",
            data.categorySpikes.length,
            `Last ${WINDOWS.spikeDays} days vs ${WINDOWS.spikeBaselineMonths} months`,
          ),
          tally(
            "Unsettled purchases",
            data.unsettledPurchases.length,
            `No settlement after ${WINDOWS.unsettledAfterDays} days`,
          ),
          tally(
            "Unmatched settlements",
            data.unmatchedSettlements.length,
            `No purchase after ${WINDOWS.unmatchedAfterDays} days`,
          ),
        ]}
      />
      <Group
        title="Missing recurring bills"
        items={data.missingRecurringBills}
        caption="Vendors billed on a cadence that has not billed this cycle."
        render={(bill) => (
          <RecordRow
            key={bill.vendorShortcode}
            primary={
              <EntityRefLink
                entity="vendor"
                id={bill.vendorShortcode}
                name={bill.vendorName}
              />
            }
            secondary={`Every ${formatCount(bill.cadenceDays)} days · ${formatCount(Math.max(0, bill.daysSinceLast - bill.cadenceDays))} days overdue`}
            trailing={
              <RowTrend
                sparks={vendorSparks}
                id={bill.vendorShortcode}
                name={bill.vendorName}
              >
                <span>typically {money(bill.typicalCents)}</span>
              </RowTrend>
            }
          />
        )}
      />
      <Group
        title="Spending spikes"
        items={data.categorySpikes}
        caption={`Categories whose last ${WINDOWS.spikeDays} days run above their trailing ${WINDOWS.spikeBaselineMonths}-month band.`}
        render={(spike) => (
          <RecordRow
            key={spike.categoryShortcode}
            primary={
              <EntityRefLink
                entity="spendingCategory"
                id={spike.categoryShortcode}
                name={spike.categoryName}
              />
            }
            secondary={
              <>
                {money(spike.current30dCents)} in {WINDOWS.spikeDays} days vs{" "}
                {money(spike.trailingAvgCents)} average
              </>
            }
            trailing={
              <RowTrend
                sparks={categorySparks}
                id={spike.categoryShortcode}
                name={spike.categoryName}
              >
                <span className="font-mono text-xs font-medium text-warning-ink tabular-nums">
                  +{formatPercent(spike.deltaPct / 100)}
                </span>
              </RowTrend>
            }
          />
        )}
      />
      <Group
        title="Unsettled purchases"
        items={data.unsettledPurchases}
        caption={`Purchases with no bank settlement after ${WINDOWS.unsettledAfterDays} days.`}
        render={(purchase) => (
          <RecordRow
            key={purchase.purchaseShortcode}
            primary={
              <EntityRefLink
                entity="purchase"
                id={purchase.purchaseShortcode}
                name={purchase.vendorName}
              />
            }
            secondary={`Bought ${formatCalendarDay(purchase.purchasedAt, "monthDay")} · open ${formatCount(purchase.daysOpen)} days`}
            trailing={money(purchase.totalCents)}
          />
        )}
      />
      <Group
        title="Unmatched settlements"
        items={data.unmatchedSettlements}
        caption={`Bank charges with no Purchase after ${WINDOWS.unmatchedAfterDays} days.`}
        render={(settlement) => (
          <RecordRow
            key={settlement.transactionShortcode}
            primary={
              <EntityRefLink
                entity="financialTransaction"
                id={settlement.transactionShortcode}
                name={settlement.description}
              />
            }
            secondary={`Posted ${formatCalendarDay(settlement.postedAt, "monthDay")} · open ${formatCount(settlement.daysOpen)} days`}
            trailing={money(settlement.amountCents)}
          />
        )}
      />
    </Stack>
  );
}

/**
 * Deterministic money checks from household records: recurring bills that
 * did not arrive, category spikes, and purchases and bank charges that never
 * met. Empty groups are left out; a clean ledger says so in one line.
 */
export function FinanceAnomalies({
  attribution,
  scopeLabel,
}: {
  attribution?: FinanceAnomaliesInput;
  scopeLabel?: string;
} = {}) {
  const read = useQuery(
    observability.financeAnomalies.queryOptions(attribution ?? {}),
  );
  const hasParties = Boolean(
    attribution?.attributionParties &&
    attribution.attributionParties.length > 0,
  );
  const sparkFilters: PlotSeriesRequest["filters"] =
    hasParties ||
    attribution?.attributionRole === "funder" ||
    attribution?.effectiveHouseholdSplit
      ? {
          ...(hasParties
            ? attribution?.attributionRole === "funder"
              ? { funders: attribution.attributionParties }
              : { beneficiaries: attribution?.attributionParties }
            : attribution?.attributionRole === "funder"
              ? { attributionRole: "funder" as const }
              : {}),
          ...(attribution?.effectiveHouseholdSplit
            ? { effectiveHouseholdSplit: true }
            : {}),
        }
      : undefined;
  return (
    <Section
      headingAs="h2"
      title="Anomalies"
      caption={
        scopeLabel
          ? `Scoped to ${scopeLabel} · unmatched bank settlements stay household-wide.`
          : "Checks that read only household records."
      }
    >
      {read.isPending ? (
        <RecordList aria-label="Anomalies" state={{ status: "pending" }} />
      ) : read.isError ? (
        <QueryError query={read} title="finance anomalies" />
      ) : (
        <AnomalyGroups data={read.data} sparkFilters={sparkFilters} />
      )}
    </Section>
  );
}
