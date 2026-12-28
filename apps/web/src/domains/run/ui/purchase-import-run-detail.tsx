import {
  agentConversationSchema,
  agentPromptSchema,
  type AgentConversation,
  type AgentConversationMessage,
  type AgentModelUsage,
} from "@cubby/schemas/agent-conversation";
import type { ReportRowState } from "@cubby/schemas/entity-report";
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { runInputsErased } from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from "react";

import type { RunDetail } from "~/domains/run/run.contract";
import {
  agentUrl,
  runHasAgent,
  useAgentObservation,
  type AgentConversationObservationSnapshot,
} from "~/domains/run/ui/agent-observation";
import { AgentTranscript } from "~/domains/run/ui/agent-transcript";
import { MemberSessionPanel } from "~/domains/run/ui/member-session-panel";
import { usePhotoRunReview } from "~/domains/run/ui/photo-group-review";
import {
  PhotoImportRunView,
  PhotoRunGroupingAction,
} from "~/domains/run/ui/photo-run-detail";
import { useRun } from "~/domains/run/ui/run-lineage";
import { runPollInterval } from "~/domains/run/ui/run-polling";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { runHref } from "~/entity/routing/purchase-import-links";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { useSectionEmpty } from "~/ui/data-ink/table/detail-section-state";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { Facts, FactsDensityProvider } from "~/ui/domain/facts";
import {
  RecordDetail,
  RecordDot,
  RecordList,
  RecordRow,
} from "~/ui/domain/record-list";
import { TimeIcon } from "~/ui/icons/time.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  ActionFailureNotice,
  LoadFailureView,
  QueryError,
} from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { useInspectorLevel } from "~/ui/surfaces/floating-inspector";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  AgentContextPerCall,
  AgentTokenAccounting,
} from "./agent-context-breakdown";
import {
  plannedPhotoWorkSteps,
  summarizeAgentWork,
  summarizePhotoDescriptions,
  type AgentWorkItem,
} from "./agent-work-summary";
import { BrowserRepairRunView } from "./browser-repair-run-detail";
import { RunAnchorPrefix, useRunAnchorPrefix } from "./run-anchor";

// Step timing glyph outside the eager core and entity sets.
registerAttributeIcons({
  time: TimeIcon,
});

const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "cancelled",
  "failed",
  "needs_review",
  "dispatch_failed",
]);

const EMPTY_AGENT_SNAPSHOT: AgentConversationObservationSnapshot = {
  phase: "connecting",
};

const emptyAgentSnapshot = () => EMPTY_AGENT_SNAPSHOT;
const noopAgentSubscribe = () => () => {};

type RunControlInput = Parameters<typeof runOperations.control.call>[0];

interface RunAction {
  action: RunControlInput["action"];
  label: string;
  variant?: "outline";
  disabled?: boolean;
}

/**
 * Every control this run's state offers, in one list: stop, dispatch recovery
 * for a run the agent never picked up, and the terminal retries.
 */
function runActions(run: RunDetail): RunAction[] {
  if (run.purpose === "agent_work") return [];
  const actions: RunAction[] = [];
  if (ACTIVE_STATUSES.has(run.status))
    actions.push({ action: "cancel", label: "Stop run", variant: "outline" });
  const { dispatch } = run;
  if (dispatch.state === "managed_by_parent") return actions;
  if (!dispatch.coordinatorStartedAt && dispatch.state !== "started")
    actions.push(
      { action: "retry_dispatch", label: "Retry dispatch" },
      { action: "abort", label: "Abort", variant: "outline" },
    );
  if (
    TERMINAL_RUN_STATUSES.has(run.status) &&
    agentImportRunPurpose.safeParse(run.purpose).success &&
    // `purchase_repair` Runs are started from the Purchase page rather than
    // generic target-based retry/restart controls.
    run.purpose !== "purchase_repair" &&
    // An erased Run has no inputs or targets left to retry or copy.
    !runInputsErased(run.retirementReason)
  ) {
    if (
      run.purpose !== "photo_inventory" &&
      !run.successorRunPublicId &&
      run.status !== "dispatch_failed"
    )
      actions.push({
        action: "retry",
        label: "Retry unresolved work",
        variant: "outline",
      });
    actions.push({
      action: "restart",
      label: run.successorRunPublicId
        ? "Start another run with same inputs"
        : "Start new run with same inputs",
    });
  }
  return actions;
}

