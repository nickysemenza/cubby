import {
  agentConversationSchema,
  agentPromptSchema,
  type AgentConversation,
  type AgentConversationMessage,
} from "@cubby/schemas/agent-conversation";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { isStepRunPurpose, runInputsErased } from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import type { RunDetail } from "~/domains/run/run.contract";
import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { runDetail } from "~/integrations/tanstack-query/generated/domains/runDetail.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";

import {
  agentUrl,
  nextObservationRequest,
  runHasAgent,
  useAgentObservation,
  type AgentConversationObservationSnapshot,
} from "./agent-observation";
import { traceTool } from "./agent-tool-renderers";
import { buildAnnunciatorTiles } from "./run-annunciator";
import { clockTime, useSecondClock } from "./run-health-model";
import { useRun } from "./run-lineage";
import type { WaterfallMarker } from "./run-phase-waterfall";
import { runHealthPollInterval, runPollInterval } from "./run-polling";
import { runOverview } from "./run-view-model";

export type RunOut = DetailRecordOf<"run">;

const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

const USAGE_SETTLE_MS = 60_000;

const EMPTY_AGENT_SNAPSHOT: AgentConversationObservationSnapshot = {
  phase: "connecting",
};
const emptyAgentSnapshot = () => EMPTY_AGENT_SNAPSHOT;
const noopAgentSubscribe = () => () => {};

function isActiveRunStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

/** Collects every recorded failure string for one-click issue/chat copy. */
export function formatRunErrorReport(run: RunDetail): string | null {
  const lines = [
    run.failureCode ? `failureCode: ${run.failureCode}` : null,
    run.dispatch.error ? `dispatch: ${run.dispatch.error}` : null,
    run.health.stallReason ? `stall: ${run.health.stallReason}` : null,
    ...run.health.debug.passes.flatMap((pass) =>
      "lastError" in pass && pass.lastError
        ? [`pass ${pass.name}:${pass.key}: ${pass.lastError}`]
        : [],
    ),
  ].filter((line): line is string => line !== null);
  return lines.length ? `${run.publicId}\n${lines.join("\n")}` : null;
}

type AgentHistory = AgentConversation & {
  /** When this was requested; see `nextObservationRequest`. */
  asOf?: number;
};

async function fetchAgentHistory(publicId: string): Promise<AgentHistory> {
  const asOf = nextObservationRequest();
  const response = await fetch(agentUrl(publicId), {
    credentials: "same-origin",
  });
  if (!response.ok)
    throw new Error(`Agent history responded ${response.status}`);
  return {
    ...agentConversationSchema.parse(await response.json()),
    asOf,
  };
}

function deriveWaterfallMarkers(
  messages: readonly AgentConversationMessage[],
): WaterfallMarker[] {
  const markers: WaterfallMarker[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const atMs = Date.parse(message.createdAt);
    if (!Number.isFinite(atMs)) continue;
    const calls = message.parts
      .filter((part) => part.type === "tool")
      .map((part) => traceTool(part));
    const hasError = calls.some((call) => call.needsAttention);
    const hasWrite = calls.some(
      ({ presentation }) =>
        presentation.category === "write" || presentation.category === "photo",
    );
    const toolCount = calls.length;
    markers.push({
      id: message.id,
      atMs,
      kind: hasError ? "error" : hasWrite ? "outcome" : "turn",
      label: hasError
        ? `Turn needs attention · ${clockTime(message.createdAt)}`
        : hasWrite
          ? `Turn with write calls (${toolCount} tools) · ${clockTime(message.createdAt)}`
          : `Assistant turn (${toolCount} tools) · ${clockTime(message.createdAt)}`,
    });
  }
  return markers;
}

interface LastLive {
  id: string;
  trace: Pick<AgentConversation, "messages" | "settlements" | "tracing">;
  /** When the live conversation was requested. History must be newer. */
  asOf: number;
}

function useLastLiveTrace(
  id: string,
  observing: boolean,
  observed: AgentConversationObservationSnapshot,
) {
  // Keep the mounted transcript through the gap between the last live
  // event and the history response. Only the trace may use this fallback:
  // stale approval controls must never outlive their live snapshot.
  const [lastLive, setLastLive] = useState<LastLive>();
  if (
    observing &&
    observed.conversation &&
    (lastLive?.id !== id ||
      observed.conversation.messages !== lastLive.trace.messages ||
      observed.conversation.settlements !== lastLive.trace.settlements ||
      observed.conversation.tracing !== lastLive.trace.tracing ||
      (observed.asOf ?? 0) !== lastLive.asOf)
  ) {
    const { messages, settlements, tracing } = observed.conversation;
    setLastLive({
      id,
      trace: { messages, settlements, tracing },
      asOf: observed.asOf ?? 0,
    });
  }

  return lastLive;
}

