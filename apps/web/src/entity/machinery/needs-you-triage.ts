import type {
  NeedsYouActionWire,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { showErrorToast } from "~/ui/primitives/error-details";

/** One row per cluster, oldest first: the queue Today and the triage deck work. */
export const needsYouTriageQueryOptions = (limit: number) =>
  machinery.needsYou.queryOptions({ limit });

/** Cluster counts and Today's handful of representative questions. */
export const needsYouSummaryQueryOptions = () =>
  machinery.needsYou.queryOptions({ summary: true });

/**
 * The answers a row offers inline: a cluster of several questions offers only
 * its standing answers here and opens its review group for the rest.
 */
export function inlineActions(item: NeedsYouQuestionWire) {
  return item.clusterCount > 1
    ? item.actions.filter((action) => action.standing)
    : item.actions;
}

/** `machinery.decide` for one Needs-you question by its question and action ids. */
export function useNeedsYouDecision() {
  const decide = useMutation(machinery.decide.mutationOptions());
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const apply = (item: NeedsYouQuestionWire, action: NeedsYouActionWire) => {
    setPendingKey(item.id);
    decide.mutate(
      { questionId: item.id, actionId: action.id },
      {
        onSuccess: (result) => {
          setAnswered((previous) => new Set(previous).add(item.id));
          if (result.notice) toast.success(result.notice);
        },
        onError: (error) =>
          showErrorToast(error, `Couldn't answer ${item.primaryRef.id}`),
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
