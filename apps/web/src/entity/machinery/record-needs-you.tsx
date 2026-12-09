import type {
  NeedsYouEntityRef,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { workQueueRecordInput } from "@cubby/schemas/work-queue";
import { useQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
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

/** The other record a question compares this one with, if any. */
function counterpart(
  item: NeedsYouQuestionWire,
  recordId: string,
): NeedsYouEntityRef | null {
  if (item.kind !== "duplicate_or_conflict") return null;
  return item.primaryRef.id === recordId ? item.secondaryRef : item.primaryRef;
}

/**
 * One open question on a record's detail strip: its prompt, the record it is
 * compared with, and its answers keyed by action id.
 */
export function RecordNeedsYouQuestion({
  item,
  recordId,
}: {
  item: NeedsYouQuestionWire;
  recordId: string;
}) {
  const decision = useNeedsYouDecision();
  const other = counterpart(item, recordId);
  if (decision.answered.has(item.id))
    return <output className="text-xs text-muted-foreground">Answered.</output>;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="min-w-0 text-foreground">{item.prompt}</span>
      {other ? (
        <EntityRefLink
          entity={other.entity}
          id={other.id}
          name={other.label ?? undefined}
        />
      ) : null}
      {item.actions.map((action) => (
        <Button
          key={action.id}
          size="xs"
          variant="outline"
          disabled={decision.pendingKey === item.id}
          onClick={() => decision.apply(item, action)}
        >
          {action.label}
        </Button>
      ))}
    </div>
  );
}
