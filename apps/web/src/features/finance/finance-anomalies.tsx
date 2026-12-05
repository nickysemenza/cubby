import type { FinanceAnomalies as Anomalies } from "@cubby/schemas/observability";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { entityDetailParams } from "~/entity/entities";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatPercent } from "~/lib/number-format";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { RecordList, RecordRow } from "~/ui/records/record-list";
import { CurrencyValue } from "~/ui/values/currency-value";

export const financeAnomaliesQueryOptions = () =>
  observability.financeAnomalies.queryOptions({});

const link = "text-link hover:underline";

const money = (cents: number) => (
  <CurrencyValue value={cents / 100} tone={false} interactive={false} />
);

function Group({
  title,
  count,
  caption,
  children,
}: {
  title: string;
  count: number;
  caption: string;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <Section
      headingAs="h3"
      compact
      title={title}
      count={formatCount(count)}
      caption={caption}
    >
      <RecordList aria-label={title}>{children}</RecordList>
    </Section>
  );
}

function AnomalyGroups({ data }: { data: Anomalies }) {
  const total =
    data.missingRecurringBills.length +
    data.categorySpikes.length +
    data.unsettledPurchases.length +
    data.unmatchedSettlements.length;
  if (total === 0)
    return <EmptyState size="inline">No anomalies detected</EmptyState>;
  return (
    <Stack gap="md">
      <Group
        title="Missing recurring bills"
        count={data.missingRecurringBills.length}
        caption="Vendors billed on a cadence that has not billed this cycle."
      >
        {data.missingRecurringBills.map((bill) => (
          <RecordRow
            key={bill.vendorShortcode}
            primary={
              <Link
                to="/vendors/$shortcode"
                params={entityDetailParams(bill.vendorShortcode)}
                className={link}
              >
                {bill.vendorName}
              </Link>
            }
            secondary={`Every ${formatCount(bill.cadenceDays)} days · ${formatCount(Math.max(0, bill.daysSinceLast - bill.cadenceDays))} days overdue`}
            trailing={<>typically {money(bill.typicalCents)}</>}
          />
        ))}
      </Group>
      <Group
        title="Spending spikes"
        count={data.categorySpikes.length}
        caption="Categories whose last 30 days run above their trailing 3-month band."
      >
        {data.categorySpikes.map((spike) => (
          <RecordRow
            key={spike.categoryShortcode}
            primary={
              <Link
                to="/spending-categories/$shortcode"
                params={entityDetailParams(spike.categoryShortcode)}
                className={link}
              >
                {spike.categoryName}
              </Link>
            }
            secondary={
              <>
                {money(spike.current30dCents)} in 30 days vs{" "}
                {money(spike.trailingAvgCents)} average
              </>
            }
            trailing={
              <span className="font-mono text-xs text-warning-ink tabular-nums">
                +{formatPercent(spike.deltaPct / 100)}
              </span>
            }
          />
        ))}
      </Group>
      <Group
        title="Unsettled purchases"
        count={data.unsettledPurchases.length}
        caption="Purchases with no bank settlement after 14 days."
      >
        {data.unsettledPurchases.map((purchase) => (
          <RecordRow
            key={purchase.purchaseShortcode}
            primary={
              <Link
                to="/purchases/$shortcode"
                params={entityDetailParams(purchase.purchaseShortcode)}
                className={link}
              >
                {purchase.vendorName}
              </Link>
            }
            secondary={`Bought ${formatCalendarDay(purchase.purchasedAt, "monthDay")} · open ${formatCount(purchase.daysOpen)} days`}
            trailing={money(purchase.totalCents)}
          />
        ))}
      </Group>
      <Group
        title="Unmatched settlements"
        count={data.unmatchedSettlements.length}
        caption="Bank charges with no Purchase after 7 days."
      >
        {data.unmatchedSettlements.map((settlement) => (
          <RecordRow
            key={settlement.transactionShortcode}
            primary={
              <Link
                to="/financial-transactions/$shortcode"
                params={entityDetailParams(settlement.transactionShortcode)}
                className={link}
              >
                {settlement.description}
              </Link>
            }
            secondary={`Posted ${formatCalendarDay(settlement.postedAt, "monthDay")} · open ${formatCount(settlement.daysOpen)} days`}
            trailing={money(settlement.amountCents)}
          />
        ))}
      </Group>
    </Stack>
  );
}

/**
 * Deterministic money checks from household records: recurring bills that
 * did not arrive, category spikes, and purchases and bank charges that never
 * met. Empty groups are left out; a clean ledger says so in one line.
 */
export function FinanceAnomalies() {
  const read = useQuery(financeAnomaliesQueryOptions());
  return (
    <Section
      headingAs="h2"
      title="Anomalies"
      caption="Checks that read only household records."
    >
      {read.isPending ? (
        <RecordList aria-label="Anomalies" state={{ status: "pending" }} />
      ) : read.isError ? (
        <ErrorDisplay
          error={read.error}
          title="finance anomalies"
          onRetry={() => void read.refetch()}
        />
      ) : (
        <AnomalyGroups data={read.data} />
      )}
    </Section>
  );
}