/** One control mutation; a retry that creates a successor run opens it. */
function RunActionButtons({
  runId,
  actions,
  children,
}: {
  runId: RunDetail["publicId"];
  actions: readonly RunAction[];
  children?: ReactNode;
}) {
  const control = useMutation(
    runOperations.control.mutationOptions({
      onSuccess: ({ successor }) => {
        if (successor) window.location.assign(runHref(successor.publicId));
      },
    }),
  );
  if (!actions.length) return null;
  return (
    <Stack gap="sm" className="items-end">
      <Row wrap gap="sm" justify="end">
        {actions.map((item) => (
          <Button
            key={item.action}
            type="button"
            size="sm"
            variant={item.variant}
            disabled={control.isPending || item.disabled}
            onClick={() => control.mutate({ runId, action: item.action })}
          >
            {item.label}
          </Button>
        ))}
      </Row>
      {children}
      {control.isError ? (
        <ActionFailureNotice
          title="Couldn't change the run"
          error={control.error}
          onRetry={() => control.variables && control.mutate(control.variables)}
        />
      ) : null}
    </Stack>
  );
}

/** Lifecycle commands; the Run's health, waits and recovery live in its Work header. */
function RunControls({ run }: { run: RunDetail }) {
  return (
    <Stack gap="sm">
      <DetailAction>
        <RunActionButtons runId={run.publicId} actions={runActions(run)}>
          {run.purpose === "photo_inventory" &&
          TERMINAL_RUN_STATUSES.has(run.status) ? (
            <p className="max-w-md text-right text-xs text-muted-foreground">
              Reuses these uploaded photos and their existing image analysis.
              The agent groups them again in a separate run.
            </p>
          ) : null}
        </RunActionButtons>
      </DetailAction>
      {runInputsErased(run.retirementReason) ? (
        <Description size="xs">
          Retired after an unrelated source: its inputs and targets were erased
          with that Email, so it can’t be retried or restarted.
        </Description>
      ) : null}
      <RestartInputs run={run} />
    </Stack>
  );
}

/**
 * The inputs a restart copies. Lineage, cause and attempt are the Run's own
 * fields; the header's Why line and the Retries key facts draw them.
 */
function restartInputsMeta(inputs: unknown): string {
  if (typeof inputs === "object" && inputs !== null && !Array.isArray(inputs)) {
    const count = Object.keys(inputs).length;
    if (count > 0) return `${count} ${count === 1 ? "field" : "fields"} · JSON`;
  }
  return "JSON";
}

function RestartInputs({ run }: { run: RunDetail }) {
  if (!run.restartInputs) return null;
  return (
    <Panel tone="default">
      <Disclosure
        trace
        summary="Restart inputs"
        meta={restartInputsMeta(run.restartInputs)}
      >
        <Description size="xs">
          Exactly what “Start new run with same inputs” copies. Proposals,
          decisions, and the agent conversation are not carried over.
        </Description>
        <pre
          aria-label="Restart inputs JSON"
          className="mt-2 max-h-96 overflow-auto bg-muted p-2 font-mono text-xs"
        >
          {JSON.stringify(run.restartInputs, null, 2)}
        </pre>
      </Disclosure>
    </Panel>
  );
}

function AgentSurface({ run }: { run: RunDetail }) {
  if (!ACTIVE_STATUSES.has(run.status)) {
    return <TerminalAgentSurface run={run} />;
  }
  return <ActiveAgentSurface run={run} />;
}

