import type { SourcesOverview } from "@cubby/schemas/observability";

import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Grid } from "~/ui/surfaces/grid";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Data = NonNullable<SourcesOverview["data"]>;
type Bank = Data["bankBalanceSheet"];
type Attachments = Data["attachmentSearch"];

const NUM = "font-mono tabular-nums whitespace-nowrap text-right";

const BANK_STEPS = [
  ["declaredRows", "Declared CSV rows"],
  ["retainedMemberships", "Retained memberships"],
  ["uniqueOccurrences", "Unique occurrences"],
  ["acceptedTransactions", "Accepted transactions"],
  ["allocatedPurchases", "Allocated to Purchases"],
] as const satisfies readonly (readonly [keyof Bank, string])[];

/** Each step of bank import against the rows the files declared. */
function BankBalanceSheet({ bank }: { bank: Bank }) {
  const steps = BANK_STEPS.map(([key, label]) => ({
    key,
    label,
    count: bank[key],
  }));
  return (
    <Section headingAs="h2" title="Bank import balance">
      <Stack gap="sm">
        <StaticTable
          rows={steps}
          rowKey={(row) => row.key}
          aria-label="Bank import balance sheet"
          columns={[
            {
              id: "step",
              header: "Step",
              rowHeader: true,
              cell: (row) => row.label,
            },
            {
              id: "count",
              header: "Count",
              headClassName: "text-right",
              cellClassName: NUM,
              cell: (row) => formatCount(row.count),
            },
            {
              id: "share",
              header: "Of declared",
              cell: (row) => (
                <ProgressMeter
                  variant="row"
                  label={null}
                  value={countedProgress({
                    done: Math.min(row.count, bank.declaredRows),
                    total: bank.declaredRows,
                    unit: "rows",
                  })}
                />
              ),
            },
          ]}
        />
        <Facts
          layout="inline"
          facts={[
            {
              label: "Held or in review",
              value: formatCount(bank.heldOrReviewCount),
              className: "font-mono tabular-nums",
            },
            {
              label: "Unmatched",
              value: formatCount(bank.unmatchedCount),
              className: "font-mono tabular-nums",
              tone: bank.unmatchedCount ? "warning" : undefined,
            },
          ]}
        />
      </Stack>
    </Section>
  );
}

/** How much attached evidence search can reach: photo vectors, PDF text, record text vectors. */
function AttachmentSearch({ attachments: a }: { attachments: Attachments }) {
  // Match Architecture NOC's eligible-photo denominator so uploaded PDFs and
  // non-photo rows in `totalImages` are never counted as queued photos.
  const photoTotal =
    a.photoVectorsReady +
    a.photoVectorsPending +
    a.photoVectorsBackingOff +
    a.photoVectorsParked;
  const textTotal =
    a.textVectorsReady + a.textVectorsStale + a.textVectorsMissing;
  return (
    <Section headingAs="h2" title="Attachment search">
      <Facts
        layout="list"
        facts={[
          {
            label: "Photo vectors",
            value: (
              <ProgressMeter
                value={{
                  done: a.photoVectorsReady,
                  failed: a.photoVectorsParked,
                  active: a.photoVectorsPending,
                  stalled: a.photoVectorsBackingOff,
                  queued: 0,
                  total: photoTotal,
                  unit: "photos embedded",
                }}
                note={`${formatCount(a.photoVectorsPending)} pending · ${formatCount(a.photoVectorsBackingOff)} backing off · ${formatCount(a.photoVectorsParked)} parked`}
              />
            ),
          },
          {
            label: "PDF markdown",
            value: (
              <ProgressMeter
                value={countedProgress({
                  done: a.pdfMarkdownCached,
                  total: a.pdfTotal,
                  unit: "PDFs cached",
                })}
              />
            ),
          },
          {
            label: "Text vectors",
            value: (
              <ProgressMeter
                value={{
                  done: a.textVectorsReady,
                  failed: 0,
                  active: 0,
                  stalled: a.textVectorsStale,
                  queued: a.textVectorsMissing,
                  total: textTotal,
                  unit: "records ready",
                }}
                note={`${formatCount(a.textVectorsStale)} stale · ${formatCount(a.textVectorsMissing)} missing`}
              />
            ),
          },
        ]}
      />
    </Section>
  );
}

export function IntakeLedgers({
  bank,
  attachments,
}: {
  bank: Bank;
  attachments: Attachments;
}) {
  return (
    <Grid cols="pair" gap="lg">
      <BankBalanceSheet bank={bank} />
      <AttachmentSearch attachments={attachments} />
    </Grid>
  );
}