/** History cached before the stream it would replace says nothing new. */
const historyIsPassed = (
  history: AgentHistory | undefined,
  live: LastLive | undefined,
) =>
  history !== undefined &&
  live !== undefined &&
  (history.asOf ?? 0) < live.asOf;

function resolveAgentSnapshot({
  observing,
  observed,
  historyData,
  historyError,
  historyPassed,
  hasAgent,
  run,
}: {
  observing: boolean;
  observed: AgentConversationObservationSnapshot;
  historyData: AgentConversation | undefined;
  historyError: Error | null;
  historyPassed: boolean;
  hasAgent: boolean;
  run: RunDetail | undefined;
}): AgentConversationObservationSnapshot {
  if (observing) return observed;
  // Preserve the last-good trace when a history refresh fails, while marking
  // phase as "error" so stale approval controls are withdrawn.
  if (historyError) {
    return {
      phase: "error",
      error: historyError,
      conversation:
        historyPassed || runInputsErased(run?.retirementReason ?? null)
          ? undefined
          : historyData,
    };
  }
  if (historyData && !historyPassed) {
    return {
      phase: historyData.status === "absent" ? "absent" : "live",
      conversation: historyData,
    };
  }
  if (hasAgent && run && !runHasAgent(run)) {
    return { phase: "absent" };
  }
  return EMPTY_AGENT_SNAPSHOT;
}

function resolveAgentTraceState({
  recordId,
  observing,
  observed,
  history,
  hasAgent,
  run,
  lastLive,
}: {
  recordId: string;
  observing: boolean;
  observed: AgentConversationObservationSnapshot;
  history: {
    data: AgentHistory | undefined;
    error: Error | null;
    isError: boolean;
    isLoading: boolean;
  };
  hasAgent: boolean;
  run: RunDetail | undefined;
  lastLive: LastLive | undefined;
}) {
  const live = lastLive?.id === recordId ? lastLive : undefined;
  const historyPassed = historyIsPassed(history.data, live);
  const agentSnapshot = resolveAgentSnapshot({
    observing,
    observed,
    historyData: history.data,
    historyError: history.error,
    historyPassed,
    hasAgent,
    run,
  });
  // Separate authoritative live observation (approvals/questions) from the
  // last-good trace (messages/outcomes that may remain visible on refresh error).
  const observationFresh =
    agentSnapshot.phase === "live" && !agentSnapshot.error;
  const authoritativeConversation = observationFresh
    ? agentSnapshot.conversation
    : undefined;
  const observedAsOf = observing
    ? (observed.asOf ?? 0)
    : (history.data?.asOf ?? 0);
  const retained =
    !observing &&
    (history.isLoading || history.isError || historyPassed) &&
    !runInputsErased(run?.retirementReason ?? null)
      ? live?.trace
      : undefined;
  const traceConversation = agentSnapshot.conversation;
  const trace = traceConversation ?? retained;
  return {
    agentSnapshot,
    observationFresh,
    authoritativeConversation,
    observedAsOf,
    historyPassed,
    traceConversation,
    trace,
  };
}

/**
 * Shared data hook for the Run workflow, evidence, trace and telemetry
 * sections. React Query and `useAgentObservation` dedupe reads across every
 * section mounted for the same Run.
 */
