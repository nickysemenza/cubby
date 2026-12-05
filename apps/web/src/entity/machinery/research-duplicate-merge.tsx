import {
  researchDuplicateMerge,
  type KernelGapAction,
} from "@cubby/schemas/kernel/stage";
import type { z } from "zod";

import { useEntityActions } from "~/entity/actions/entity-actions";
import { mergeEntityActionDefinitions } from "~/entity/actions/merge-entity-actions";
import { Button } from "~/ui/primitives/button";

export const mergeReviewFor = (action: KernelGapAction) =>
  action.channel === "identity" && action.kind === "same"
    ? researchDuplicateMerge.safeParse(action.value).data?.researchMerge
    : undefined;

export function ResearchDuplicateMerge({
  review,
}: {
  review: z.infer<typeof researchDuplicateMerge>["researchMerge"];
}) {
  return <ResearchDuplicateMergeContent key={review.entity} review={review} />;
}

function ResearchDuplicateMergeContent({
  review,
}: {
  review: z.infer<typeof researchDuplicateMerge>["researchMerge"];
}) {
  const { selectionActionItems, dialogs } = useEntityActions(
    review.entity,
    mergeEntityActionDefinitions,
  );
  const merge = selectionActionItems.find(({ verb }) => verb === "merge");
  const records = review.records.map((id) => ({ id }));
  if (!merge) return null;
  return (
    <>
      <Button
        size="xs"
        variant="outline"
        disabled={merge.availability(records).status !== "available"}
        onClick={() => void merge.run(records)}
      >
        Review merge
      </Button>
      {dialogs}
    </>
  );
}
