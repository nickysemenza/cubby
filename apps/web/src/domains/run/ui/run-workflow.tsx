import type { AgentConversationMessage } from "@cubby/schemas/agent-conversation";
import type { BrowserLiveState } from "@cubby/schemas/browser-repair";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { captureStopExplanation } from "@cubby/schemas/product-capture-research";
import {
  hasImportRunReports,
  isStepRunPurpose,
  OWNED_AI_WORK_PURPOSES,
  runInputsErased,
} from "@cubby/schemas/run-fields";
import {
  formatRunWorkPhaseEstimate,
  type RunWorkPhase,
} from "@cubby/schemas/run-work-progress";
import { STALE_RUN_GRACE_MINUTES } from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import {
  type Dispatch,
  type SetStateAction,
  useId,
  useRef,
  useState,
} from "react";

import type { RunDetail } from "~/domains/run/run.contract";
import { GATE_STATUS_LABEL } from "~/domains/system/ui/sources/provider-gate-model";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { PageNotice } from "~/entity/entity-detail/page/page-notice";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Picker } from "~/ui/forms/picker";
import { BreakdownIcon } from "~/ui/icons/breakdown.gen";
import { ErrorIcon } from "~/ui/icons/error.gen";
import { InfoIcon } from "~/ui/icons/info.gen";
import { SendIcon } from "~/ui/icons/send.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { AgentTranscript, type TraceFilter } from "./agent-transcript";
import { RunAuthorizeAgentLink } from "./authorize-agent-link";
import {
  RepairChangesSection,
  RepairInterventionAlert,
  RepairOutcomeSection,
  useBrowserRepairController,
} from "./browser-repair-run-detail";
import { MemberSessionPanel } from "./member-session-panel";
import { PhotoImportRunView } from "./photo-run-detail";
import { ProductResearchRunChanges } from "./product-research-run-changes";
import { RunAnchorPrefix } from "./run-anchor";
import { RunCommands } from "./run-commands";
import { useRunConsoleData, type RunOut } from "./run-console-shared";
import { RunDecisions, RunStepsDetail } from "./run-detail";
import { RunEvaluations } from "./run-evaluations";
import { formatCountdown, verdictReason } from "./run-health-model";
import { RunPhaseWaterfall } from "./run-phase-waterfall";
import { RunTargetsTable } from "./run-targets";
import { humanizeKey } from "./run-view-model";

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

const FAILURE_CODE_LABEL: Record<string, string> = {
  agent_failed: "Agent stopped with an error",
  agent_aborted: "Agent was interrupted",
  dispatch_failed: "Could not start the agent",
  dispatch_aborted: "Dispatch was aborted",
  execution_limit: "AI funding limit reached",
  job_failed: "Background work failed",
  user_cancelled: "Stopped by member",
  run_cancelled: "Run cancelled",
  stale_run_reaped: "Stopped after timing out",
  auth_required: "Account needs re-authorization",
};

function failureCodeTitle(code: string | null): string {
  if (!code) return "Run failed";
  return FAILURE_CODE_LABEL[code] ?? humanizeKey(code);
}

function LiveStatusStrip({
  run,
  workPhase,
  now,
  timelineOpen,
  onToggleTimeline,
  canToggleTimeline,
}: {
  run: RunDetail;
  workPhase: RunWorkPhase | null;
  now: number;
  timelineOpen: boolean;
  onToggleTimeline: () => void;
  canToggleTimeline: boolean;
}) {
  const { health } = run;
  const ended = health.verdict === "ended";
  const activeWork =
    !ended && workPhase
      ? formatRunWorkPhaseEstimate(
          workPhase,
          formatInstant(workPhase.sampledAt, "dateShortTime"),
        )
      : null;
  const nextWake =
    !ended && health.nextWakeAt
      ? formatCountdown(Date.parse(health.nextWakeAt), now)
      : null;

  if (!activeWork && !nextWake && !canToggleTimeline) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5 text-xs text-muted-foreground tabular-nums">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {activeWork ? (
          <span>
            Remaining{" "}
            <strong className="font-mono font-medium text-foreground">
              {activeWork}
            </strong>
          </span>
        ) : null}
        {nextWake ? (
          <span>
            Next wake{" "}
            <strong className="font-mono font-medium text-foreground">
              {nextWake}
            </strong>
          </span>
        ) : null}
      </div>
      {canToggleTimeline ? (
        <Button
          type="button"
          size="xs"
          variant={timelineOpen ? "secondary" : "ghost"}
          aria-expanded={timelineOpen}
          title="Toggle phase timeline (T)"
          onClick={onToggleTimeline}
        >
          <BreakdownIcon className="size-3.5" aria-hidden="true" />
          Timeline
          <Kbd className="ml-0.5 hidden sm:inline-flex">T</Kbd>
        </Button>
      ) : null}
    </div>
  );
}

