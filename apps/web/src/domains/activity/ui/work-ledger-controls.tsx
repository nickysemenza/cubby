import type { WorkLedgerRow } from "@cubby/schemas/work-ledger";
import {
  WORK_PRIORITY_BOOST_REASON,
  workOutcomeKey,
  type WorkOutcome,
  type WorkPriorityInput,
  type WorkPriorityOutput,
} from "@cubby/schemas/work-priority";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";

export function WorkPriorityControls({
  row,
  onRetain,
  allowNew,
  onPriorityChange,
}: {
  row: WorkLedgerRow;
  onRetain: () => void;
  allowNew: boolean;
  onPriorityChange?: (outcome: WorkOutcome, result: WorkPriorityOutput) => void;
}) {
  const revision = row.priority?.revision ?? null;
  const [settled, setSettled] = useState<{
    key: string;
    against: string | null;
    priority: WorkLedgerRow["priority"];
  }>();
  const hasSettled = settled?.key === row.key && settled.against === revision;
  if (settled && !hasSettled) setSettled(undefined);
  const priority = hasSettled ? settled.priority : row.priority;
  const inherited = priority?.revision.startsWith("inherited:") ?? false;
  const change = useMutation({
    ...workQueue.priority.mutationOptions(),
    onMutate: () => revision,
    onSuccess: (result, { id, check }, against) => {
      const outcome = { id, check };
      setSettled({
        key: workOutcomeKey(outcome),
        against: against ?? null,
        priority: result.priority,
      });
      onPriorityChange?.(outcome, result);
    },
  });

  const id = row.id;
  if (!id || (!priority && !allowNew)) return null;

  function write(intent: WorkPriorityInput["intent"]) {
    if (!id || change.isPending) return;
    onRetain();
    change.mutate({
      id,
      check: row.check,
      intent,
      revision: priority?.revision ?? null,
    });
  }

  return (
    <div className="grid gap-2">
      {priority && (
        <div role="note" className="grid gap-1 text-sm">
          <span className="font-medium">
            {inherited ? "Inherited boost" : WORK_PRIORITY_BOOST_REASON}
          </span>
          {(inherited || priority.reason !== WORK_PRIORITY_BOOST_REASON) && (
            <span className="break-words text-muted-foreground">
              {priority.reason}
            </span>
          )}
          {inherited && (
            <span className="text-muted-foreground">
              Applies while the originating purchase check remains open.
            </span>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {!inherited && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={change.isPending}
            onClick={() => write(priority ? "undo" : "boost")}
          >
            {priority ? "Undo move up" : "Move up"}
          </Button>
        )}
        {priority && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={change.isPending}
            onClick={() => write("dismiss")}
          >
            Dismiss boost
          </Button>
        )}
      </div>
      {change.error && (
        <ActionFailureNotice
          error={change.error}
          title="Couldn’t change outcome priority"
        />
      )}
    </div>
  );
}
