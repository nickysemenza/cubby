import {
  productShortcode,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import type { RankingTargetSummaryOut } from "@cubby/schemas/ranking";
import { useQuery } from "@tanstack/react-query";

import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { Stack } from "~/ui/surfaces/stack";

import { experienceContext } from "./product-rating-format";

function TargetNotes({
  target,
  me,
}: {
  target: RankingTargetSummaryOut;
  me: LedgerPartyShortcode;
}) {
  const query = useQuery(
    ranking.experiences.queryOptions({
      productId: productShortcode.parse(target.id),
    }),
  );
  if (query.isPending)
    return <ListLoadingSkeleton count={1} label="Loading notes…" />;
  if (query.isError) return <QueryError query={query} title="your notes" />;
  // Scores stay hidden here too: the comparison is blind to them.
  const notes = query.data.items.flatMap((experience) => {
    const note = experience.participants.find(
      (participant) => participant.ledgerPartyId === me,
    )?.note;
    return note ? [{ experience, note }] : [];
  });
  return (
    <Stack gap="xs" className="min-w-0">
      <p className="font-medium text-foreground">{target.label}</p>
      {notes.length === 0 ? (
        <p className="text-muted-foreground">No notes yet.</p>
      ) : (
        notes.map(({ experience, note }) => (
          <div key={experience.id} className="wrap-anywhere">
            <p className="text-2xs text-muted-foreground">
              {experienceContext(experience)}
            </p>
            <p className="whitespace-pre-line">{note}</p>
          </div>
        ))
      )}
    </Stack>
  );
}

/** The signed-in member's own notes for a pair. Mount it only on request. */
export function CompareNotes({
  targets,
  me,
}: {
  targets: readonly RankingTargetSummaryOut[];
  me: LedgerPartyShortcode;
}) {
  return (
    <div className="grid grid-cols-2 gap-3 text-sm/4.5">
      {targets.map((target) => (
        <TargetNotes key={target.id} target={target} me={me} />
      ))}
    </div>
  );
}
