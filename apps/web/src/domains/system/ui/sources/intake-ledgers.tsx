import type { SourcesOverview } from "@cubby/schemas/observability";

import { HouseholdTag } from "~/domains/ledger-party/ui/member-scope";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Facts } from "~/ui/domain/facts";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

type Data = NonNullable<SourcesOverview["data"]>;
type Bank = Data["bankBalanceSheet"];
type Attachments = Data["attachmentSearch"];

const BANK_STEPS = [
  ["declaredRows", "Rows in the files"],
  ["retainedMemberships", "Rows kept"],
  ["uniqueOccurrences", "Different transactions"],
  ["acceptedTransactions", "Added to Cubby"],
  ["allocatedPurchases", "Purchases they paid for"],
] as const satisfies readonly (readonly [keyof Bank, string])[];

/** Each step of bank import against the rows the files declared. */
export function BankBalanceSheet({ bank }: { bank: Bank }) {
  const steps = BANK_STEPS.map(([key, label]) => ({
    key,
    label,
    count: bank[key],
  }));
  return (
    <Section
      headingAs="h2"
      title="Bank imports"
      caption="How many rows of the imported bank files made it through each step."
      actions={<HouseholdTag />}
    >
      <Stack gap="sm">
        <StaticTable
          rows={steps}
          rowKey={(row) => row.key}
          aria-label="Bank import balance sheet"
          columns={(col) => [
            col.text("Step", (row) => row.label, { rowHeader: true }),
            col.number("Count", (row) => formatCount(row.count)),
            col.text("Share of file rows", (row) => (
              <ProgressMeter
                variant="row"
                label={null}
                value={countedProgress({
                  done: Math.min(row.count, bank.declaredRows),
                  total: bank.declaredRows,
                  unit: "rows",
                })}
              />
            )),
          ]}
        />
        <Facts
          layout="inline"
          facts={[
            {
              label: "Waiting for review",
              value: formatCount(bank.heldOrReviewCount),
              className: "font-mono tabular-nums",
            },
            {
              label: "Not added yet",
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
export function AttachmentSearch({
  attachments: a,
}: {
  attachments: Attachments;
}) {
  // Count only eligible photos so uploaded PDFs and
  // non-photo rows in `totalImages` are never counted as queued photos.
  const photoTotal =
    a.photoVectorsReady +
    a.photoVectorsPending +
    a.photoVectorsBackingOff +
    a.photoVectorsParked;
  const textTotal =
    a.textVectorsReady + a.textVectorsStale + a.textVectorsMissing;
  return (
    <Section
      headingAs="h2"
      title="Attachment search"
      caption="How many photos, PDFs and records search can find by what is in them."
      actions={<HouseholdTag />}
    >
      <Facts
        layout="list"
        facts={[
          {
            label: "Photos",
            value: (
              <ProgressMeter
                value={{
                  done: a.photoVectorsReady,
                  failed: a.photoVectorsParked,
                  active: a.photoVectorsPending,
                  stalled: a.photoVectorsBackingOff,
                  queued: 0,
                  total: photoTotal,
                  unit: "photos searchable",
                }}
                note={`${formatCount(a.photoVectorsPending)} waiting · ${formatCount(a.photoVectorsBackingOff)} waiting to retry · ${formatCount(a.photoVectorsParked)} given up`}
              />
            ),
          },
          {
            label: "PDFs",
            value: (
              <ProgressMeter
                value={countedProgress({
                  done: a.pdfMarkdownCached,
                  total: a.pdfTotal,
                  unit: "PDFs searchable",
                })}
              />
            ),
          },
          {
            label: "Records",
            value: (
              <ProgressMeter
                value={{
                  done: a.textVectorsReady,
                  failed: 0,
                  active: 0,
                  stalled: a.textVectorsStale,
                  queued: a.textVectorsMissing,
                  total: textTotal,
                  unit: "records searchable",
                }}
                note={`${formatCount(a.textVectorsStale)} out of date · ${formatCount(a.textVectorsMissing)} not started`}
              />
            ),
          },
        ]}
      />
    </Section>
  );
}