function AffectedPurchasesList({
  purchases,
  highlightedEntityIds,
  onHoverEntityIds,
}: {
  purchases: RunDetail["affectedPurchases"];
  highlightedEntityIds: ReadonlySet<string>;
  onHoverEntityIds: (ids: ReadonlySet<string>) => void;
}) {
  if (purchases.length === 0) return null;
  return (
    <section aria-label="What changed" className="grid min-w-0 gap-2">
      <div className="flex items-baseline gap-2">
        <h3 className="text-sm font-semibold text-foreground-strong">
          Purchases changed
        </h3>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {formatCount(purchases.length)}
        </span>
      </div>
      <RecordList aria-label="Purchases changed">
        {purchases.map((purchase) => {
          const highlighted = highlightedEntityIds.has(purchase.shortcode);
          return (
            <div
              key={purchase.shortcode}
              className="contents"
              data-highlighted={highlighted ? "true" : undefined}
              onMouseEnter={() =>
                onHoverEntityIds(new Set([purchase.shortcode]))
              }
              onMouseLeave={() => onHoverEntityIds(new Set())}
            >
              <RecordRow
                className={highlighted ? "bg-row-selected/60" : undefined}
                leading={<RecordDot state="done" label="Changed" />}
                primary={
                  <RecordPillHost host="mixed">
                    <EntityRefLink
                      entity="purchase"
                      id={purchase.shortcode}
                      name={purchase.displayName}
                    />
                  </RecordPillHost>
                }
                trailing={
                  purchase.orderId ? (
                    <span className="font-mono text-xs text-muted-foreground">
                      #{purchase.orderId}
                    </span>
                  ) : null
                }
              />
            </div>
          );
        })}
      </RecordList>
    </section>
  );
}

