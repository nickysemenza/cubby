import type { ImageSuggestionSnapshot } from "@cubby/schemas/image";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { sentenceCase } from "@cubby/schemas/values/text-case";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatInstant } from "~/lib/date-format";
import { formatDecimal } from "~/lib/number-format";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Disclosure } from "~/ui/surfaces/disclosure";

/** What the Assign sheet shows before searching. */
const SHOWN_AT_ASSIGN = 5;

type Candidate = ImageSuggestionSnapshot["candidates"][number];

/** One-line summary for the folded suggestions section. */
export function imageSuggestionSummary(snapshot: ImageSuggestionSnapshot) {
  return [
    snapshot.scope === "batch"
      ? `Batch of ${snapshot.photoCount}`
      : "Single photo",
    snapshot.state === "ranked"
      ? `${countLabel(snapshot.candidateCount, "record")} scored`
      : "Not ranked",
  ].join(" · ");
}

/** What the importing device's suggestion engine ranked for this photo when it was assigned. */
export function ImageSuggestionSnapshotSection({
  snapshot,
}: {
  snapshot: ImageSuggestionSnapshot | null | undefined;
}) {
  if (!snapshot) return null;
  return (
    <div className="space-y-2">
      <SnapshotBody snapshot={snapshot} />
    </div>
  );
}

function SnapshotBody({ snapshot }: { snapshot: ImageSuggestionSnapshot }) {
  const top =
    snapshot.scope === "batch"
      ? snapshot.candidates
          .filter((row) => row.batch && row.batch.rank <= SHOWN_AT_ASSIGN)
          .sort((a, b) => (a.batch?.rank ?? 0) - (b.batch?.rank ?? 0))
      : snapshot.candidates.slice(0, SHOWN_AT_ASSIGN);
  const rest = snapshot.candidates.filter((row) => !top.includes(row));
  return (
    <>
      <Description size="xs">
        {[
          snapshot.scope === "batch"
            ? `Assigned in a batch of ${snapshot.photoCount}`
            : "Assigned on its own",
          snapshot.state === "ranked"
            ? `${countLabel(snapshot.candidateCount, "record")} scored`
            : null,
          formatInstant(snapshot.capturedAt, "dateShortTime"),
        ]
          .filter(Boolean)
          .join(" · ")}
      </Description>
      {snapshot.state === "not_ranked" ? (
        <EmptyState size="inline">
          This photo was added before suggestions finished.
        </EmptyState>
      ) : top.length === 0 ? (
        <EmptyState size="inline">No record matched this photo.</EmptyState>
      ) : (
        <CandidateList label="Top suggestions" candidates={top} />
      )}
      {rest.length > 0 ? (
        <Disclosure trace summary={`${rest.length} other matches`}>
          <CandidateList label="Other matches" candidates={rest} />
        </Disclosure>
      ) : null}
    </>
  );
}

function CandidateList({
  label,
  candidates,
}: {
  label: string;
  candidates: readonly Candidate[];
}) {
  return (
    <RecordList aria-label={label}>
      {candidates.map((candidate) => {
        const entity = parseShortcode(candidate.id)?.type;
        return (
          <RecordRow
            key={`${candidate.entity}:${candidate.id}`}
            leading={
              <span className="text-xs text-muted-foreground tabular-nums">
                {candidate.rank}
              </span>
            }
            primary={
              entity ? (
                <EntityRefLink
                  entity={entity}
                  id={candidate.id}
                  name={candidate.title}
                />
              ) : (
                candidate.title
              )
            }
            secondary={candidateEvidence(candidate)}
            trailing={[
              candidate.assigned ? "Assigned" : null,
              formatDecimal(candidate.combined, 2),
            ]
              .filter(Boolean)
              .join(" · ")}
            clip={false}
          />
        );
      })}
    </RecordList>
  );
}

/** The engine's reason, then every evidence family that contributed, then the batch standing. */
function candidateEvidence({
  reason,
  components,
  dayDistance,
  batch,
}: Candidate): string {
  return [
    reason ? sentenceCase(reason) : null,
    ...Object.entries(components).flatMap(([name, score]) =>
      score > 0 ? [`${name} ${formatDecimal(score, 2)}`] : [],
    ),
    dayDistance ? `${countLabel(dayDistance, "day")} apart` : null,
    batch
      ? `batch #${batch.rank} at ${formatDecimal(batch.combined, 2)}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
