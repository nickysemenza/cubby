import type { PhotoGroupProposal } from "@cubby/schemas/photo-import-run";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMemo, useState } from "react";

import { formatCount } from "~/lib/number-format";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";

import {
  classifyProposalAttention,
  type ImagesById,
  type ProposalAttentionClassification,
} from "./photo-review-model";

export const isProposalAttentionKind = (
  kind: ProposalAttentionClassification["kind"] | undefined,
) => kind === "blocked" || kind === "failed";

const EMPTY: readonly PhotoGroupProposal[] = [];

type PhotoReviewScopeMode = "review" | "attention" | "all";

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
    const admittedIds = new Set(scope?.ids);
    const admitted = (scope?.ids ?? []).flatMap((id) => {
      const item = byKey.get(id);
      return item ? [item] : [];
    });
    const mode = scope?.mode ?? "review";
    const states = new Map(
      rows.map((item) => [
        item.groupKey,
        classifyProposalAttention(item, imagesById, runStatus),
      ]),
    );
    const kindOf = (item: PhotoGroupProposal) =>
      states.get(item.groupKey)?.kind;
    const needsAttention = (item: PhotoGroupProposal) =>
      isProposalAttentionKind(kindOf(item));

    const visibleExceptions = admitted.filter(needsAttention);
    const visibleReady =
      mode === "attention"
        ? []
        : admitted.filter((item) => kindOf(item) === "ready");
    const visibleSettled =
      mode === "all"
        ? admitted.filter((item) => kindOf(item) === "settled")
        : [];

    return {
      admitted,
      classifications: states,
      visible: [...visibleExceptions, ...visibleReady, ...visibleSettled],
      visibleExceptions,
      visibleReady,
      visibleSettled,
      arrivals: rows.filter((item) => !admittedIds.has(item.groupKey)),
      ready: rows.filter((item) => kindOf(item) === "ready"),
      selectable: rows.filter((item) => states.get(item.groupKey)?.selectable),
      attentionCount: rows.filter(needsAttention).length,
      openCount: rows.filter((item) => item.state === "proposed").length,
    };
  }, [rows, scope, imagesById, runStatus]);

  /** Groups the reviewer's own save wrote are not arrivals to be announced. */
  const admit = (groupKeys: readonly string[]) =>
    setScope((current) =>
      current && groupKeys.some((key) => !current.ids.includes(key))
        ? { ...current, ids: [...new Set([...current.ids, ...groupKeys])] }
        : current,
    );

  const showAll = () =>
    setScope((current) => (current ? { ...current, mode: "all" } : current));

  return {
    ...groups,
    setScope,
    showAll,
    admit,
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
            review.admit(review.arrivals.map((item) => item.groupKey))
          }
        >
          Show {countLabel(review.arrivals.length, "new item")}
        </Button>
      ) : null}
    </Row>
  );
}

export function PhotoReviewEmpty({
  total,
  visible,
  onShowAll,
}: {
  total: number;
  visible: number;
  onShowAll?: () => void;
}) {
  if (!total || visible) return null;
  return (
    <Row align="center" gap="sm" wrap>
      <Description>
        No photo groups match this view. Choose To review or All items.
      </Description>
      {onShowAll ? (
        <Button type="button" variant="outline" size="sm" onClick={onShowAll}>
          Show all items
        </Button>
      ) : null}
    </Row>
  );
}
