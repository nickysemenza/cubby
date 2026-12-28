import type { AgentConversation } from "@cubby/schemas/agent-conversation";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { Picker } from "~/ui/forms/picker";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

import { AgentTranscript, type TraceFilter } from "./agent-transcript";
import { RunAnchorPrefix } from "./run-anchor";
import { useRunConsoleData } from "./run-console-shared";
import { useRun } from "./run-lineage";
import { summarizeAgentTrace } from "./run-workflow";

const TRACE_FILTER_OPTIONS: ReadonlyArray<{
  value: TraceFilter;
  label: string;
}> = [
  { value: "all", label: "All" },
  { value: "thinking", label: "Thinking" },
  { value: "tools", label: "Tools" },
  { value: "writes", label: "Writes" },
  { value: "errors", label: "Errors" },
];

/**
 * One-line summary in the folded Agent trace section heading. Never triggers a
 * history fetch while the fold is closed; reads already-cached history if any.
 */
export const RunTraceSummary: DetailSlotComponent<"run"> = ({ record }) => {
  const queryClient = useQueryClient();
  const runQuery = useRun(record.id);
  const cached = queryClient.getQueryData<AgentConversation>([
    "agent-history",
    record.id,
  ]);
  const summary = summarizeAgentTrace(cached?.messages ?? [], runQuery.data);
  if (!summary) return null;
  return (
    <span className="text-xs text-muted-foreground tabular-nums">
      {summary}
    </span>
  );
};

/**
 * Folded Agent trace section for finished runs. Live runs render the live
 * trace inside `RunWorkflow` and omit this section so the trace is never
 * mounted twice. Only fetches agent history once unfolded.
 */
export const RunTraceSection: DetailSlotComponent<"run"> = ({
  record,
  place,
}) => {
  const data = useRunConsoleData(record, { loadHistory: true });
  const [filter, setFilter] = useState<TraceFilter>("all");
  const prefix = place ? place.anchor("trace-") : "trace-";

  if (data.runQuery.isPending || (data.history.isLoading && data.hasAgent)) {
    return <LoadingLine label="Loading agent trace…" />;
  }

  const hasTranscript = data.messages.length > 0 || data.settlements.length > 0;

  return (
    <RunAnchorPrefix value={prefix}>
      <Stack gap="sm">
        {data.agentSnapshot.error || data.history.error ? (
          <ActionFailureNotice
            title="Couldn't load the agent trace"
            error={data.agentSnapshot.error ?? data.history.error!}
            onRetry={() => data.refreshConversation()}
          />
        ) : null}

        {hasTranscript ? (
          <>
            <div className="flex justify-end">
              <Picker
                mode="segmented"
                label="Filter trace"
                options={TRACE_FILTER_OPTIONS}
                value={filter}
                onValueChange={(next) => {
                  if (
                    next === "all" ||
                    next === "thinking" ||
                    next === "tools" ||
                    next === "writes" ||
                    next === "errors"
                  ) {
                    setFilter(next);
                  }
                }}
              />
            </div>
            <AgentTranscript
              tracing={data.tracing}
              runId={record.id}
              messages={data.messages}
              settlements={data.settlements}
              live={false}
              retry={data.conversation?.retry}
              generating={false}
              now={data.now}
              runStartedAtMs={
                data.run ? Date.parse(data.run.startedAt) : undefined
              }
              onRevealAll={() => setFilter("all")}
              hideHeader
              filter={filter}
            />
            <Disclosure trace summary="Durable operations history">
              <div className="pt-2">
                <EntityReportSlot
                  slot="run.import-timeline"
                  id={record.id}
                  status={record.status}
                  nested
                />
              </div>
            </Disclosure>
          </>
        ) : (
          <EntityReportSlot
            slot="run.import-timeline"
            id={record.id}
            status={record.status}
            nested
          />
        )}
      </Stack>
    </RunAnchorPrefix>
  );
};