function LiveAgentWork({
  run,
  data,
  isPhotoRun,
  isRepair,
  prompt,
  onPromptChange,
  traceFilter,
  onTraceFilterChange,
  highlightedEntityIds,
  onHoverEntityIds,
  messageJump,
}: {
  run: RunDetail;
  data: ReturnType<typeof useRunConsoleData>;
  isPhotoRun: boolean;
  isRepair: boolean;
  /** Held by the workflow: this panel comes and goes with the agent. */
  prompt: string;
  onPromptChange: Dispatch<SetStateAction<string>>;
  traceFilter: TraceFilter;
  onTraceFilterChange: (next: TraceFilter) => void;
  highlightedEntityIds: ReadonlySet<string>;
  onHoverEntityIds: (ids: ReadonlySet<string>) => void;
  messageJump: { id: string } | null;
}) {
  const composerId = useId();
  const promptRef = useRef(prompt);
  promptRef.current = prompt;

  const canSendPrompt =
    data.active &&
    data.hasAgent &&
    data.agentSnapshot.phase !== "absent" &&
    !isRepair;

  const phaseLabel = !data.active
    ? "History"
    : data.agentSnapshot.phase === "live"
      ? "Live"
      : data.agentSnapshot.phase === "connecting"
        ? "Connecting"
        : data.agentSnapshot.phase === "absent"
          ? "Waiting"
          : "Offline";

  return (
    <section
      aria-label="Current work"
      className="grid min-w-0 grid-cols-1 gap-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Row gap="xs" align="center">
          <h3 className="text-sm font-semibold text-foreground-strong">
            Agent trace
          </h3>
          <Badge
            variant={
              data.active && data.agentSnapshot.phase === "live"
                ? "positive"
                : "secondary"
            }
            size="xs"
          >
            {phaseLabel}
          </Badge>
        </Row>
        {data.messages.length > 0 ? (
          <Picker
            mode="segmented"
            label="Filter trace"
            options={TRACE_FILTER_OPTIONS}
            value={traceFilter}
            onValueChange={(next) => {
              if (
                next === "all" ||
                next === "thinking" ||
                next === "tools" ||
                next === "writes" ||
                next === "errors"
              ) {
                onTraceFilterChange(next);
              }
            }}
          />
        ) : null}
      </div>

      {data.agentSnapshot.phase === "absent" && data.active ? (
        <p className="text-xs text-muted-foreground">
          Waiting for the agent stream to connect.
          {!isPhotoRun ? (
            <a
              className="ml-1.5 text-link hover:underline"
              href="/api/import/agent/oauth/start"
            >
              Connect agent
            </a>
          ) : null}
        </p>
      ) : null}

      {data.agentSnapshot.error || data.history.error ? (
        <ActionFailureNotice
          title="Couldn't load the agent conversation"
          error={data.agentSnapshot.error ?? data.history.error!}
          onRetry={() => data.refreshConversation()}
        />
      ) : null}

      <AgentTranscript
        tracing={data.tracing}
        runId={run.publicId}
        messages={data.messages}
        settlements={data.settlements}
        live={data.active && data.conversation?.status === "running"}
        retry={data.conversation?.retry}
        generating={Boolean(data.conversation?.generating)}
        staleHeartbeat={data.annunciator?.staleHeartbeat}
        now={data.now}
        runStartedAtMs={Date.parse(run.startedAt)}
        onRevealAll={() => onTraceFilterChange("all")}
        hideHeader
        filter={traceFilter}
        highlightedEntityIds={highlightedEntityIds}
        messageJump={messageJump}
        onHoverEntityIds={onHoverEntityIds}
      />

      {canSendPrompt ? (
        <form
          className="mt-1 flex items-center gap-2 border-t border-border pt-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            const submitted = promptRef.current;
            const trimmed = submitted.trim();
            if (!trimmed) return;
            data.promptMutation.mutate(trimmed, {
              onSuccess: () => {
                // Keep anything the member typed while the send was in flight.
                onPromptChange((current) =>
                  current === submitted ? "" : current,
                );
              },
            });
          }}
        >
          <label className="sr-only" htmlFor={composerId}>
            Steer live agent
          </label>
          <input
            id={composerId}
            className="h-9 min-w-0 flex-1 rounded-control border border-input bg-sheet px-3 text-sm text-foreground placeholder:text-muted-foreground"
            value={prompt}
            onChange={(event) => onPromptChange(event.target.value)}
            placeholder="Steer the live agent with a concise instruction…"
          />
          <Button
            type="submit"
            size="sm"
            disabled={!prompt.trim() || data.promptMutation.isPending}
          >
            <SendIcon className="size-3.5" aria-hidden="true" />
            Send
          </Button>
        </form>
      ) : null}

      {data.promptMutation.isError ? (
        <ActionFailureNotice
          title="Couldn't send the instruction"
          error={data.promptMutation.error}
        />
      ) : null}
    </section>
  );
}

/**
 * The single `workflow: true` section owning every Run kind: purchase repair,
 * photo inventory, mail/purchase import, member session, step runs, owned AI
 * work, and plain agent/system runs.
 *
 * `place.opening` fixes the reading order when the page opens so finishing
 * never moves the page. Photo purpose, review stage, current question, and
 * agent activity remain independent inputs.
 */
export const RunWorkflow: DetailSlotComponent<"run"> = ({ record, place }) => {
  return (
    <RunAnchorPrefix value={place.anchor("w-")}>
      <RunWorkflowBody record={record} opening={place.opening} />
    </RunAnchorPrefix>
  );
};

