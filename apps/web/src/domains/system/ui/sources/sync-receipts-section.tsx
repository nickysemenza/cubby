import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useMemo, type ComponentProps } from "react";

import type { MemberScope } from "~/domains/ledger-party/ui/member-scope";
import { formatCount } from "~/lib/number-format";
import type { Fact } from "~/ui/domain/facts";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { HouseholdFacts, PagedTable } from "./paged-table";
import { SourceDaysChart } from "./source-days-chart";

type DaysChart = ComponentProps<typeof SourceDaysChart>;
type Receipt = { ledgerPartyId: LedgerPartyShortcode | null };

const receiptOwner = (row: Receipt) => row.ledgerPartyId;

function syncCountFact(
  label: string,
  count: number,
  { title, tone }: Pick<Fact, "title" | "tone"> = {},
): Fact {
  return {
    label,
    title,
    value: formatCount(count),
    className: "font-mono tabular-nums",
    tone: count ? tone : undefined,
  };
}

type ReceiptsTable<Row extends Receipt> = ComponentProps<
  typeof PagedTable<Row>
>;

/** Define the shared chart, household totals, and member-filtered receipt list. */
export function createSyncReceiptsSection<Timeline, Row extends Receipt>({
  title,
  caption,
  chart,
  counts,
  timestamp,
  rows,
  columns,
  getRowId,
  ariaLabel,
  emptyState,
}: Pick<ReceiptsTable<Row>, "getRowId" | "ariaLabel" | "emptyState"> & {
  title: string;
  caption?: string;
  chart: Pick<DaysChart, "source" | "noun">;
  counts: (
    timeline: Timeline,
  ) => readonly [
    label: string,
    count: number,
    options?: Pick<Fact, "title" | "tone">,
  ][];
  timestamp: (timeline: Timeline) => Fact;
  rows: (timeline: Timeline) => readonly Row[];
  columns: (scope: MemberScope) => ReceiptsTable<Row>["columns"];
}) {
  return function SyncReceiptsSection({
    timeline,
    scope,
    days,
  }: {
    timeline: Timeline;
    scope: MemberScope;
    /** Draws the daily chart; omit where only the receipts fit. */
    days?: DaysChart["entries"];
  }) {
    const receiptColumns = useMemo(() => columns(scope), [scope]);
    return (
      <Section headingAs="h2" title={title} caption={caption}>
        <Stack gap="md">
          <SourceDaysChart {...chart} entries={days} scope={scope} />
          <HouseholdFacts
            facts={[
              ...counts(timeline).map((count) => syncCountFact(...count)),
              timestamp(timeline),
            ]}
          />
          <PagedTable
            rows={rows(timeline)}
            columns={receiptColumns}
            scope={scope}
            ownersOf={receiptOwner}
            getRowId={getRowId}
            initialSorting={[{ id: "completed", desc: true }]}
            ariaLabel={ariaLabel}
            emptyState={emptyState}
            withoutImages="Rows are sync receipts, not records."
          />
        </Stack>
      </Section>
    );
  };
}
