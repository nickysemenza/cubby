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
import { runHref } from "~/entity/routing/purchase-import-links";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { runDetail } from "~/integrations/tanstack-query/generated/domains/runDetail.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatCount } from "~/lib/number-format";

import {
  agentUrl,
  runHasAgent,
  useAgentObservation,
  type AgentConversationObservationSnapshot,
} from "./agent-observation";
import { traceTool } from "./agent-tool-renderers";
import { buildAnnunciatorTiles } from "./run-annunciator";
import { clockTime, failedPasses, useSecondClock } from "./run-health-model";
import { useRun } from "./run-lineage";
import type { WaterfallMarker } from "./run-phase-waterfall";
import { runHealthPollInterval, runPollInterval } from "./run-polling";
import { runOverview } from "./run-view-model";

export type RunOut = DetailRecordOf<"run">;

const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "cancelled",
  "failed",
  "needs_review",
  "dispatch_failed",
]);

const USAGE_SETTLE_MS = 60_000;

const EMPTY_AGENT_SNAPSHOT: AgentConversationObservationSnapshot = {
  phase: "connecting",
};
const emptyAgentSnapshot = () => EMPTY_AGENT_SNAPSHOT;
const noopAgentSubscribe = () => () => {};

type RunControlAction = Parameters<
  typeof runOperations.control.call
>[0]["action"];

export interface ArmedRunCommand {
  id: string;
  kind: "control" | "abort_agent";
  controlAction?: RunControlAction;
  label: string;
  preflight: string;
  tone: "primary" | "outline" | "destructive";
  /** If true, requires 2-step arm -> confirm before firing. */
  armed: boolean;
}

function isActiveRunStatus(status: string): boolean {
  return ACTIVE_STATUSES.has(status);
}

/**
 * Every lifecycle and recovery command this Run's current state allows,
 * unified in one list with honest preflight copy.
 */
