import {
  isNeedsYouBulkAnswer,
  type NeedsYouActionWire,
  type NeedsYouDomain,
  type NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import {
  orderedActions,
  questionParts,
} from "~/entity/machinery/needs-you-parts";
import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatCount } from "~/lib/number-format";
import { showErrorToast } from "~/ui/primitives/error-details";

/** Cluster counts and Today's handful of representative questions. */
export const needsYouSummaryQueryOptions = (domain?: NeedsYouDomain) =>
  machinery.needsYou.queryOptions({
    summary: true,
    ...(domain ? { domain } : {}),
  });

/**
 * Whether `item` can take `action` as part of a group answer. The server
 * refuses a question with parts in a group, whatever the answer.
 */
export const clusterBulkable = (
  item: NeedsYouQuestionWire,
  action: NeedsYouActionWire,
) =>
  questionParts(item).length === 0 &&
  isNeedsYouBulkAnswer(item.kind, action.kind);

/**
 * The answers a row offers inline, the AI-recommended one (or an alert's
 * Acknowledge) first: a cluster of several questions offers only its standing
 * answers, the recommendation, and an alert's group answers here, and opens
 * its review group for the rest.
 */
export function inlineActions(item: NeedsYouQuestionWire) {
  const ordered = orderedActions(item);
  return item.clusterCount > 1
    ? ordered.filter(
        (action) =>
          action.standing ||
          action.id === item.aiSuggestion?.actionId ||
          (item.kind === "world_anomaly" && clusterBulkable(item, action)),
      )
    : ordered;
}

/** `machinery.decide` for one Needs-you question by its question and action ids. */
export function useNeedsYouDecision() {
  const queryClient = useQueryClient();
  const decide = useMutation(machinery.decide.mutationOptions());
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const markAnswered = (id: string) =>
    setAnswered((previous) => new Set(previous).add(id));
  /** One answer, or one for each part it covers of a question with parts. */
  const apply = (
    item: NeedsYouQuestionWire,
    action: Pick<NeedsYouActionWire, "id">,
    actionIds?: string[],
  ) => {
    setPendingKey(item.id);
    decide.mutate(
      { questionId: item.id, actionId: action.id, actionIds },
      {
        onSuccess: (result) => {
          // A question with parts closes once the next read drops it.
          if (!questionParts(item).length) markAnswered(item.id);
          if (result.notice) toast.success(result.notice);
        },
        onError: (error) => {
          showErrorToast(error, `Couldn't answer ${item.primaryRef.id}`);
          // Show what changed. Picks still offered stay picked.
          void invalidateOperationTags(
            queryClient,
            exactRippleTags(ENTITY_ROOT_TAGS),
          );
        },
        onSettled: () => setPendingKey(null),
      },
    );
  };
  return {
    apply,
    markAnswered,
    pendingKey,
    /** Answered this session; the next read drops them for good. */
    answered,
  };
}

type ClusterDecisionResult = {
  applied: number;
  skipped: number;
  remaining: number;
  ruleShortcode: string | null;
};

/** `Answered 12 · 3 skipped · 40 left · saved rule RUL-AB12`. */
export function clusterDecisionNotice(result: ClusterDecisionResult): string {
  return [
    `Answered ${countLabel(result.applied, "question", { formatted: true })}`,
    result.skipped > 0 ? `${formatCount(result.skipped)} skipped` : null,
    result.remaining > 0 ? `${formatCount(result.remaining)} left` : null,
    result.ruleShortcode ? `saved rule ${result.ruleShortcode}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export type ClusterDecisionInput = {
  clusterKey: string;
  actionId: string;
  /** Exact visible, selected question IDs to answer (required, nonempty). */
  questionIds: readonly string[];
  domain?: NeedsYouDomain;
  saveAsStandingRule?: boolean;
  ruleLabel?: string;
};

/**
 * `machinery.decideCluster`: one answer across explicit, selected open
 * questions in a Needs you cluster, optionally saving the matching standing
 * rule. Toasts the counts and any saved `RUL-…` code.
 */
export function useNeedsYouClusterDecision() {
  const mutation = useMutation(machinery.decideCluster.mutationOptions());
  const apply = (
    input: ClusterDecisionInput,
    options: {
      onSuccess?: (result: ClusterDecisionResult) => void;
      onSettled?: () => void;
    } = {},
  ) => {
    const questionIds = Array.from(new Set(input.questionIds));
    if (questionIds.length === 0) return;
    const ruleLabel = input.ruleLabel?.trim();
    mutation.mutate(
      {
        clusterKey: input.clusterKey,
        actionId: input.actionId,
        questionIds,
        ...(input.domain ? { domain: input.domain } : {}),
        ...(input.saveAsStandingRule
          ? {
              saveAsStandingRule: true,
              ...(ruleLabel ? { ruleLabel } : {}),
            }
          : {}),
      },
      {
        onSuccess: (result) => {
          toast.success(clusterDecisionNotice(result));
          options.onSuccess?.(result);
        },
        onError: (error) => showErrorToast(error, "Couldn't answer this group"),
        onSettled: options.onSettled,
      },
    );
  };
  return {
    apply,
    pending: mutation.isPending,
    error: mutation.error,
    reset: mutation.reset,
    result: mutation.data,
  };
}
