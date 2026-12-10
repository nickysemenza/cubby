import type {
  NeedsYouEntityRef,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { workQueueRecordInput } from "@cubby/schemas/work-queue";
import { useQuery } from "@tanstack/react-query";

import { useActionLabels } from "~/entity/machinery/needs-you-action-label";
import {
  AiSuggestionNote,
  ComparedRefs,
  comparedRefs,
  orderBySuggestion,
} from "~/entity/machinery/needs-you-parts";
import { useNeedsYouDecision } from "~/entity/machinery/needs-you-triage";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { Button } from "~/ui/primitives/button";

const EMPTY: NeedsYouQuestionWire[] = [];

/** The record's open Needs you questions; empty until hydrated and while loading. */
export function useRecordNeedsYou(id: string, enabled = true) {
  const hydrated = useHydrated();
  const input = workQueueRecordInput.safeParse({ id });
  const result = useQuery({
    ...workQueue.forRecord.queryOptions(input.data ?? { id }),
    enabled: enabled && hydrated && input.success,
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
 * One open question on a record's detail strip: its prompt, the records it is
 * compared with, any AI recommendation, and its answers keyed by action id
 * (the recommended one first and filled).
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
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 text-foreground">{item.prompt}</span>
        <ComparedRefs refs={others} />
        {orderBySuggestion(item.actions, item.aiSuggestion).map((action) => (
          <Button
            key={action.id}
            size="xs"
            variant={action.id === suggestedId ? "default" : "outline"}
            disabled={decision.pendingKey === item.id}
            onClick={() => decision.apply(item, action)}
          >
            {labelFor(action)}
          </Button>
        ))}
      </div>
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