function agentWorkHeadline(
  run: RunDetail,
  isPhotoRun: boolean,
  proposedGroups?: number,
): string {
  if (run.status === "completed")
    return isPhotoRun ? "Photo review complete" : "Purchase import complete";
  if (run.status === "failed" || run.status === "dispatch_failed")
    return "Agent work stopped";
  if (isPhotoRun && proposedGroups)
    return `${proposedGroups} item ${proposedGroups === 1 ? "group is" : "groups are"} ready for review`;
  if (isPhotoRun) return "Preparing photo groups";
  return "Working through purchase evidence";
}

/** The line under the headline, in the unit the run works in. */
function agentWorkDetail(run: RunDetail, settledGroups?: number) {
  if (run.purpose === "photo_inventory") {
    const photos = run.targets.filter(
      (target) => target.targetType === "image",
    ).length;
    return `${photos} ${photos === 1 ? "photo" : "photos"} received${settledGroups ? ` · ${settledGroups} groups settled` : ""}`;
  }
  return `${run.ordersSeen} ${run.ordersSeen === 1 ? "order" : "orders"} seen · ${run.imported} imported · ${run.updated} updated`;
}

const USAGE_SETTLE_MS = 60_000;

function AgentWorkOverview({
  run,
  messages,
  modelUsage,
  proposedGroups,
  settledGroups,
  additionalWork = [],
}: {
  run: RunDetail;
  messages: readonly AgentConversationMessage[];
  modelUsage: readonly AgentModelUsage[] | undefined;
  proposedGroups?: number;
  settledGroups?: number;
  additionalWork?: AgentWorkItem[];
}) {
  const [mountedAt] = useState(Date.now);
  // The last model call can land after the final poll, so usage keeps
  // refreshing until the Run has settled; only then can a token difference
  // mean a call the usage hook missed rather than a stale read.
  const settledAt = run.endedAt
    ? Date.parse(run.endedAt) + USAGE_SETTLE_MS
    : Number.POSITIVE_INFINITY;
  const usage = useQuery({
    ...runOperations.aiUsage.queryOptions({ runId: run.publicId, limit: 1 }),
    // Until a read (or a failed one, so errors cannot poll forever) lands
    // after the settle point, including a cached read from before it when the
    // page is revisited later.
    refetchInterval: (query) =>
      run.endedAt !== null &&
      Math.max(query.state.dataUpdatedAt, query.state.errorUpdatedAt) <=
        settledAt
        ? 5_000
        : runPollInterval(run, 5_000),
  });
  const usageSettled = usage.dataUpdatedAt > settledAt;
  // The usage poll keeps a live Run's wall clock fresh between minute ticks.
  const now = Math.max(useDisplayNow() ?? mountedAt, usage.dataUpdatedAt);
  const work = [
    ...summarizeAgentWork(messages, run.operations),
    ...additionalWork,
  ];
  const isPhotoRun = run.purpose === "photo_inventory";
  const plannedSteps = isPhotoRun
    ? plannedPhotoWorkSteps(work, run.status, proposedGroups ?? 0)
    : [];
  const headline = agentWorkHeadline(run, isPhotoRun, proposedGroups);
  const detail = agentWorkDetail(run, settledGroups);
  const wallMs = Math.max(
    0,
    (run.endedAt ? Date.parse(run.endedAt) : now) - Date.parse(run.startedAt),
  );
  const workCount = (item: AgentWorkItem) => {
    if (
      item.kind === "image-description" ||
      item.kind === "image-description-reused"
    )
      return `${item.completed} ${item.completed === 1 ? "photo" : "photos"}`;
    if (item.completed < 2) return null;
    if (item.kind === "catalog" || item.kind === "records")
      return `${item.completed} lookups`;
    return `${item.completed} times`;
  };
  return (
    <Panel tone="muted" headingAs="h3" title="Work at a glance">
      <p className="text-sm" aria-live="polite">
        {headline}
      </p>
      <p className="text-xs text-muted-foreground">{detail}</p>
      <p className="mt-2 text-xs text-muted-foreground">
        Total run wall time{" "}
        <strong className="font-semibold text-foreground tabular-nums">
          {formatDuration(wallMs)}
        </strong>
        {run.endedAt ? null : " · still running"}
      </p>
      <AgentContextPerCall messages={messages} />
      <AgentTokenAccounting
        piUsage={modelUsage}
        recorded={usage.data?.tokensByModel}
        settled={usageSettled}
      />
      <div className="mt-3 border-t border-border pt-2">
        <RecordList
          variant="timeline"
          aria-label="Run steps"
          empty="No completed work steps have been recorded yet."
        >
          {work.map((item) => {
            const state = workItemState(item);
            const toolMs =
              item.timing === "tool" ? item.durationMs : item.attemptMs;
            const elapsedMs =
              item.timing === "elapsed" ? item.durationMs : null;
            const total =
              elapsedMs !== null
                ? formatDuration(elapsedMs)
                : toolMs !== null && toolMs !== undefined
                  ? `≥${formatDuration(toolMs)}`
                  : null;
            const evidence = [
              workCount(item),
              item.failed ? `${item.failed} failed` : null,
              item.running ? `${item.running} running` : null,
            ].filter((part) => part !== null);
            return (
              <RecordRow
                key={item.kind}
                leading={<RecordDot state={state} label={STEP_LABEL[state]} />}
                primary={item.label}
                secondary={evidence.length ? evidence.join(" · ") : null}
                trailing={total}
                detail={
                  toolMs !== null && toolMs !== undefined ? (
                    <RecordDetail summary="Timing">
                      <StepTiming
                        rows={[
                          ["Tool / attempt", formatDuration(toolMs)],
                          [
                            "Waiting",
                            item.waitingMs === null ||
                            item.waitingMs === undefined
                              ? "—"
                              : `≥${formatDuration(item.waitingMs)}`,
                            item.waitingMs === undefined
                              ? "No waiting interval recorded"
                              : "Photo batch wall time outside summed completed attempts; a lower bound",
                          ],
                          [
                            "Total wall",
                            total ?? "—",
                            item.timing === "tool"
                              ? "Lower bound: summed tool calls; agent time is unmeasured"
                              : undefined,
                          ],
                        ]}
                      />
                    </RecordDetail>
                  ) : null
                }
              />
            );
          })}
          {plannedSteps.map((step) => (
            <RecordRow
              key={`planned-${step.kind}`}
              leading={<RecordDot state="not_reached" label="Not reached" />}
              primary={
                <span className="text-muted-foreground">{step.label}</span>
              }
              secondary={
                step.status === "waiting_for_you"
                  ? "Waiting for your review"
                  : "Upcoming"
              }
            />
          ))}
          {run.agentModelMs > 0 ? (
            <RecordRow
              leading={<RecordDot state="done" label={STEP_LABEL.done} />}
              primary="Agent model turns"
              secondary="Lower bound: measured model calls only"
              trailing={`≥${formatDuration(run.agentModelMs)}`}
            />
          ) : messages.length && run.endedAt ? (
            <RecordRow
              leading={<RecordDot state="skipped" label="Not recorded" />}
              primary="Agent model turns"
              secondary="No model-turn duration was stored for this run"
              trailing="Not recorded"
            />
          ) : null}
        </RecordList>
      </div>
      <Description size="2xs" className="mt-2">
        — means no timestamped interval was recorded. Agent model time includes
        reasoning and generation; it is measured per turn, then summed for the
        run, without attributing it to individual steps. Photo waiting is a
        lower bound; attempt time includes executor and network latency.
      </Description>
    </Panel>
  );
}