function RunFailureNotice({
  run,
  stateReason,
}: {
  run: RunDetail;
  stateReason: string | null;
}) {
  const captureStop = run.captureStopCode;
  const failureDetail = captureStop
    ? captureStopExplanation[captureStop]
    : run.dispatch.error;
  const hasFailure = Boolean(run.failureCode || failureDetail);
  const completedWithWarning = run.status === "completed";
  if (!hasFailure) return null;
  return (
    <Alert
      variant={completedWithWarning ? "warning" : "destructive"}
      data-testid="run-failure-alert"
      data-says-state-reason={
        failureDetail != null && failureDetail === stateReason ? "" : undefined
      }
    >
      {completedWithWarning ? (
        <WarningIcon aria-hidden="true" />
      ) : (
        <ErrorIcon aria-hidden="true" />
      )}
      <AlertTitle>
        {completedWithWarning
          ? "Run completed with a warning"
          : captureStop
            ? "Chrome stopped reading"
            : failureCodeTitle(run.failureCode)}
      </AlertTitle>
      {failureDetail ? (
        <AlertDescription className="wrap-anywhere">
          {failureDetail}
          {captureStop && (
            <>
              {" "}
              <code className="text-2xs">{captureStop}</code>
            </>
          )}
        </AlertDescription>
      ) : completedWithWarning && run.failureCode ? (
        <AlertDescription>{failureCodeTitle(run.failureCode)}</AlertDescription>
      ) : null}
    </Alert>
  );
}

