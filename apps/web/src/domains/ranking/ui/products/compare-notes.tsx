import {
  productShortcode,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import type { RankingTargetSummaryOut } from "@cubby/schemas/ranking";
import { useInfiniteQuery } from "@tanstack/react-query";

import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { Stack } from "~/ui/surfaces/stack";

import { experiencePages } from "./product-experience-queries";
import { experienceContext } from "./product-rating-format";

function TargetNotes({
  target,
  me,
}: {
  target: RankingTargetSummaryOut;
  me: LedgerPartyShortcode;
}) {
  const query = useInfiniteQuery(
    experiencePages({
      productId: productShortcode.parse(target.id),
    }),
  );
  if (query.isPending)
    return <ListLoadingSkeleton count={1} label="Loading notes…" />;
  if (!query.data) return <QueryError query={query} title="your notes" />;
  // Scores stay hidden here too: the comparison is blind to them.
  const notes = query.data.pages
    .flatMap((page) => page.items)
    .flatMap((experience) => {
      const note = experience.participants.find(
        (participant) => participant.ledgerPartyId === me,
      )?.note;
      return note ? [{ experience, note }] : [];
    });
  return (
    <Stack gap="xs" className="min-w-0">
      <p className="font-medium text-foreground">{target.label}</p>
      {notes.length === 0
        ? !query.hasNextPage &&
          !query.isError && (
            <p className="text-muted-foreground">No notes yet.</p>
          )
        : notes.map(({ experience, note }) => (
            <div key={experience.id} className="wrap-anywhere">
              <p className="text-2xs text-muted-foreground">
                {experienceContext(experience)}
              </p>
              <p className="whitespace-pre-line">{note}</p>
            </div>
          ))}
      {query.isError && <QueryError query={query} title="older notes" />}
      {query.hasNextPage && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? "Loading…" : "Check older notes"}
        </Button>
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
    <div className="grid grid-cols-1 gap-3 text-sm/4.5 sm:grid-cols-2">
      {targets.map((target) => (
        <TargetNotes key={target.id} target={target} me={me} />
      ))}
    </div>
  );
}