const STEP_LABEL = {
  done: "Done",
  running: "Running",
  warning: "Some attempts failed",
  failed: "Failed",
} as const satisfies Partial<Record<ReportRowState, string>>;

function workItemState(item: AgentWorkItem): keyof typeof STEP_LABEL {
  if (item.running) return "running";
  if (item.failed) return item.completed ? "warning" : "failed";
  return item.completed ? "done" : "running";
}

/** A step's timing breakdown, each figure with its caveat in text rather than a tooltip. */
function StepTiming({
  rows,
}: {
  rows: readonly (readonly [string, string, string?])[];
}) {
  return (
    <FactsDensityProvider density="compact">
      <Facts
        layout="list"
        facts={rows.map(([label, value, note]) => ({
          label,
          value,
          caption: note,
          icon: <AttributeIcon name="time" />,
          className: "tabular-nums",
        }))}
      />
    </FactsDensityProvider>
  );
}

function PhotoAgentWorkOverview({
  run,
  messages,
  modelUsage,
}: {
  run: RunDetail;
  messages: readonly AgentConversationMessage[];
  modelUsage: readonly AgentModelUsage[] | undefined;
}) {
  const review = usePhotoRunReview(run.publicId, run.status, runHasAgent(run));
  const descriptionWork = summarizePhotoDescriptions(
    review.data?.images ?? [],
    run.startedAt,
  );
  return (
    <AgentWorkOverview
      run={run}
      messages={messages}
      modelUsage={modelUsage}
      additionalWork={descriptionWork}
      proposedGroups={
        review.data?.review.proposals.filter(
          (proposal) => proposal.state === "proposed",
        ).length
      }
      settledGroups={
        review.data?.review.proposals.filter(
          (proposal) => proposal.state !== "proposed",
        ).length
      }
    />
  );
}

