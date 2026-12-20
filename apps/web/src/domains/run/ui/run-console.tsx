import {
  OWNED_AI_WORK_PURPOSES,
  runInputsErased,
} from "@cubby/schemas/run-fields";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { cn } from "cn";
import { type ReactNode, useState } from "react";

import type { RunDetail } from "~/domains/run/run.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import type { EntitySummaryComponent } from "~/entity/entity-detail/summary-contract";
import { formatDuration } from "~/lib/format-duration";
import { formatCount } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { FullRecordBridgeFooter } from "~/ui/domain/summary-blocks";
import { Picker } from "~/ui/forms/picker";
import { SendIcon } from "~/ui/icons/send.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  ActionFailureNotice,
  ErrorDisplay,
} from "~/ui/primitives/error-display";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  AgentContextPerCall,
  AgentTokenAccounting,
} from "./agent-context-breakdown";
import { AgentTranscript, type TraceFilter } from "./agent-transcript";
import { BrowserRepairRunView } from "./browser-repair-run-detail";
import { MemberSessionPanel } from "./member-session-panel";
import { PhotoImportRunView } from "./photo-run-detail";
import { ResearchPickupControls } from "./research-pickup-controls";
import { RunActivity } from "./run-activity";
import { useRunConsoleData } from "./run-console-shared";
import { RunDebugDrawer } from "./run-debug-drawer";
import { RunDeck } from "./run-deck";
import { RunDecisions, RunStepsDetail } from "./run-detail";
import { RunEvaluations } from "./run-evaluations";
import { RUN_DEBUG_ID } from "./run-health-header";
import { RunLink } from "./run-lineage";
import { targetName, targetNeedsAttention } from "./run-targets-model";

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