function RunNeedsYou({
  record,
  run,
  data,
  isRepair,
  isPhotoRun,
  isImportRun,
  repair,
}: {
  record: RunOut;
  run: RunDetail;
  data: ReturnType<typeof useRunConsoleData>;
  isRepair: boolean;
  isPhotoRun: boolean;
  isImportRun: boolean;
  repair: ReturnType<typeof useBrowserRepairController>;
}) {
  const { health } = run;
  const reason = verdictReason(health, data.now);
  const recordStalled = Boolean(fieldValueOf(record.fields.stalled));
  const recordStateReason = fieldValueOf(record.fields.stateReason) ?? null;
  const recordWaitingOn = fieldValueOf(record.fields.waitingOn) ?? null;
  const isStalled =
    health.verdict === "stalled" ||
    (health.verdict !== "ended" && recordStalled);
  const hasHoldOrStall =
    isStalled ||
    (health.verdict !== "ended" &&
      (health.verdict === "held" || Boolean(health.waitingOn)));
  const closedGate =
    health.externalGate && health.externalGate.status !== "open"
      ? health.externalGate
      : null;
  const stallWaitReason =
    reason ??
    health.stallReason ??
    recordStateReason ??
    recordWaitingOn?.label ??
    (isPhotoRun
      ? `No photo processing progress has been recorded for more than ${STALE_RUN_GRACE_MINUTES} minutes.`
      : run.dispatch.eventId
        ? `No progress has been recorded from the agent for more than ${STALE_RUN_GRACE_MINUTES} minutes.`
        : `This run has not reported progress for more than ${STALE_RUN_GRACE_MINUTES} minutes.`);
  // The header drops its copy of a reason the notice under it gives in full.
  const saysStateReason = (text: string | null | undefined) =>
    text != null && text === recordStateReason ? "" : undefined;
  const stallCommandIds = new Set([
    "wake_now",
    "retry_failed_slice",
    "resume",
    "retry",
    "restart",
  ]);
  // An empty answer is an answer: the commands were withdrawn.
  const availableCommands = run.availableCommands ?? record.availableCommands;
  const stallCommands = isStalled
    ? availableCommands.filter((command) => stallCommandIds.has(command.id))
    : [];
  const stallNextStep = isStalled
    ? "Open Telemetry to inspect the last recorded step."
    : null;

  const hasOpenWork =
    run.reportedWork.length > 0 ||
    run.operations.some(
      (op) =>
        op.state !== "completed" &&
        op.state !== "failed" &&
        op.state !== "cancelled",
    ) ||
    Boolean(
      data.steps.data?.steps.some(
        (step) => step.state !== "done" && step.state !== "failed",
      ),
    );

  return (
    <Stack gap="sm" className="empty:hidden">
      <PageNotice>
        {data.runQuery.isError ? (
          <ActionFailureNotice
            title="Couldn't refresh run status"
            error={data.runQuery.error}
            onRetry={() => void data.runQuery.refetch()}
          />
        ) : null}

        <RunFailureNotice run={run} stateReason={recordStateReason} />

        {hasHoldOrStall ? (
          <Alert
            variant="warning"
            data-testid="run-wait-alert"
            data-says-state-reason={saysStateReason(stallWaitReason)}
          >
            <WarningIcon aria-hidden="true" />
            <AlertTitle>{isStalled ? "Run is stuck" : "Waiting"}</AlertTitle>
            <AlertDescription className="space-y-1.5">
              {stallWaitReason ? (
                <p className="text-foreground">{stallWaitReason}</p>
              ) : null}
              {stallCommands.length > 0 ? (
                <RunCommands runId={record.id} commands={stallCommands} />
              ) : null}
              {stallNextStep ? (
                <p className="text-xs text-muted-foreground">{stallNextStep}</p>
              ) : null}
              {closedGate ? (
                <p className="text-xs text-muted-foreground">
                  External gate: {closedGate.label} ·{" "}
                  {GATE_STATUS_LABEL[closedGate.status]}
                  {closedGate.upstream429Count > 0
                    ? ` · ${formatCount(closedGate.upstream429Count)}× 429`
                    : ""}
                </p>
              ) : null}
              <Row gap="sm" wrap align="center">
                {health.waitingOn?.cause === "funding" ? (
                  <Link
                    to="/system/infra"
                    search={{ view: "usage" }}
                    hash="ai-funding"
                    className="text-xs font-medium text-link hover:underline"
                  >
                    Review AI funding
                  </Link>
                ) : null}
                <RunAuthorizeAgentLink run={run} />
              </Row>
            </AlertDescription>
          </Alert>
        ) : null}

        {isRepair && repair.unconfirmedDelivery ? (
          <Alert variant="warning" data-testid="repair-send-unconfirmed">
            <WarningIcon aria-hidden="true" />
            <AlertTitle className="text-xs">
              Response delivery wasn't confirmed
            </AlertTitle>
            <AlertDescription className="mt-1 space-y-2 text-xs">
              <p className="text-foreground">
                Check the run status before answering again. Your draft is kept
                if the question is still open.
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => data.refreshConversation()}
              >
                Check run status
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        {isRepair && repair.intervention && repair.replyKey ? (
          <RepairInterventionAlert
            key={repair.replyKey}
            runId={run.publicId}
            intervention={repair.intervention}
            replyKey={repair.replyKey}
            draft={repair.draft}
            onDraftChange={repair.setDraft}
            onSubmitted={repair.clearSubmittedDraft}
            onSendResult={repair.recordSendResult}
            chromeConnected={repair.chromeConnected}
            submitting={repair.submitting}
            setSubmitting={repair.setSubmitting}
            onOpenInChrome={(url) => void repair.handleOpenInChrome(url)}
            onRefresh={data.refreshConversation}
          />
        ) : null}
      </PageNotice>

      {isImportRun && !isPhotoRun && run.preparedOrders.length > 0 ? (
        <section aria-label="Prepared orders" className="grid min-w-0 gap-2">
          <div className="flex items-baseline gap-2">
            <h3 className="text-sm font-semibold text-foreground-strong">
              Prepared orders
            </h3>
            <Badge variant="info" size="xs">
              {formatCount(run.preparedOrders.length)}
            </Badge>
          </div>
          <EntityReportSlot
            slot="run.import-prepared-orders"
            id={record.id}
            status={record.status}
            nested
          />
        </section>
      ) : null}

      {hasOpenWork ? (
        <EntityReportSlot
          slot="run.open-work"
          id={record.id}
          status={record.status}
          nested
        />
      ) : null}

      {runInputsErased(run.retirementReason) ? (
        <Alert variant="default">
          <InfoIcon aria-hidden="true" />
          <AlertDescription className="text-xs text-muted-foreground">
            Retired after an unrelated source: inputs and targets were erased,
            so this run cannot be retried or restarted.
          </AlertDescription>
        </Alert>
      ) : null}
    </Stack>
  );
}

function RunOutcomeAndChanges({
  record,
  run,
  data,
  isRepair,
  isImportRun,
  isStepRun,
  isMemberSession,
  isOwnedAiWork,
  lastGoodBrowserState,
  repair,
  highlightedEntityIds,
  onHoverEntityIds,
}: {
  record: RunOut;
  run: RunDetail;
  data: ReturnType<typeof useRunConsoleData>;
  isRepair: boolean;
  isImportRun: boolean;
  isStepRun: boolean;
  isMemberSession: boolean;
  isOwnedAiWork: boolean;
  lastGoodBrowserState: BrowserLiveState | undefined;
  repair: ReturnType<typeof useBrowserRepairController>;
  highlightedEntityIds: ReadonlySet<string>;
  onHoverEntityIds: (ids: ReadonlySet<string>) => void;
}) {
  // These kinds of run draw their own outcome. Targets and purchases are only
  // part of what a run changed, so they never replace the full list.
  const hasOwnOutcome =
    isRepair || isStepRun || isMemberSession || isOwnedAiWork;
  const showProductResearch =
    !data.active &&
    (run.purpose === "product_enrichment" ||
      (isRepair &&
        (run.trigger === "scheduled" ||
          lastGoodBrowserState?.repairWrites?.some(
            (write) => write.kind === "save_product_fact",
          ))));

  return (
    <Stack gap="md" className="empty:hidden">
      {isRepair ? (
        lastGoodBrowserState ? (
          <div data-repair-run-view="">
            <Stack gap="md">
              <RepairOutcomeSection
                browserState={lastGoodBrowserState}
                controller={repair}
              />
              <RepairChangesSection
                run={run}
                browserState={lastGoodBrowserState}
                controller={repair}
                highlightedEntityIds={highlightedEntityIds}
                onHoverEntityIds={onHoverEntityIds}
              />
            </Stack>
          </div>
        ) : data.history.isLoading && data.hasAgent ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <section aria-label="Outcome" className="grid min-w-0 gap-1">
            <h3 className="text-sm font-semibold text-foreground-strong">
              Outcome
            </h3>
            <p className="text-sm text-foreground">
              {run.notes ??
                (run.ordersSeen > 0 || run.updated > 0
                  ? `${countLabel(run.ordersSeen, "order")} checked${run.updated > 0 ? ` · ${countLabel(run.updated, "repair write")}` : ""}`
                  : "No repair findings were recorded for this run.")}
            </p>
            {run.notes && (run.ordersSeen > 0 || run.updated > 0) ? (
              <p className="text-xs text-muted-foreground tabular-nums">
                {countLabel(run.ordersSeen, "order")} checked
                {run.updated > 0
                  ? ` · ${countLabel(run.updated, "repair write")}`
                  : ""}
              </p>
            ) : null}
          </section>
        )
      ) : null}

      {showProductResearch ? (
        <ProductResearchRunChanges runId={run.publicId} />
      ) : null}

      {isImportRun ? (
        <EntityReportSlot
          slot="run.import-stats"
          id={record.id}
          status={record.status}
          nested
        />
      ) : null}

      {isStepRun ? <RunDecisions record={record} /> : null}

      {!isRepair && run.targets.length > 0 ? (
        <section aria-label="Items and outcomes" className="grid min-w-0 gap-2">
          <div className="flex items-baseline gap-2">
            <h3 className="text-sm font-semibold text-foreground-strong">
              Outcomes
            </h3>
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {formatCount(run.targets.length)}
            </span>
          </div>
          <RunTargetsTable key={record.id} rows={run.targets} />
        </section>
      ) : null}

      {!isRepair && run.affectedPurchases.length > 0 ? (
        <AffectedPurchasesList
          purchases={run.affectedPurchases}
          highlightedEntityIds={highlightedEntityIds}
          onHoverEntityIds={onHoverEntityIds}
        />
      ) : null}

      {isImportRun ? (
        <Disclosure trace summary="Progress & control history">
          <div className="pt-2">
            <EntityReportSlot
              slot={
                data.active
                  ? "run.import-progress-live"
                  : "run.import-progress-stopped"
              }
              id={record.id}
              status={record.status}
              nested
            />
          </div>
        </Disclosure>
      ) : null}

      {!hasOwnOutcome ? (
        <PlainRunResults record={record} run={run} hideCounts={isImportRun} />
      ) : null}
    </Stack>
  );
}