function AgentOverview({
  run,
  conversation,
}: {
  run: RunDetail;
  conversation: AgentConversation | undefined;
}) {
  const messages = conversation?.messages ?? [];
  const modelUsage = conversation?.modelUsage;
  return (
    <Stack gap="md">
      {run.purpose === "purchase_repair" ? (
        <BrowserRepairRunView
          run={run}
          browserState={conversation?.browserState}
        />
      ) : null}
      {run.purpose === "photo_inventory" ? (
        <PhotoAgentWorkOverview
          run={run}
          messages={messages}
          modelUsage={modelUsage}
        />
      ) : (
        <AgentWorkOverview
          run={run}
          messages={messages}
          modelUsage={modelUsage}
        />
      )}
    </Stack>
  );
}

/** A one-off `GET …/agent`: the whole conversation snapshot for a stopped run. */
async function fetchAgentHistory(publicId: string) {
  const response = await fetch(agentUrl(publicId), {
    credentials: "same-origin",
  });
  if (!response.ok)
    throw new Error(`Agent history responded ${response.status}`);
  return agentConversationSchema.parse(await response.json());
}

function TerminalAgentSurface({ run }: { run: RunDetail }) {
  // The Cubby agent conversation route, not a Cubby operation.
  const history = useQuery({
    queryKey: ["agent-history", run.publicId],
    queryFn: () => fetchAgentHistory(run.publicId),
    // The finish tool can end the Run just before its result is committed.
    // Refresh only through the settlement interval after the terminal write.
    refetchInterval: (query) =>
      query.state.data?.status === "running" &&
      run.endedAt !== null &&
      Date.now() < Date.parse(run.endedAt) + USAGE_SETTLE_MS
        ? 1_000
        : false,
  });
  return (
    <Section caption="This terminal run is view-only. The complete materialized conversation remains available as durable evidence.">
      {history.isLoading ? (
        <LoadingLine label="Loading agent history…" />
      ) : null}
      {history.isError ? (
        <QueryError query={history} title="the agent history" />
      ) : null}
      {history.data ? (
        <>
          <AgentOverview run={run} conversation={history.data} />
          <AgentTranscript
            tracing={history.data.tracing}
            runId={run.publicId}
            messages={history.data.messages}
            settlements={history.data.settlements}
            live={history.data.status === "running"}
            retry={history.data.retry}
            generating={Boolean(history.data.generating)}
          />
        </>
      ) : null}
    </Section>
  );
}