function RunOutcomesRail({
  run,
  browserState,
  onRefresh,
  highlightedEntityIds,
  onHoverEntityIds,
  onOpenFullRecord,
}: {
  run: RunDetail;
  browserState:
    | NonNullable<
        ReturnType<typeof useRunConsoleData>["conversation"]
      >["browserState"]
    | undefined;
  onRefresh: () => void;
  highlightedEntityIds: ReadonlySet<string>;
  onHoverEntityIds: (ids: ReadonlySet<string>) => void;
  onOpenFullRecord: (sectionId?: string) => void;
}) {
  const isBrowserRepair = run.purpose === "purchase_repair";
  const attentionTargets = run.targets.filter(targetNeedsAttention);
  const completedTargets = run.targets.filter(
    (target) => target.state === "completed",
  );
  const hasLineage = Boolean(
    run.parentRunId || run.predecessorRunPublicId || run.successorRunPublicId,
  );

  return (
    <aside
      aria-label="Run outcomes"
      data-testid="run-outcomes-rail"
      id="run-outcomes"
      tabIndex={-1}
      className="grid min-w-0 scroll-mt-40 grid-cols-1 gap-3 wrap-anywhere"
    >
      {isBrowserRepair ? (
        <BrowserRepairRunView
          run={run}
          browserState={browserState}
          onRefresh={onRefresh}
          highlightedEntityIds={highlightedEntityIds}
          onHoverEntityIds={onHoverEntityIds}
        />
      ) : null}

      {run.affectedPurchases.length > 0 ? (
        <section
          aria-label="Purchases changed"
          className="grid min-w-0 gap-2 overflow-hidden rounded-sheet border border-border bg-card p-3"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground-strong">
              Purchases changed
            </h3>
            <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
              {formatCount(run.affectedPurchases.length)}
            </span>
          </div>
          <ul className="grid min-w-0 gap-1">
            {run.affectedPurchases.slice(0, 8).map((purchase) => {
              const isHighlighted = highlightedEntityIds.has(
                purchase.shortcode,
              );
              return (
                <li key={purchase.shortcode} className="min-w-0">
                  <div
                    data-highlighted={isHighlighted ? "true" : undefined}
                    onMouseEnter={() =>
                      onHoverEntityIds(new Set([purchase.shortcode]))
                    }
                    onMouseLeave={() => onHoverEntityIds(new Set())}
                    className={cn(
                      "flex min-w-0 items-center justify-between gap-2 rounded-well border border-border/70 px-2 py-1.5 text-xs transition-colors",
                      isHighlighted
                        ? "bg-row-selected/60 border-link/40"
                        : "bg-well/40",
                    )}
                  >
                    <span className="min-w-0 flex-1 overflow-hidden">
                      <RecordPillHost host="mixed">
                        <EntityRefLink
                          entity="purchase"
                          id={purchase.shortcode}
                          name={purchase.displayName}
                          className="max-w-full"
                        />
                      </RecordPillHost>
                    </span>
                    {purchase.orderId ? (
                      <span className="min-w-0 font-mono text-2xs wrap-anywhere text-muted-foreground">
                        #{purchase.orderId}
                      </span>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
          {run.affectedPurchases.length > 8 ? (
            <button
              type="button"
              onClick={() => onOpenFullRecord("import-purchases")}
              className="text-left text-2xs font-medium text-link hover:underline"
            >
              View all {formatCount(run.affectedPurchases.length)} purchases in
              Full Record
            </button>
          ) : null}
        </section>
      ) : null}

      {run.targets.length > 0 ? (
        <section
          aria-label="Items and outcomes"
          className="grid min-w-0 gap-2 overflow-hidden rounded-sheet border border-border bg-card p-3"
        >
          <div className="flex min-w-0 items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground-strong">
              Outcomes
            </h3>
            <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
              {formatCount(completedTargets.length)}/
              {formatCount(run.targets.length)} done
              {attentionTargets.length > 0
                ? ` · ${formatCount(attentionTargets.length)} attention`
                : ""}
            </span>
          </div>
          <ul className="grid min-w-0 gap-1">
            {[...attentionTargets, ...completedTargets]
              .slice(0, 8)
              .map((target) => {
                const parsed = target.targetShortcode
                  ? parseShortcode(target.targetShortcode)
                  : null;
                const isHighlighted = Boolean(
                  target.targetShortcode &&
                  highlightedEntityIds.has(target.targetShortcode),
                );
                const needsAttention = targetNeedsAttention(target);
                return (
                  <li key={target.id} className="min-w-0">
                    <div
                      data-highlighted={isHighlighted ? "true" : undefined}
                      onMouseEnter={
                        target.targetShortcode
                          ? () =>
                              onHoverEntityIds(
                                new Set([target.targetShortcode!]),
                              )
                          : undefined
                      }
                      onMouseLeave={
                        target.targetShortcode
                          ? () => onHoverEntityIds(new Set())
                          : undefined
                      }
                      className={cn(
                        "grid min-w-0 gap-0.5 rounded-well border px-2 py-1.5 text-xs transition-colors",
                        isHighlighted
                          ? "bg-row-selected/60 border-link/40"
                          : needsAttention
                            ? "border-warning/35 bg-warning-surface/60"
                            : "border-border/70 bg-well/30",
                      )}
                    >
                      <div className="flex min-w-0 items-center justify-between gap-1.5">
                        <span className="min-w-0 flex-1 overflow-hidden font-medium text-foreground">
                          {parsed && isBrowserRoutedEntity(parsed.type) ? (
                            <RecordPillHost host="mixed">
                              <EntityRefLink
                                entity={parsed.type}
                                id={parsed.shortcode}
                                name={target.targetName}
                                className="max-w-full"
                              />
                            </RecordPillHost>
                          ) : (
                            <span className="block wrap-anywhere">
                              {targetName(target)}
                            </span>
                          )}
                        </span>
                        <Badge
                          variant={
                            needsAttention
                              ? "warning"
                              : target.state === "completed"
                                ? "positive"
                                : "secondary"
                          }
                          size="xs"
                          className="shrink-0"
                        >
                          {target.outcome ?? target.state}
                        </Badge>
                      </div>
                      {target.warning ? (
                        <p className="min-w-0 text-2xs wrap-anywhere text-warning-ink">
                          {target.warning}
                        </p>
                      ) : target.sourceLabel ? (
                        <p className="min-w-0 text-2xs wrap-anywhere text-muted-foreground">
                          {target.sourceLabel}
                        </p>
                      ) : null}
                    </div>
                  </li>
                );
              })}
          </ul>
          {run.targets.length > 8 ? (
            <button
              type="button"
              onClick={() => onOpenFullRecord("import-targets")}
              className="text-left text-2xs font-medium text-link hover:underline"
            >
              Inspect all {formatCount(run.targets.length)} targets
            </button>
          ) : null}
        </section>
      ) : null}

      {run.preparedOrders.length > 0 ? (
        <section
          aria-label="Prepared orders"
          className="grid min-w-0 grid-cols-1 gap-1.5 border-t border-border py-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-semibold text-foreground-strong">
              Prepared orders
            </h3>
            <Badge variant="info" size="xs">
              {formatCount(run.preparedOrders.length)}
            </Badge>
          </div>
          <p className="text-muted-foreground">
            Ready for import review in Full Record.
          </p>
          <button
            type="button"
            onClick={() => onOpenFullRecord("import-prepared-orders")}
            className="text-left text-2xs font-medium text-link hover:underline"
          >
            Open prepared orders
          </button>
        </section>
      ) : null}

      {/* Run summary & lineage card */}
      <section
        aria-label="Run context"
        className="grid min-w-0 grid-cols-1 gap-1.5 border-t border-border py-3 text-xs"
      >
        <h3 className="font-semibold text-foreground-strong">Run details</h3>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
          <dt className="text-muted-foreground">Purpose</dt>
          <dd className="font-mono wrap-anywhere text-foreground">
            {run.purpose}
          </dd>
          {run.source.vendorName ? (
            <>
              <dt className="text-muted-foreground">Source</dt>
              <dd className="wrap-anywhere text-foreground">
                {run.source.vendorName} · {run.source.kind}
              </dd>
            </>
          ) : null}
          {run.vendorAccount ? (
            <>
              <dt className="text-muted-foreground">Account</dt>
              <dd className="wrap-anywhere text-foreground">
                {run.vendorAccount.label}
              </dd>
            </>
          ) : null}
          {run.actor.name ? (
            <>
              <dt className="text-muted-foreground">Member</dt>
              <dd className="wrap-anywhere text-foreground">
                {run.actor.name}
              </dd>
            </>
          ) : null}
          {run.coordinatorModel ? (
            <>
              <dt className="text-muted-foreground">Model</dt>
              <dd className="font-mono text-2xs wrap-anywhere text-foreground">
                {run.coordinatorModel}
              </dd>
            </>
          ) : null}
          {run.endedAt &&
          Date.parse(run.endedAt) >= Date.parse(run.startedAt) ? (
            <>
              <dt className="text-muted-foreground">Elapsed</dt>
              <dd className="text-foreground tabular-nums">
                {formatDuration(
                  Date.parse(run.endedAt) - Date.parse(run.startedAt),
                )}
              </dd>
            </>
          ) : null}
          {run.agentModelMs > 0 ? (
            <>
              <dt className="text-muted-foreground">Model time</dt>
              <dd className="text-foreground tabular-nums">
                {formatDuration(run.agentModelMs)} across measured calls
              </dd>
            </>
          ) : null}
          {run.ordersSeen > 0 || run.imported > 0 || run.updated > 0 ? (
            <>
              <dt className="text-muted-foreground">Orders</dt>
              <dd className="font-mono text-foreground tabular-nums">
                {formatCount(run.ordersSeen)} seen · {formatCount(run.imported)}{" "}
                imported · {formatCount(run.updated)} updated
              </dd>
            </>
          ) : null}
        </dl>
        {hasLineage ? (
          <div className="mt-1 grid gap-1 border-t border-border pt-1.5">
            {run.parentRunId ? (
              <RunLink label="Parent" publicId={run.parentRunId} />
            ) : null}
            {run.predecessorRunPublicId ? (
              <RunLink label="Previous" publicId={run.predecessorRunPublicId} />
            ) : null}
            {run.successorRunPublicId ? (
              <RunLink
                label="Continued by"
                publicId={run.successorRunPublicId}
              />
            ) : null}
          </div>
        ) : null}
        {runInputsErased(run.retirementReason) ? (
          <Description size="xs" className="mt-1">
            Retired after an unrelated source: inputs and targets were erased,
            so this run cannot be retried or restarted.
          </Description>
        ) : null}
      </section>
    </aside>
  );
}

// Decide once per loaded run. A live reader keeps the same DOM order, focus
// and trace position when the final report arrives.
function RunReadingOrder({
  active,
  work,
  outcomes,
}: {
  active: boolean;
  work: ReactNode;
  outcomes: ReactNode;
}) {
  const [workFirst] = useState(active);
  return workFirst ? (
    <>
      {work}
      {outcomes}
    </>
  ) : (
    <>
      {outcomes}
      {work}
    </>
  );
}

function RunNavigation({
  repair,
  active,
  hasAgent,
  openMachinery,
}: {
  repair: boolean;
  active: boolean;
  hasAgent: boolean;
  openMachinery: () => void;
}) {
  const sections: (readonly [string, string])[] = [
    ["run-outcomes", repair ? "Investigation" : "Outcomes"],
    [
      hasAgent ? "run-trace" : "run-work",
      hasAgent ? "Agent trace" : "Run activity",
    ],
    ...(!hasAgent || !active
      ? [["run-changes", "Recorded changes"] as const]
      : []),
    ["run-machinery", "Machinery"],
  ];
  return (
    <nav
      aria-label="Run sections"
      className="flex flex-wrap gap-x-4 gap-y-2 text-xs font-medium text-link"
    >
      {sections.map(([id, label]) => (
        <button
          key={id}
          type="button"
          className="hover:underline"
          onClick={() => {
            if (id === "run-machinery") openMachinery();
            const target = document.getElementById(id);
            target?.focus({ preventScroll: true });
            target?.scrollIntoView({ block: "start" });
          }}
        >
          {label}
        </button>
      ))}
    </nav>
  );
}

export const RunConsoleSummary: EntitySummaryComponent<"run"> = (props) => (
  <RunConsole key={props.record.id} {...props} />
);

const RunConsole: EntitySummaryComponent<"run"> = ({
  record,
  onOpenFullRecord,
  fullRecordLinks,
}) => {
  const data = useRunConsoleData(record);
  const [prompt, setPrompt] = useState("");
  const [traceFilter, setTraceFilter] = useState<TraceFilter>("all");
  const [highlightedEntityIds, setHighlightedEntityIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [cursorMs, setCursorMs] = useState<number | null>(null);
  const [machineryOpen, setMachineryOpen] = useState(false);

  if (data.runQuery.isPending) {
    return (
      <div className="grid gap-3 p-3 sm:p-4">
        <Skeleton className="h-20 w-full" />
        <div className="grid grid-cols-1 gap-4">
          <Skeleton className="h-64 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      </div>
    );
  }

  if (data.runQuery.isError || !data.run || !data.annunciator) {
    return (
      <div className="p-3 sm:p-4">
        <ErrorDisplay
          error={data.runQuery.error ?? new Error("Run data unavailable")}
          title="this Run"
          onRetry={() => void data.runQuery.refetch()}
        />
      </div>
    );
  }

  const { run, annunciator, conversation, messages, settlements } = data;
  const isOwnedAiWork = OWNED_AI_WORK_PURPOSES.some(
    (purpose) => purpose === record.purpose,
  );
  const isPhotoRun = record.purpose === "photo_inventory";
  const isMemberSession = record.purpose === "member_session";
  const canSendPrompt =
    data.active &&
    data.hasAgent &&
    data.agentSnapshot.phase !== "absent" &&
    record.purpose !== "purchase_repair";

  const controlError =
    data.controlMutation.error ?? data.abortAgentMutation.error ?? null;

  return (
    <div
      data-testid="run-console"
      className="flex min-w-0 flex-col gap-4 px-3 pb-4 sm:px-4"
    >
      {/* Zone 1: Sticky 2-row Run Deck */}
      <RunDeck
        run={run}
        workPhase={data.workPhase}
        tiles={annunciator.tiles}
        context={annunciator.context}
        now={data.now}
        hasActiveAgent={data.active && data.hasAgent}
        overview={data.stepOverview}
        markers={data.waterfallMarkers}
        cursorMs={cursorMs}
        onSelectTime={setCursorMs}
        onSelectMarker={(markerId) => {
          setTraceFilter("all");
          setActiveMessageId(markerId);
        }}
        onExecuteControl={(action) =>
          data.controlMutation.mutate({ runId: run.publicId, action })
        }
        onAbortAgent={() => data.abortAgentMutation.mutate()}
        controlPending={
          data.controlMutation.isPending || data.abortAgentMutation.isPending
        }
        controlError={controlError}
        onOpenTelemetryDeck={() => onOpenFullRecord()}
        onOpenMachinery={() => {
          setMachineryOpen(true);
          document.getElementById("run-machinery")?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
        }}
      />

      <RunNavigation
        repair={run.purpose === "purchase_repair"}
        active={data.active}
        hasAgent={data.hasAgent}
        openMachinery={() => setMachineryOpen(true)}
      />
      <RunReadingOrder
        key={run.publicId}
        active={data.active}
        work={
          <div
            id="run-work"
            tabIndex={-1}
            className="grid min-w-0 scroll-mt-40 grid-cols-1 gap-4"
          >
            {isMemberSession ? <MemberSessionPanel code={record.id} /> : null}

            {isPhotoRun ? <PhotoImportRunView run={run} /> : null}

            {isOwnedAiWork ? <RunEvaluations record={record} /> : null}

            {data.stepRun ? (
              <Stack gap="md">
                <RunStepsDetail record={record} />
                <RunDecisions record={record} />
              </Stack>
            ) : null}

            {data.hasAgent ? (
              <section
                id="run-trace"
                tabIndex={-1}
                aria-label="Agent trace"
                className="grid min-w-0 scroll-mt-40 grid-cols-1 gap-2.5 border-t border-border pt-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Row gap="xs" align="center">
                    <h2 className="text-sm font-semibold text-foreground-strong">
                      Agent trace
                    </h2>
                    <Badge
                      variant={
                        data.active && data.agentSnapshot.phase === "live"
                          ? "positive"
                          : "secondary"
                      }
                      size="xs"
                    >
                      {data.active ? data.agentSnapshot.phase : "History"}
                    </Badge>
                  </Row>
                  {messages.length > 0 ? (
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
                          setTraceFilter(next);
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
                  messages={messages}
                  settlements={settlements}
                  live={data.active && conversation?.status === "running"}
                  retry={conversation?.retry}
                  generating={Boolean(conversation?.generating)}
                  staleHeartbeat={annunciator.staleHeartbeat}
                  now={data.now}
                  runStartedAtMs={Date.parse(run.startedAt)}
                  onRevealAll={() => setTraceFilter("all")}
                  hideHeader
                  filter={traceFilter}
                  highlightedEntityIds={highlightedEntityIds}
                  activeMessageId={activeMessageId}
                  onHoverEntityIds={setHighlightedEntityIds}
                />

                {/* Bottom-docked steering composer */}
                {canSendPrompt ? (
                  <form
                    className="mt-1 flex items-center gap-2 border-t border-border pt-2.5"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const value = prompt.trim();
                      if (!value) return;
                      data.promptMutation.mutate(value, {
                        onSuccess: () => setPrompt(""),
                      });
                    }}
                  >
                    <label className="sr-only" htmlFor="run-console-composer">
                      Steer live agent
                    </label>
                    <input
                      id="run-console-composer"
                      className="h-9 min-w-0 flex-1 rounded-control border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground"
                      value={prompt}
                      onChange={(event) => setPrompt(event.target.value)}
                      placeholder="Steer the live agent with a concise instruction…"
                      disabled={data.promptMutation.isPending}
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
            ) : !data.stepRun && !isMemberSession ? (
              <section
                aria-label="Run results"
                className="grid min-w-0 gap-3 rounded-sheet border border-border bg-card p-3"
              >
                <EntityReportSlot
                  slot="run.results"
                  id={record.id}
                  status={record.status}
                  nested
                />
                <EntityReportSlot
                  slot="run.import-timeline"
                  id={record.id}
                  status={record.status}
                  nested
                />
              </section>
            ) : null}

            {/* Audit changes feed for runs that wrote records */}
            {!data.hasAgent || !data.active ? (
              <section
                id="run-changes"
                tabIndex={-1}
                aria-label="Recorded changes"
                className="grid min-w-0 scroll-mt-40 gap-2 border-t border-border py-3"
              >
                <h3 className="text-xs font-semibold text-foreground-strong">
                  Recorded changes
                </h3>
                <RunActivity runId={record.id} />
              </section>
            ) : null}
          </div>
        }
        outcomes={
          <RunOutcomesRail
            run={run}
            browserState={conversation?.browserState}
            onRefresh={data.refreshConversation}
            highlightedEntityIds={highlightedEntityIds}
            onHoverEntityIds={setHighlightedEntityIds}
            onOpenFullRecord={onOpenFullRecord}
          />
        }
      />
      <section
        id="run-machinery"
        tabIndex={-1}
        aria-label="Run machinery"
        className="scroll-mt-40 border-t border-border py-2"
      >
        <Disclosure
          trace
          open={machineryOpen}
          onOpenChange={setMachineryOpen}
          summary="Machinery · context, tokens, passes & raw logs"
          meta={`${formatCount(run.health.debug.passes.length)} ${run.health.debug.passes.length === 1 ? "pass" : "passes"}`}
          aside={
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onOpenFullRecord()}
            >
              Open Telemetry Deck (V)
            </Button>
          }
        >
          <Stack gap="md" className="pt-2">
            {messages.length > 0 ? (
              <>
                <AgentContextPerCall messages={messages} />
                <AgentTokenAccounting
                  piUsage={conversation?.modelUsage}
                  recorded={data.aiUsage.data?.tokensByModel}
                  settled={data.usageSettled}
                />
              </>
            ) : null}
            <RunDebugDrawer health={run.health} id={RUN_DEBUG_ID} />
            {run.restartInputs ? (
              <Disclosure trace summary="Restart inputs JSON">
                <pre className="mt-1 max-h-80 overflow-auto rounded-well bg-well p-2 font-mono text-xs">
                  {JSON.stringify(run.restartInputs, null, 2)}
                </pre>
              </Disclosure>
            ) : null}
            {data.hasAgent ? (
              <Disclosure trace summary="Durable operation timeline">
                <div className="pt-1">
                  <EntityReportSlot
                    slot="run.import-timeline"
                    id={record.id}
                    status={record.status}
                    nested
                  />
                </div>
              </Disclosure>
            ) : null}
            {record.purpose === "background" ? (
              <Disclosure trace summary="Research pickup settings">
                <ResearchPickupControls />
              </Disclosure>
            ) : null}
          </Stack>
        </Disclosure>
      </section>

      <FullRecordBridgeFooter
        items={fullRecordLinks}
        onOpenFullRecord={onOpenFullRecord}
      />
    </div>
  );
};