export function useRunConsoleData(
  record: RunOut,
  {
    includeTimeline = false,
    paused = false,
    loadHistory = true,
  }: {
    includeTimeline?: boolean;
    paused?: boolean;
    loadHistory?: boolean;
  } = {},
) {
  const queryClient = useQueryClient();
  const runQuery = useRun(record.id);
  const run = runQuery.data;
  const health = run?.health;
  const polling = () => (paused ? false : runHealthPollInterval(health));

  useEffect(() => {
    if (run && run.status !== record.status) {
      void invalidateOperationTags(queryClient, ripple.runOnly);
    }
  }, [run, record.status, queryClient]);

  const detail = useQuery({
    ...entityDetailFor("run").queryOptions(record.id),
    refetchInterval: polling,
  });

  const isAgentPurpose = agentImportRunPurpose.safeParse(
    record.purpose,
  ).success;
  const coordinatorStarted = Boolean(run?.dispatch.coordinatorStartedAt);
  const hasAgent = Boolean(
    run &&
    run.dispatch.state !== "managed_by_parent" &&
    (runHasAgent(run) ||
      coordinatorStarted ||
      (isAgentPurpose && record.purpose !== "photo_inventory")),
  );
  const active = Boolean(run && isActiveRunStatus(run.status));
  const observing = Boolean(
    !paused && run && runPollInterval(run, 2_500) && runHasAgent(run),
  );

  const observation = useAgentObservation(run?.publicId ?? "", observing);
  const observed = useSyncExternalStore(
    observation?.subscribe ?? noopAgentSubscribe,
    observation?.getSnapshot ?? emptyAgentSnapshot,
    emptyAgentSnapshot,
  );

  const lastLive = useLastLiveTrace(record.id, observing, observed);

  const historyEnabled = Boolean(
    !paused && loadHistory && run && hasAgent && !observing && runHasAgent(run),
  );
  const history = useQuery({
    queryKey: ["agent-history", record.id],
    queryFn: () => fetchAgentHistory(record.id),
    // Failures render inline with Retry inside the trace section, not as a toast.
    meta: { silentErrors: true },
    enabled: historyEnabled,
    refetchInterval: (query) =>
      paused
        ? false
        : query.state.data?.status === "running" &&
            run?.endedAt !== null &&
            run?.endedAt !== undefined &&
            Date.now() < Date.parse(run.endedAt) + USAGE_SETTLE_MS
          ? 1_000
          : false,
  });

  const {
    agentSnapshot,
    observationFresh,
    authoritativeConversation,
    observedAsOf,
    historyPassed,
    traceConversation,
    trace,
  } = resolveAgentTraceState({
    recordId: record.id,
    observing,
    observed,
    history,
    hasAgent,
    run,
    lastLive,
  });
  const refetchHistory = history.refetch;
  const historyStuck =
    historyPassed && historyEnabled && !history.isFetching && !history.isError;
  useEffect(() => {
    if (historyStuck) void refetchHistory();
  }, [historyStuck, refetchHistory]);
  const conversation = authoritativeConversation;
  const messages = useMemo(() => trace?.messages ?? [], [trace?.messages]);
  const settlements = useMemo(
    () => trace?.settlements ?? [],
    [trace?.settlements],
  );

  const settledAt = run?.endedAt
    ? Date.parse(run.endedAt) + USAGE_SETTLE_MS
    : Number.POSITIVE_INFINITY;
  const aiUsage = useQuery({
    ...runOperations.aiUsage.queryOptions({
      runId: record.id,
      limit: 1,
      includeTimeline,
    }),
    // Only Telemetry draws usage; the other sections must not poll for it.
    enabled: includeTimeline && Boolean(run),
    refetchInterval: (query) =>
      paused
        ? false
        : run?.endedAt !== null &&
            run?.endedAt !== undefined &&
            Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt) <=
              settledAt
          ? 5_000
          : runPollInterval(run, 5_000),
  });
  const usageSettled = aiUsage.dataUpdatedAt > settledAt;

  const stepRun = isStepRunPurpose(record.purpose);
  const steps = useQuery({
    ...runDetail.steps.queryOptions({ runId: record.id }),
    enabled: stepRun,
    refetchInterval: polling,
  });

  const now = useSecondClock(
    Boolean(!paused && health && health.verdict !== "ended"),
  );

  const stepOverview = useMemo(
    () =>
      stepRun && steps.data
        ? runOverview(steps.data, undefined, now, steps.data.input)
        : null,
    [stepRun, steps.data, now],
  );

  const annunciator = useMemo(
    () => (run ? buildAnnunciatorTiles({ run, messages, now }) : null),
    [run, messages, now],
  );

  const waterfallMarkers = useMemo(
    () => deriveWaterfallMarkers(messages),
    [messages],
  );

  const refreshConversation = () => {
    if (observation) observation.refresh();
    else void history.refetch();
  };

  const promptMutation = useMutation({
    mutationFn: async (value: string) => {
      const response = await fetch(agentUrl(record.id), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          agentPromptSchema.parse({ kind: "user", body: value }),
        ),
      });
      if (!response.ok)
        throw new Error(`Agent prompt responded ${response.status}`);
      return response.json();
    },
    onSuccess: () => {
      refreshConversation();
    },
  });

  const workProgressEnvelope = (detail.data ?? record).fields?.workProgress;
  const workPhase = workProgressEnvelope
    ? (fieldValueOf(workProgressEnvelope)?.current ?? null)
    : null;

  return {
    runQuery,
    run,
    workPhase,
    active,
    hasAgent,
    observing,
    agentSnapshot,
    observationFresh,
    observedAsOf,
    authoritativeConversation,
    conversation,
    traceConversation,
    messages,
    settlements,
    tracing: trace?.tracing,
    history: observing ? { ...history, error: null, isError: false } : history,
    aiUsage,
    usageSettled,
    stepRun,
    steps,
    stepOverview,
    now,
    annunciator,
    waterfallMarkers,
    refreshConversation,
    promptMutation,
  };
}
