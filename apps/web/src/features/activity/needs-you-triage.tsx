import { type Entity, entitySchema } from "@cubby/schemas/entity";
import { GROUP_ANSWER_FIELD } from "@cubby/schemas/kernel/stage";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import type { NeedsYouPage } from "@cubby/schemas/kernel/work";
import { capitalize, sentenceCase } from "@cubby/shared/text-case";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { mergeReviewFor } from "~/entity/machinery/research-duplicate-merge";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { showErrorToast } from "~/ui/primitives/error-details";

export type NeedsYouItem = NeedsYouPage["items"][number];

/** One row per cluster, oldest first: the queue Today and the triage deck work. */
export const needsYouTriageQueryOptions = (limit: number) =>
  machinery.needsYou.queryOptions({ limit });

export function needsYouEntity(item: NeedsYouItem): Entity | undefined {
  return entitySchema.safeParse(item.entity).data;
}

/** The question as a sentence: gap inputs are stored lower-case. */
export function needsYouQuestion(item: NeedsYouItem) {
  return capitalize(item.firstGap);
}

/** "Purchase event · Decision", from stored reconciler and gap keys. */
export function needsYouSource(item: NeedsYouItem) {
  return [
    sentenceCase(item.reconciler),
    sentenceCase(item.gapKind),
    item.holdKind ? sentenceCase(item.holdKind) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Whether a row is an unconfirmed machinery proposal — Cubby offering a value
 * or a match for the member to accept — rather than an open question. Only
 * these rows earn the iridescent frame: a drift approval of a reconciler's
 * computed change, an identity match it found, or an assignment carrying the
 * value it proposes.
 */
export function isMachineryProposal(item: NeedsYouItem) {
  return item.actions.some(
    (action) =>
      action.field === "approval" ||
      (action.channel === "identity" && action.kind === "same") ||
      (action.channel === "assignment" &&
        action.kind === "set" &&
        action.value !== undefined),
  );
}

/**
 * What a row can answer inline, with the same rules as Work's cluster rows: a
 * drift approval reviews its exact writes first, a cluster of several records
 * without a standing (group) answer opens its review group, and duplicate
 * merges keep their own review.
 */
export function triageOffer(item: NeedsYouItem) {
  const groupActions = item.actions.filter(
    (action) => action.field === GROUP_ANSWER_FIELD,
  );
  const offered = (
    item.actions.length <= 2 ? item.actions : groupActions
  ).filter((action) => !mergeReviewFor(action));
  const approval = item.actions.some((action) => action.field === "approval");
  const many = item.cluster.count > 1 && groupActions.length === 0;
  const inline = !approval && !many && offered.length > 0;
  return { actions: inline ? offered : [], approval, many };
}

/** `machinery.decide` for one Needs-you row, against the question as shown. */
export function useNeedsYouDecision() {
  const decide = useMutation(machinery.decide.mutationOptions());
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const apply = (item: NeedsYouItem, action: KernelGapAction) => {
    const entity = needsYouEntity(item);
    if (!entity) return;
    const key = item.cluster.key;
    setPendingKey(key);
    decide.mutate(
      {
        entity,
        id: item.shortcode,
        decisions: [
          {
            channel: action.channel,
            kind: action.kind,
            subject: action.subject,
            field: action.field,
            ...(action.value === undefined ? {} : { value: action.value }),
          },
        ],
        // The server refuses the answer if refreshed evidence changed the
        // question since it was shown.
        basis: {
          input: item.firstGap,
          since: item.since,
          actions: item.actions,
        },
      },
      {
        onSuccess: () => setAnswered((previous) => new Set(previous).add(key)),
        onError: (error) =>
          showErrorToast(error, `Couldn't answer ${item.shortcode}`),
        onSettled: () => setPendingKey(null),
      },
    );
  };
  return {
    apply,
    pendingKey,
    /** Answered this session; the next read drops them for good. */
    answered,
  };
}
