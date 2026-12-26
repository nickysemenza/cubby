import type { PhotoGroupProposal } from "@cubby/schemas/photo-import-run";
import { useMemo, useState } from "react";

import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";

import {
  classifyProposalAttention,
  type ImagesById,
} from "./photo-review-model";

const EMPTY: readonly PhotoGroupProposal[] = [];

export type PhotoReviewScopeMode = "review" | "attention" | "all";

type ReviewScope = {
  ids: string[];
  mode: PhotoReviewScopeMode;
};

/**
 * Separates true blocked/failed exceptions from ready groups and settled items.
 * Admission stays stable while live values refresh so new arrivals never shift
 * cards out from under the reviewer.
 */
export function usePhotoReviewScope({
  proposals,
  imagesById,
  runStatus,
}: {
  proposals: readonly PhotoGroupProposal[] | undefined;
  imagesById: ImagesById;
  runStatus: string;
}) {
  const [scope, setScope] = useState<ReviewScope | null>(null);
  if (proposals && scope === null) {
    const hasOpen = proposals.some((item) => item.state === "proposed");
    setScope({
      ids: proposals.map((item) => item.groupKey),
      mode: hasOpen ? "review" : "all",
    });
  }
  const rows = proposals ?? EMPTY;
  const groups = useMemo(() => {
    const byKey = new Map(rows.map((item) => [item.groupKey, item]));
    const admitted = (scope?.ids ?? []).flatMap((id) => {
      const item = byKey.get(id);
      return item ? [item] : [];
    });
    const mode = scope?.mode ?? "review";

    const classify = (item: PhotoGroupProposal) =>
      classifyProposalAttention(item, imagesById, runStatus);

    const exceptions = admitted.filter((item) => {
      const state = classify(item).kind;
      return state === "blocked" || state === "failed";
    });
    const readyInScope = admitted.filter(
      (item) => classify(item).kind === "ready",
    );
    const settledInScope = admitted.filter(
      (item) => classify(item).kind === "settled",
    );

    const visibleExceptions = exceptions;
    const visibleReady = mode === "attention" ? [] : readyInScope;
    const visibleSettled = mode === "all" ? settledInScope : [];
    // Exceptions always appear first, then ready groups, then settled groups.
    const visible = [...visibleExceptions, ...visibleReady, ...visibleSettled];

    const allReady = rows.filter((item) => classify(item).kind === "ready");
    const allSelectable = rows.filter((item) => classify(item).selectable);
    const allAttention = rows.filter((item) => {
      const state = classify(item).kind;
      return state === "blocked" || state === "failed";
    });
    const allOpen = rows.filter((item) => item.state === "proposed");

    return {
      admitted,
      visible,
      visibleExceptions,
      visibleReady,
      visibleSettled,
      arrivals: rows.filter((item) => !scope?.ids.includes(item.groupKey)),
      ready: allReady,
      selectable: allSelectable,
      filteredReady: visibleReady,
      attentionCount: allAttention.length,
      openCount: allOpen.length,
    };
  }, [rows, scope, imagesById, runStatus]);

  return {
    ...groups,
    scope,
    setScope,
    mode: scope?.mode ?? "review",
    attention: (scope?.mode ?? "review") !== "all",
    total: rows.length,
  };
}

export function PhotoReviewScopeControls({
  review,
}: {
  review: ReturnType<typeof usePhotoReviewScope>;
}) {
  return (
    <Row wrap gap="sm">
      <Picker
        mode="segmented"
        label="Photo review scope"
        options={[
          {
            value: "review",
            label: "To review",
            hint: formatCount(review.openCount),
          },
          {
            value: "attention",
            label: "Needs attention",
            hint: formatCount(review.attentionCount),
          },
          { value: "all", label: "All items", hint: formatCount(review.total) },
        ]}
        value={review.mode}
        onValueChange={(value) => {
          if (value !== "review" && value !== "attention" && value !== "all")
            return;
          review.setScope((current) =>
            current ? { ...current, mode: value } : current,
          );
        }}
      />
      {review.arrivals.length ? (
        <Button
          variant="outline"
          onClick={() =>
            review.setScope((current) =>
              current
                ? {
                    ...current,
                    ids: [
                      ...current.ids,
                      ...review.arrivals.map((item) => item.groupKey),
                    ],
                  }
                : current,
            )
          }
        >
          Show {review.arrivals.length} new items
        </Button>
      ) : null}
    </Row>
  );
}

export function PhotoReviewEmpty({
  total,
  visible,
}: {
  total: number;
  visible: number;
}) {
  if (!total || visible) return null;
  return (
    <Description>
      No photo groups match this view. Choose To review or All items.
    </Description>
  );
}