function ActiveAgentSurface({ run }: { run: RunDetail }) {
  const awaitingReview =
    run.status === "needs_review" ||
    Boolean(run.latestProgress?.awaitingApproval);
  const promptInputId = useId();
  const [prompt, setPrompt] = useState("");
  const queryClient = useQueryClient();
  // Shared with the photo review, which refreshes from the same stream.
  const observing = Boolean(runPollInterval(run, 2_500));
  const observation = useAgentObservation(run.publicId, observing);
  const history = useQuery({
    queryKey: ["agent-history", run.publicId],
    queryFn: () => fetchAgentHistory(run.publicId),
    enabled: !observing,
  });
  const observed = useSyncExternalStore(
    observation?.subscribe ?? noopAgentSubscribe,
    observation?.getSnapshot ?? emptyAgentSnapshot,
    emptyAgentSnapshot,
  );
  const agent: AgentConversationObservationSnapshot = observing
    ? observed
    : history.data
      ? {
          phase: history.data.status === "absent" ? "absent" : "live",
          conversation: history.data,
        }
      : history.error
        ? { phase: "error", error: history.error }
        : EMPTY_AGENT_SNAPSHOT;
  const refreshConversation = () => {
    if (observation) observation.refresh();
    else void history.refetch();
  };
  const promptMutation = useMutation({
    mutationFn: async (value: string) => {
      const response = await fetch(agentUrl(run.publicId), {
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
      setPrompt("");
      refreshConversation();
    },
  });
  const abortMutation = useMutation({
    mutationFn: async () => {
      const response = await fetch(`${agentUrl(run.publicId)}/abort`, {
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
  const messages = agent.conversation?.messages ?? [];

  return (
    <Section caption="The durable operation timeline is below; this conversation stays current through the agent stream.">
      <Row gap="sm" align="center">
        <Badge
          variant={
            !awaitingReview && agent.phase === "live" ? "positive" : "secondary"
          }
        >
          {awaitingReview ? "Awaiting review" : agent.phase}
        </Badge>
      </Row>
      {agent.phase === "absent" ? (
        <p className="text-sm text-muted-foreground">
          The agent conversation is not available yet. This view will connect
          automatically once the agent starts.
          {run.purpose === "photo_inventory" ? null : (
            <a
              className="ml-1 text-primary hover:underline"
              href="/api/import/agent/oauth/start"
            >
              Connect agent
            </a>
          )}
        </p>
      ) : null}
      <AgentOverview run={run} conversation={agent.conversation} />
      <AgentTranscript
        tracing={agent.conversation?.tracing}
        runId={run.publicId}
        messages={messages}
        settlements={agent.conversation?.settlements ?? []}
        live={agent.conversation?.status === "running"}
        retry={agent.conversation?.retry}
        generating={Boolean(agent.conversation?.generating)}
      />
      <form
        className="grid gap-2 border-t border-border/70 pt-3 md:grid-cols-[minmax(0,1fr)_auto_auto]"
        onSubmit={(event) => {
          event.preventDefault();
          const value = prompt.trim();
          if (value) promptMutation.mutate(value);
        }}
      >
        <label className="sr-only" htmlFor={promptInputId}>
          Agent prompt
        </label>
        <input
          id={promptInputId}
          className="h-11 rounded-md border border-input bg-background px-3 text-sm"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          placeholder="Give the import agent a concise instruction"
          disabled={promptMutation.isPending || agent.phase === "absent"}
        />
        <Button
          type="submit"
          disabled={
            !prompt.trim() ||
            promptMutation.isPending ||
            agent.phase === "absent"
          }
        >
          Send prompt
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => abortMutation.mutate()}
          disabled={abortMutation.isPending}
        >
          Abort agent
        </Button>
      </form>
      {promptMutation.isError || abortMutation.isError || agent.error ? (
        <ActionFailureNotice
          title={
            promptMutation.isError
              ? "Couldn't send the prompt"
              : abortMutation.isError
                ? "Couldn't abort the agent"
                : "The agent connection failed"
          }
          error={promptMutation.error ?? abortMutation.error ?? agent.error}
        />
      ) : null}
    </Section>
  );
}

/**
 * `useRun`, plus — for the one slot that owns it — a refresh of the Run
 * record once the run moves on (a control action, or the agent finishing):
 * the hero and fields read the record, not this poll.
 */
function useSyncedRun(record: RunOut) {
  const runQuery = useRun(record.id);
  const queryClient = useQueryClient();
  const liveStatus = runQuery.data?.status;
  useEffect(() => {
    if (liveStatus !== undefined && liveStatus !== record.status)
      void invalidateOperationTags(queryClient, ripple.runOnly);
  }, [liveStatus, record.status, queryClient]);
  return runQuery;
}

function RunGate({
  record,
  children,
}: {
  record: RunOut;
  children: (run: RunDetail) => ReactNode;
}) {
  const runQuery = useSyncedRun(record);
  if (runQuery.isLoading) return <LoadingLine label="Loading import run…" />;
  if (runQuery.isError)
    return (
      <LoadFailureView
        title="the import run"
        error={runQuery.error}
        onRetry={() => void runQuery.refetch()}
      />
    );
  return runQuery.data ? children(runQuery.data) : null;
}

const isActiveRun = (run: RunDetail) => ACTIVE_STATUSES.has(run.status);
const hasActiveAgent = (run: RunDetail) =>
  run.dispatch.state !== "managed_by_parent" && isActiveRun(run);
const hasAgentHistory = (run: RunDetail) =>
  run.dispatch.state !== "managed_by_parent" && !isActiveRun(run);

/** Whether the controls slot has anything to offer for this run's state. */
function hasRunControls(run: RunDetail): boolean {
  return (
    runActions(run).length > 0 ||
    runInputsErased(run.retirementReason) ||
    Boolean(run.restartInputs)
  );
}

/**
 * One declared import-run slot. Each slot gates its own visibility on the
 * shared run read: a slot that does not apply renders nothing and hides its
 * section card. The `primary` slot also owns the loading and error copy and
 * the record refresh, so the rest stay quiet until the run has loaded.
 */
function ImportRunSlot({
  record,
  visible = () => true,
  children,
}: {
  record: RunOut;
  visible?: (run: RunDetail) => boolean;
  children: (run: RunDetail) => ReactNode;
}) {
  const runQuery = useRun(record.id);
  const run = runQuery.data;
  const shown = run !== undefined && visible(run);
  useSectionEmpty(runQuery.isSuccess && !shown);
  if (!run) return null;
  return shown ? children(run) : <StatusText>No items.</StatusText>;
}

/** Run detail slot: control actions and restart inputs. */
export function RunImportControls({ record }: { record: RunOut }) {
  if (record.purpose === "member_session")
    return <MemberSessionPanel code={record.id} />;
  return (
    <ImportRunSlot record={record} visible={hasRunControls}>
      {(run) => <RunControls run={run} />}
    </ImportRunSlot>
  );
}

/** Run detail slot: the live agent conversation while the run is live. */
export function RunImportAgentActive({ record }: { record: RunOut }) {
  return (
    <ImportRunSlot record={record} visible={hasActiveAgent}>
      {(run) => <ActiveAgentSurface run={run} />}
    </ImportRunSlot>
  );
}

/** Run detail slot: the view-only agent history once the run has stopped. */
export function RunImportAgentStopped({ record }: { record: RunOut }) {
  return (
    <ImportRunSlot record={record} visible={hasAgentHistory}>
      {(run) => <TerminalAgentSurface run={run} />}
    </ImportRunSlot>
  );
}

/**
 * Dedicated high-density Run detail slot for `purchase_repair` Runs.
 * Surfaces decisions, applied changes (with instant Undo), and Evidence right
 * at the top, followed by the live trace and optional diagnostics.
 */
export function RunBrowserRepair({ record }: { record: RunOut }) {
  const inspector = useInspectorLevel();
  const instanceId = useId();
  const inheritedPrefix = useRunAnchorPrefix();
  const prefix =
    inheritedPrefix || (inspector ? `inspector-${instanceId}-` : "");
  return (
    <RunAnchorPrefix value={prefix}>
      <RunGate record={record}>
        {(run) => <BrowserRepairRunWorkspace run={run} />}
      </RunGate>
    </RunAnchorPrefix>
  );
}

function BrowserRepairRunWorkspace({ run }: { run: RunDetail }) {
  const prefix = useRunAnchorPrefix();
  const active = isActiveRun(run);
  const observing = Boolean(runPollInterval(run, 2_500)) && runHasAgent(run);
  const observation = useAgentObservation(run.publicId, observing);
  const liveSnapshot = useSyncExternalStore(
    observation?.subscribe ?? noopAgentSubscribe,
    observation?.getSnapshot ?? emptyAgentSnapshot,
    emptyAgentSnapshot,
  );
  const history = useQuery({
    queryKey: ["agent-history", run.publicId],
    queryFn: () => fetchAgentHistory(run.publicId),
    enabled: !observing,
    refetchInterval: (query) =>
      query.state.data?.status === "running" &&
      run.endedAt !== null &&
      Date.now() < Date.parse(run.endedAt) + USAGE_SETTLE_MS
        ? 1_000
        : false,
  });
  const conversation = observing ? liveSnapshot.conversation : history.data;
  const messages = conversation?.messages ?? [];
  const settlements = conversation?.settlements ?? [];
  const modelUsage = conversation?.modelUsage;
  const refresh = () => {
    if (observation) observation.refresh();
    else void history.refetch();
  };

  return (
    <Stack gap="sm">
      <DetailAction>
        <RunActionButtons runId={run.publicId} actions={runActions(run)} />
      </DetailAction>
      <BrowserRepairRunView
        run={run}
        browserState={conversation?.browserState}
        onRefresh={refresh}
      />
      {messages.length || settlements.length ? (
        <RunAnchorPrefix value={`${prefix}repair-trace-`}>
          <AgentTranscript
            tracing={conversation?.tracing}
            runId={run.publicId}
            messages={messages}
            settlements={settlements}
            live={active && conversation?.status === "running"}
            retry={conversation?.retry}
            generating={Boolean(conversation?.generating)}
          />
        </RunAnchorPrefix>
      ) : history.isError || liveSnapshot.error ? (
        <StatusText>Pi activity could not load.</StatusText>
      ) : active ? (
        <StatusText>Waiting for Pi activity…</StatusText>
      ) : null}
      <Panel tone="default">
        <Disclosure trace summary="Diagnostics · tokens & restart inputs">
          <Stack gap="md" className="pt-2">
            {messages.length > 0 ? (
              <>
                <AgentContextPerCall messages={messages} />
                <AgentTokenAccounting
                  piUsage={modelUsage}
                  recorded={undefined}
                  settled={!active}
                />
              </>
            ) : null}
            <RestartInputs run={run} />
            <EntityReportSlot
              slot="run.import-timeline"
              id={run.publicId}
              status={run.status}
              nested
            />
          </Stack>
        </Disclosure>
      </Panel>
    </Stack>
  );
}

/**
 * Run detail slot for an agent-proposed photo review.
 */
export function RunPhotoBatch({ record }: { record: RunOut }) {
  return (
    <RunGate record={record}>
      {(run) => (
        <>
          <RunControls run={run} />
          <PhotoImportRunView run={run} />
          {run.dispatch?.eventId ? (
            <Section
              headingAs="h2"
              title={isActiveRun(run) ? "Live agent" : "Agent history"}
            >
              <AgentSurface run={run} />
            </Section>
          ) : null}
          <Panel tone="default">
            <Disclosure trace summary="Durable transcript">
              <div className="pt-2">
                <EntityReportSlot
                  slot="run.import-timeline"
                  id={run.publicId}
                  status={run.status}
                  nested
                />
              </div>
            </Disclosure>
          </Panel>
        </>
      )}
    </RunGate>
  );
}

/** The import agent's commands in the Run header. */
export function RunAgentActions({ record }: { record: RunOut }) {
  return agentImportRunPurpose.safeParse(record.purpose).success ? (
    <RunAgentActionRead record={record} />
  ) : null;
}
function RunAgentActionRead({ record }: { record: RunOut }) {
  const query = useSyncedRun(record);
  return query.data ? (
    <>
      {query.data.purpose === "photo_inventory" ? (
        <PhotoRunGroupingAction run={query.data} />
      ) : null}
      <RunActionButtons
        runId={query.data.publicId}
        actions={runActions(query.data)}
      />
    </>
  ) : null;
}

type RunOut = DetailRecordOf<"run">;