function RunWorkflowBody({
  record,
  opening,
}: {
  record: RunOut;
  opening: "live" | "finished";
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const isRepair = record.purpose === "purchase_repair";
  const isPhotoRun = record.purpose === "photo_inventory";
  const isMemberSession = record.purpose === "member_session";
  const isOwnedAiWork = OWNED_AI_WORK_PURPOSES.some(
    (purpose) => purpose === record.purpose,
  );
  const isStepRun = isStepRunPurpose(record.purpose);
  const isImportRun = hasImportRunReports(record.purpose);

  // Only load finished agent history inside the workflow when it renders
  // repair state or opened live; finished non-repair traces load on unfold.
  const data = useRunConsoleData(record, {
    loadHistory: isRepair || opening === "live",
  });
  const [prompt, setPrompt] = useState("");
  const [traceFilter, setTraceFilter] = useState<TraceFilter>("all");
  const [highlightedEntityIds, setHighlightedEntityIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [messageJump, setMessageJump] = useState<{ id: string } | null>(null);
  const [cursorMs, setCursorMs] = useState<number | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(false);

  const run = data.run;

  // Last-good trace renders read-only outcome/changes; only fresh observation
  // supplies actionable approval/intervention controls.
  const lastGoodBrowserState = isRepair
    ? data.traceConversation?.browserState
    : undefined;
  const authoritativeIntervention = isRepair
    ? (data.authoritativeConversation?.browserState?.pendingIntervention ??
      null)
    : null;
  const repair = useBrowserRepairController({
    run,
    runId: record.id,
    browserState: lastGoodBrowserState,
    authoritativeIntervention,
    observationFresh: data.observationFresh,
    observedAsOf: data.observedAsOf,
    onRefresh: data.refreshConversation,
  });

  const canToggleTimeline = Boolean(
    run &&
    (run.health.phases.length > 0 ||
      Boolean(data.stepOverview) ||
      data.waterfallMarkers.length > 0),
  );

  useScopedHotkeys(
    (event) => {
      const root = rootRef.current;
      if (
        !root ||
        root.closest("[hidden], [aria-hidden='true'], [inert]") !== null
      )
        return false;
      const style = getComputedStyle(root);
      if (style.display === "none" || style.visibility === "hidden")
        return false;
      if (!canToggleTimeline || (event.key !== "t" && event.key !== "T"))
        return false;
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat)
        return false;
      setTimelineOpen((open) => !open);
      return true;
    },
    { ownerRef: rootRef },
  );

  if (data.runQuery.isPending && !run) {
    return (
      <Stack gap="md">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-44 w-full" />
      </Stack>
    );
  }

  if (!run) {
    return (
      <InlineLoadFailure
        error={data.runQuery.error ?? new Error("Run data unavailable")}
        title="this Run"
        onRetry={() => void data.runQuery.refetch()}
      />
    );
  }

  const showLiveAgent = data.hasAgent && (opening === "live" || data.active);
  const showLiveStatusStrip = opening === "live" || data.active;
  const showLiveProgress =
    !data.hasAgent &&
    !isStepRun &&
    !isMemberSession &&
    !isOwnedAiWork &&
    !isPhotoRun &&
    !isImportRun;

  const needsYou = (
    <RunNeedsYou
      record={record}
      run={run}
      data={data}
      isRepair={isRepair}
      isPhotoRun={isPhotoRun}
      isImportRun={isImportRun}
      repair={repair}
    />
  );

  const liveAgentSection = showLiveAgent ? (
    <LiveAgentWork
      run={run}
      data={data}
      isPhotoRun={isPhotoRun}
      isRepair={isRepair}
      prompt={prompt}
      onPromptChange={setPrompt}
      traceFilter={traceFilter}
      onTraceFilterChange={setTraceFilter}
      highlightedEntityIds={highlightedEntityIds}
      onHoverEntityIds={setHighlightedEntityIds}
      messageJump={messageJump}
    />
  ) : null;

  // ── 2. Current work (live runs lead with this; `opening` orders only) ───
  const currentWork = (
    <Stack gap="md" className="empty:hidden">
      {showLiveStatusStrip ? (
        <LiveStatusStrip
          run={run}
          workPhase={data.workPhase}
          now={data.now}
          timelineOpen={timelineOpen}
          onToggleTimeline={() => setTimelineOpen((open) => !open)}
          canToggleTimeline={canToggleTimeline}
        />
      ) : null}

      {timelineOpen ? (
        <RunPhaseWaterfall
          health={run.health}
          overview={data.stepOverview}
          waitUntil={run.health.waitingOn?.until ?? null}
          now={data.now}
          markers={data.waterfallMarkers}
          cursorMs={cursorMs}
          onSelectTime={setCursorMs}
          onSelectMarker={(markerId) => {
            setTraceFilter("all");
            setMessageJump({ id: markerId });
          }}
          compact
        />
      ) : null}

      {isMemberSession ? <MemberSessionPanel code={record.id} /> : null}

      {isOwnedAiWork ? <RunEvaluations record={record} /> : null}

      {isStepRun ? <RunStepsDetail record={record} /> : null}

      {liveAgentSection}

      {showLiveProgress ? (
        <EntityReportSlot
          slot="run.live-progress"
          id={record.id}
          status={record.status}
          nested
        />
      ) : null}
    </Stack>
  );

  // ── 3. Outcome & findings + What changed ─────────────────────────────────
  const outcomeAndChanges = (
    <RunOutcomeAndChanges
      record={record}
      run={run}
      data={data}
      isRepair={isRepair}
      isImportRun={isImportRun}
      isStepRun={isStepRun}
      isMemberSession={isMemberSession}
      isOwnedAiWork={isOwnedAiWork}
      lastGoodBrowserState={lastGoodBrowserState}
      repair={repair}
      highlightedEntityIds={highlightedEntityIds}
      onHoverEntityIds={setHighlightedEntityIds}
    />
  );

  // Order is fixed when the page opens (`opening` controls ordering only):
  // Photo runs: photo review first at full width, followed by live agent work when present.
  // Live: needs you -> current work & prompt -> outcome & what changed
  // Finished: needs you -> outcome & findings -> what changed -> current work (including live agent if resumed/re-dispatched)
  return (
    <div ref={rootRef} data-testid="run-workflow" data-opening={opening}>
      <Stack gap="lg">
        {needsYou}
        {isPhotoRun ? (
          <>
            <PhotoImportRunView run={run} />
            {liveAgentSection}
          </>
        ) : opening === "live" ? (
          <>
            {currentWork}
            {outcomeAndChanges}
          </>
        ) : (
          <>
            {outcomeAndChanges}
            {currentWork}
          </>
        )}
      </Stack>
    </div>
  );
}

function PlainRunResults({
  record,
  run,
  hideCounts = false,
}: {
  record: RunOut;
  run: RunDetail;
  hideCounts?: boolean;
}) {
  const counts =
    !hideCounts &&
    (run.ordersSeen > 0 ||
      run.imported > 0 ||
      run.updated > 0 ||
      run.skipped > 0);
  return (
    <Stack gap="sm">
      {counts ? (
        <p className="text-sm text-foreground tabular-nums">
          {countLabel(run.ordersSeen, "order")} seen ·{" "}
          {formatCount(run.imported)} imported · {formatCount(run.updated)}{" "}
          updated
          {run.skipped > 0 ? ` · ${formatCount(run.skipped)} skipped` : ""}
        </p>
      ) : null}
      <EntityReportSlot
        slot="run.results"
        id={record.id}
        status={record.status}
        nested
      />
    </Stack>
  );
}

/** One-line summary helper for finished agent traces. */
export function summarizeAgentTrace(
  messages: readonly AgentConversationMessage[],
  run: RunDetail | undefined,
): string | null {
  let toolCalls = 0;
  let pageReads = 0;
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool") continue;
      toolCalls += 1;
      if (
        part.toolName.includes("browser") ||
        part.toolName.includes("page") ||
        part.toolName.includes("chrome")
      ) {
        pageReads += 1;
      }
    }
  }
  const duration =
    run?.endedAt && Date.parse(run.endedAt) >= Date.parse(run.startedAt)
      ? formatDuration(Date.parse(run.endedAt) - Date.parse(run.startedAt))
      : null;
  const parts = [
    toolCalls > 0 ? countLabel(toolCalls, "step") : null,
    pageReads > 0 ? countLabel(pageReads, "page read") : null,
    duration,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}
