import type {
  NeedsYouEntityRef,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { workQueueRecordInput } from "@cubby/schemas/work-queue";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionLabels } from "~/entity/machinery/needs-you-action-label";
import {
  AiSuggestionNote,
  ComparedRefs,
  comparedRefs,
  isNeedsYouAlert,
  NeedsYouDetail,
  orderedActions,
  UrgencyBadge,
} from "~/entity/machinery/needs-you-parts";
import { useNeedsYouDecision } from "~/entity/machinery/needs-you-triage";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { Button } from "~/ui/primitives/button";

const EMPTY: NeedsYouQuestionWire[] = [];

/** The record's open Needs you questions; empty until hydrated and while loading. */
export function useRecordNeedsYou(id: string) {
  const hydrated = useHydrated();
  const input = workQueueRecordInput.safeParse({ id });
  const result = useQuery({
    ...workQueue.forRecord.queryOptions(input.data ?? { id }),
    enabled: hydrated && input.success,
  });
  return {
    questions: result.data?.items ?? EMPTY,
    error: result.isError ? result.error : null,
  };
}

/**
 * The other records a question compares this one with: the card's compared
 * records when this record is its primary, otherwise its primary record.
 */
function counterparts(
  item: NeedsYouQuestionWire,
  recordId: string,
): NeedsYouEntityRef[] {
  if (item.kind !== "duplicate_or_conflict") return [];
  if (item.primaryRef.id !== recordId) return [item.primaryRef];
  return comparedRefs(item).filter((ref) => ref.id !== recordId);
}

/**
 * One open question on a record's detail strip: its band, prompt, the records
 * it is compared with, its anomaly or missing fact, any AI recommendation, and
 * its answers keyed by action id (the recommended one, or an alert's
 * Acknowledge, first and filled).
 */
export function RecordNeedsYouQuestion({
  item,
  recordId,
}: {
  item: NeedsYouQuestionWire;
  recordId: string;
}) {
  const decision = useNeedsYouDecision();
  const labelFor = useActionLabels(item);
  const others = counterparts(item, recordId);
  if (decision.answered.has(item.id))
    return <output className="text-xs text-muted-foreground">Answered.</output>;
  const suggestedId = item.aiSuggestion?.actionId;
  const alert = isNeedsYouAlert(item);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <UrgencyBadge item={item} />
        <span className="min-w-0 text-foreground">{item.prompt}</span>
        {item.kind === "vendor_sender" ? (
          <>
            <span
              data-testid="needs-you-sender-address"
              className="font-mono text-xs text-foreground"
            >
              {item.senderAddress}
            </span>
            <EntityRefLink
              entity={
                item.primaryRef.id === recordId
                  ? item.secondaryRef.entity
                  : item.primaryRef.entity
              }
              id={
                item.primaryRef.id === recordId
                  ? item.secondaryRef.id
                  : item.primaryRef.id
              }
              name={
                (item.primaryRef.id === recordId
                  ? item.secondaryRef.label
                  : item.primaryRef.label) ?? undefined
              }
            />
          </>
        ) : null}
        <ComparedRefs refs={others} />
        <Link
          to="/work"
          search={{ question: item.id }}
          className="text-link hover:underline"
        >
          Review in Work
        </Link>
        {orderedActions(item).map((action, index) => (
          <Button
            key={action.id}
            size="xs"
            variant={
              (
                suggestedId
                  ? action.id === suggestedId
                  : !item.unrankedActions && alert && index === 0
              )
                ? "default"
                : "outline"
            }
            disabled={decision.pendingKey === item.id}
            onClick={() => decision.apply(item, action)}
          >
            {labelFor(action)}
          </Button>
        ))}
      </div>
      <NeedsYouDetail item={item} />
      {item.aiSuggestion ? (
        <AiSuggestionNote
          suggestion={item.aiSuggestion}
          actions={item.actions}
          labelFor={labelFor}
        />
      ) : null}
    </div>
  );
}
