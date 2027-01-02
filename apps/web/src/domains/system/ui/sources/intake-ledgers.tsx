import type { SourcesOverview } from "@cubby/schemas/observability";

import { HouseholdTag } from "~/domains/ledger-party/ui/member-scope";
import { formatCount } from "~/lib/number-format";
import { Facts } from "~/ui/domain/facts";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { Section } from "~/ui/surfaces/section";

type Data = NonNullable<SourcesOverview["data"]>;
type Attachments = Data["attachmentSearch"];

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