export function unifiedRunCommands(
  run: RunDetail,
  hasActiveAgent: boolean,
): ArmedRunCommand[] {
  if (run.purpose === "agent_work") return [];
  const { health } = run;
  const commands: ArmedRunCommand[] = [];

  if (run.status.startsWith("paused")) {
    commands.push({
      id: "resume",
      kind: "control",
      controlAction: "resume",
      label: "Resume",
      preflight:
        health.waitingOn?.cause === "funding"
          ? "Resumes this paused Run. It pauses again if no AI funding source answers."
          : "Resumes this paused Run; queued work is admitted again from where it stopped.",
      tone: "primary",
      armed: true,
    });
  }

  if (
    health.verdict === "held" ||
    health.verdict === "waiting" ||
    health.verdict === "stalled"
  ) {
    commands.push({
      id: "wake_now",
      kind: "control",
      controlAction: "wake_now",
      label: "Wake now",
      preflight:
        health.waitingOn?.cause === "quiet_hours"
          ? "Starts this Run's held work now, bypassing quiet hours for this Run only."
          : health.waitingOn?.until
            ? `Wakes this Run's waiting work now instead of at ${clockTime(health.waitingOn.until)}.`
            : "Wakes this Run's waiting work now; nothing already finished runs again.",
      tone: "outline",
      armed: true,
    });
  }

  const stuck = failedPasses(health).length;
  if (health.verdict !== "ended" && stuck > 0) {
    commands.push({
      id: "retry_failed_slice",
      kind: "control",
      controlAction: "retry_failed_slice",
      label: "Retry failed slice",
      preflight: `Re-admits ${formatCount(stuck)} failed ${stuck === 1 ? "pass" : "passes"} with fresh attempts; finished work is kept.`,
      tone: "outline",
      armed: true,
    });
  }

  if (
    !run.dispatch.coordinatorStartedAt &&
    run.dispatch.state !== "started" &&
    agentImportRunPurpose.safeParse(run.purpose).success
  ) {
    commands.push(
      {
        id: "retry_dispatch",
        kind: "control",
        controlAction: "retry_dispatch",
        label: "Retry dispatch",
        preflight:
          "Re-dispatches this Run to the coordinator without erasing existing inputs.",
        tone: "primary",
        armed: true,
      },
      {
        id: "abort",
        kind: "control",
        controlAction: "abort",
        label: "Abort",
        preflight:
          "Aborts this Run permanently before the coordinator starts. Finished writes stay recorded.",
        tone: "destructive",
        armed: true,
      },
    );
  }

  if (ACTIVE_STATUSES.has(run.status)) {
    commands.push({
      id: "cancel",
      kind: "control",
      controlAction: "cancel",
      label: "Stop run",
      preflight:
        "Stops this Run after any in-flight tool settles. Already committed records remain intact.",
      tone: "destructive",
      armed: true,
    });
    if (hasActiveAgent) {
      commands.push({
        id: "abort_agent",
        kind: "abort_agent",
        label: "Abort agent",
        preflight:
          "Interrupts the live model generation immediately. The durable transcript stays intact.",
        tone: "destructive",
        armed: true,
      });
    }
  }

  if (
    TERMINAL_RUN_STATUSES.has(run.status) &&
    agentImportRunPurpose.safeParse(run.purpose).success &&
    run.purpose !== "purchase_repair" &&
    !runInputsErased(run.retirementReason)
  ) {
    if (
      run.purpose !== "photo_inventory" &&
      !run.successorRunPublicId &&
      run.status !== "dispatch_failed"
    ) {
      commands.push({
        id: "retry",
        kind: "control",
        controlAction: "retry",
        label: "Retry unresolved",
        preflight:
          "Starts a successor Run covering only unresolved targets from this Run.",
        tone: "outline",
        armed: true,
      });
    }
    commands.push({
      id: "restart",
      kind: "control",
      controlAction: "restart",
      label: run.successorRunPublicId ? "Start another run" : "Start new run",
      preflight:
        run.purpose === "photo_inventory"
          ? "Reuses these uploaded photos and existing image analysis in a new grouping Run."
          : "Starts a fresh Run with the same inputs; proposals and conversation do not carry over.",
      tone: "primary",
      armed: true,
    });
  }

  return run.dispatch.state === "managed_by_parent"
    ? commands.filter((command) => command.controlAction === "cancel")
    : commands;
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

async function fetchAgentHistory(publicId: string): Promise<AgentConversation> {
  const response = await fetch(agentUrl(publicId), {
    credentials: "same-origin",
  });
  if (!response.ok)
    throw new Error(`Agent history responded ${response.status}`);
  return agentConversationSchema.parse(await response.json());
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

function useLastLiveTrace(
  id: string,
  observing: boolean,
  observed: AgentConversationObservationSnapshot,
) {
  // Keep the mounted transcript through the gap between the last live
  // event and the history response. Only the trace may use this fallback:
  // stale approval controls must never outlive their live snapshot.
  const [lastLive, setLastLive] = useState<{
    id: string;
    trace: Pick<AgentConversation, "messages" | "settlements" | "tracing">;
  }>();
  if (
    observing &&
    observed.conversation &&
    (lastLive?.id !== id ||
      observed.conversation.messages !== lastLive.trace.messages ||
      observed.conversation.settlements !== lastLive.trace.settlements ||
      observed.conversation.tracing !== lastLive.trace.tracing)
  ) {
    const { messages, settlements, tracing } = observed.conversation;
    setLastLive({ id, trace: { messages, settlements, tracing } });
  }

  return lastLive;
}

/**
 * Unified data hook shared by Orchard Console (`?lens=summary`) and Telemetry
 * Deck (`?lens=record`). Only the Deck requests the full AI timeline.
 */
export function useRunConsoleData(
  record: RunOut,
  {
    includeTimeline = false,
    paused = false,
  }: { includeTimeline?: boolean; paused?: boolean } = {},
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
  const hasAgent = Boolean(
    run &&
    run.dispatch.state !== "managed_by_parent" &&
    (runHasAgent(run) || isAgentPurpose),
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

  const history = useQuery({
    queryKey: ["agent-history", record.id],
    queryFn: () => fetchAgentHistory(record.id),
    enabled: Boolean(!paused && run && hasAgent && !observing),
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

  const agentSnapshot: AgentConversationObservationSnapshot = observing
    ? observed
    : history.data
      ? {
          phase: history.data.status === "absent" ? "absent" : "live",
          conversation: history.data,
        }
      : history.error
        ? { phase: "error", error: history.error }
        : EMPTY_AGENT_SNAPSHOT;

  const conversation = agentSnapshot.conversation;
  const retained =
    !observing &&
    history.isLoading &&
    !runInputsErased(run?.retirementReason ?? null) &&
    lastLive?.id === record.id
      ? lastLive.trace
      : undefined;
  const trace = conversation ?? retained;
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
    enabled: Boolean(run),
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

  const controlMutation = useMutation(
    runOperations.control.mutationOptions({
      onSuccess: ({ successor }) => {
        if (successor) window.location.assign(runHref(successor.publicId));
      },
    }),
  );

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

  const abortAgentMutation = useMutation({
    mutationFn: async () => {
      const response = await fetch(`${agentUrl(record.id)}/abort`, {
        method: "POST",
        credentials: "same-origin",
      });
      if (!response.ok)
        throw new Error(`Agent abort responded ${response.status}`);
    },
    onSuccess: () => {
      refreshConversation();
      void invalidateOperationTags(queryClient, ripple.runOnly);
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
    conversation,
    messages,
    settlements,
    tracing: trace?.tracing,
    history,
    aiUsage,
    usageSettled,
    stepRun,
    steps,
    stepOverview,
    now,
    annunciator,
    waterfallMarkers,
    refreshConversation,
    controlMutation,
    promptMutation,
    abortAgentMutation,
  };
}
