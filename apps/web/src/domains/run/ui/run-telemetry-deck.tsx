import type { AgentConversationMessage } from "@cubby/schemas/agent-conversation";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import type { RunHealth } from "@cubby/schemas/run-health";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";

import type { RunDetail } from "~/domains/run/run.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  type CustomSectionPlace,
  type DetailSlotComponent,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { EntityRecordFields } from "~/entity/entity-detail/entity-record-fields";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { entityListFor } from "~/entity/entity-list-query";
import { MarkdownText } from "~/entity/prose/markdown";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { EChartSparkBars } from "~/ui/data-ink/spark-echarts";
import { FactsDensityProvider } from "~/ui/domain/facts";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
} from "~/ui/primitives/code-block";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay, InlineLoadFailure } from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";
import { StatusText } from "~/ui/primitives/status-text";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

import {
  AgentContextPerCall,
  AgentTokenAccounting,
} from "./agent-context-breakdown";
import { displayToolAction } from "./agent-tool-names";
import { formatToolValue, traceTool } from "./agent-tool-renderers";
import {
  AgentTranscript,
  ToolPayloads,
  type AgentTranscriptInspection,
  type ToolPart,
  type TraceFilter,
} from "./agent-transcript";
import { RepairBrowserCommands } from "./browser-repair-run-detail";
import { ResearchPickupControls } from "./research-pickup-controls";
import { RunSystemLog, RunWorkStates } from "./run-activity";
import { RunAnchorPrefix } from "./run-anchor";
import type { AnnunciatorTileId } from "./run-annunciator";
import { useRunConsoleData, type RunOut } from "./run-console-shared";
import { RunDebugDrawer } from "./run-debug-drawer";
import { AnnunciatorStrip } from "./run-deck";
import { waitCauseLabel } from "./run-health-model";
import { RunPhaseWaterfall } from "./run-phase-waterfall";
import { RunStepTimeline } from "./run-step-timeline";
import {
  DeckTelemetryReadings,
  RunModelBreakdown,
  RunTelemetryCharts,
} from "./run-telemetry-charts";
import {
  clockBucket,
  operationSamples,
  telemetrySamples,
} from "./run-telemetry-series";
import { RunTracing } from "./run-tracing";

type PassRow = RunHealth["debug"]["passes"][number];
type InspectorTab = "details" | "payload" | "context";

type DeckSelection =
  | AgentTranscriptInspection
  | { kind: "pass"; pass: PassRow }
  | null;

const FILTER_OPTIONS: ReadonlyArray<{ value: TraceFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "tools", label: "Tools" },
  { value: "thinking", label: "Thinking" },
  { value: "writes", label: "Writes" },
  { value: "errors", label: "Errors" },
];

const INSPECTOR_TABS: ReadonlyArray<{ value: InspectorTab; label: string }> = [
  { value: "details", label: "Details" },
  { value: "payload", label: "Payload" },
  { value: "context", label: "Context" },
];

const RUNTIME_SETUP_FIELDS = [
  "status",
  "cause",
  "activityAt",
  "coordinatorStartedAt",
  "auditedAt",
  "coordinatorModel",
  "skillRevision",
  "runtimeRevision",
  "decisionRevision",
  "routine",
  "chargedUnpricedCount",
] as const;

function restartInputsMeta(inputs: unknown): string {
  if (typeof inputs === "object" && inputs !== null && !Array.isArray(inputs)) {
    const count = Object.keys(inputs).length;
    if (count > 0) return `${countLabel(count, "field")} · JSON`;
  }
  return "JSON";
}

function DurationSpark({
  durations,
  p50,
  label,
}: {
  durations: readonly { at: string; ms: number }[];
  p50?: number;
  label: string;
}) {
  if (!durations.length) return null;
  return (
    <EChartSparkBars
      values={durations.map(({ ms }) => ms)}
      width={66}
      height={19}
      p50={p50}
      label={label}
    />
  );
}

function DeckInspector({
  selection,
  tab,
  onTabChange,
  messages,
  conversation,
  aiUsage,
  usageSettled,
}: {
  selection: DeckSelection;
  tab: InspectorTab;
  onTabChange: (next: InspectorTab) => void;
  messages: readonly AgentConversationMessage[];
  conversation: ReturnType<typeof useRunConsoleData>["conversation"];
  aiUsage: ReturnType<typeof useRunConsoleData>["aiUsage"];
  usageSettled: boolean;
}) {
  const tool = selection?.kind === "tool" ? traceTool(selection.part) : null;
  const renderedTool = tool?.renderer?.render?.(tool.call);
  return (
    <aside
      aria-label="Live inspector"
      data-testid="telemetry-inspector"
      className="flex min-w-0 flex-col border-t border-border pt-3 @[48rem]/telemetry:border-t-0 @[48rem]/telemetry:border-l @[48rem]/telemetry:pt-0 @[48rem]/telemetry:pl-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <span className="text-sm font-semibold text-foreground-strong">
          Inspector
        </span>
        <Picker
          mode="segmented"
          label="Inspector tab"
          options={INSPECTOR_TABS}
          value={tab}
          onValueChange={(next) => {
            if (
              next === "details" ||
              next === "payload" ||
              next === "context"
            ) {
              onTabChange(next);
            }
          }}
        />
      </div>

      <div className="grid min-w-0 gap-3 py-3 text-sm">
        {tab === "context" ? (
          <Stack gap="sm">
            {aiUsage.data?.tokensByModel.length ? (
              <RunModelBreakdown rows={aiUsage.data.tokensByModel} />
            ) : null}
            {messages.length > 0 ? (
              <>
                <AgentContextPerCall messages={messages} />
                <AgentTokenAccounting
                  piUsage={conversation?.modelUsage}
                  recorded={aiUsage.data?.tokensByModel}
                  settled={usageSettled}
                />
              </>
            ) : !aiUsage.data?.tokensByModel.length ? (
              <StatusText>No model context telemetry recorded.</StatusText>
            ) : null}
          </Stack>
        ) : !selection ? (
          <StatusText>
            Select any trace entry or step timing to inspect its details and raw
            payload.
          </StatusText>
        ) : selection.kind === "pass" ? (
          "source" in selection.pass ? (
            <Stack gap="sm">
              <strong>{selection.pass.label}</strong>
              <span>
                Elapsed {formatDuration(selection.pass.lastDurationMs)}
              </span>
              <span>
                Median {formatDuration(selection.pass.p50DurationMs)} ·{" "}
                {formatCount(selection.pass.sampleCount)} samples
              </span>
            </Stack>
          ) : (
            <Stack gap="sm">
              <div className="flex items-center justify-between gap-2">
                <strong className="font-mono text-foreground-strong">
                  {selection.pass.name}
                </strong>
                <Badge
                  variant={
                    selection.pass.stage === "stuck" ||
                    selection.pass.attempts >= selection.pass.maxAttempts
                      ? "warning"
                      : "secondary"
                  }
                  size="xs"
                >
                  {kernelStageLabel(selection.pass.stage)}
                </Badge>
              </div>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs tabular-nums">
                <dt className="text-muted-foreground">Key</dt>
                <dd className="break-all text-foreground">
                  {selection.pass.key}
                </dd>
                <dt className="text-muted-foreground">Attempts</dt>
                <dd className="text-foreground">
                  {selection.pass.attempts} / {selection.pass.maxAttempts}
                </dd>
                {selection.pass.waitCause ? (
                  <>
                    <dt className="text-muted-foreground">Wait</dt>
                    <dd className="text-foreground">
                      {waitCauseLabel(selection.pass.waitCause)}
                    </dd>
                  </>
                ) : null}
                {selection.pass.availableAt ? (
                  <>
                    <dt className="text-muted-foreground">Available</dt>
                    <dd className="text-foreground">
                      {formatInstant(selection.pass.availableAt, "dateTime")}
                    </dd>
                  </>
                ) : null}
              </dl>
              {selection.pass.lastError ? (
                <CodeBlock className="border-destructive/30 text-destructive">
                  <CodeBlockHeader
                    label="Last error"
                    value={selection.pass.lastError}
                  />
                  <CodeBlockContent>
                    {selection.pass.lastError}
                  </CodeBlockContent>
                </CodeBlock>
              ) : null}
              {selection.pass.cursor !== null ? (
                <CodeBlock>
                  <CodeBlockHeader
                    label="Cursor"
                    value={JSON.stringify(selection.pass.cursor, null, 2)}
                  />
                  <CodeBlockContent>
                    {JSON.stringify(selection.pass.cursor, null, 2)}
                  </CodeBlockContent>
                </CodeBlock>
              ) : null}
            </Stack>
          )
        ) : selection.kind === "reasoning" ? (
          <Stack gap="sm">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-foreground-strong">Reasoning</strong>
              {selection.part.durationMs !== undefined ? (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {formatDuration(selection.part.durationMs)}
                </span>
              ) : null}
            </div>
            <div className="border-l border-border pl-3">
              <MarkdownText className="text-xs/5 text-foreground">
                {selection.part.text}
              </MarkdownText>
            </div>
          </Stack>
        ) : selection.kind === "signal" ? (
          <Stack gap="sm">
            <strong className="font-mono text-foreground-strong">
              {selection.message.signal?.type ?? "Signal"}
            </strong>
            <CodeBlock>
              <CodeBlockHeader
                label="Signal payload"
                value={JSON.stringify(selection.message, null, 2)}
              />
              <CodeBlockContent>
                {JSON.stringify(selection.message, null, 2)}
              </CodeBlockContent>
            </CodeBlock>
          </Stack>
        ) : tab === "payload" ? (
          <Stack gap="sm">
            <span className="font-mono text-2xs text-muted-foreground">
              {selection.actionName}
            </span>
            <ToolPayloads part={selection.part} />
          </Stack>
        ) : (
          <Stack gap="sm">
            <div className="flex items-center justify-between gap-2">
              <strong className="font-mono text-foreground-strong">
                {selection.actionName}
              </strong>
              <Badge
                variant={
                  tool?.needsAttention
                    ? "warning"
                    : selection.part.state === "output-available"
                      ? "positive"
                      : "info"
                }
                size="xs"
              >
                {tool?.attention ?? selection.part.state}
              </Badge>
            </div>
            {selection.part.durationMs !== undefined ? (
              <p className="font-mono text-2xs text-muted-foreground tabular-nums">
                Duration: {formatDuration(selection.part.durationMs)}
              </p>
            ) : null}
            {selection.part.errorText ? (
              <CodeBlock className="border-destructive/30 text-destructive">
                <CodeBlockHeader
                  label="Error"
                  value={selection.part.errorText}
                />
                <CodeBlockContent>{selection.part.errorText}</CodeBlockContent>
              </CodeBlock>
            ) : null}
            {renderedTool ?? (
              <CodeBlock>
                <CodeBlockHeader
                  label="Result preview"
                  value={formatToolValue(
                    selection.part.output ?? selection.part.input,
                  )}
                />
                <CodeBlockContent>
                  {formatToolValue(
                    selection.part.output ?? selection.part.input,
                  )}
                </CodeBlockContent>
              </CodeBlock>
            )}
          </Stack>
        )}
      </div>
    </aside>
  );
}

function RunSetupFold({ record, run }: { record: RunOut; run: RunDetail }) {
  const metaParts = [
    run.coordinatorModel ?? null,
    run.restartInputs ? restartInputsMeta(run.restartInputs) : null,
  ].filter((part): part is string => part !== null);

  return (
    <Disclosure
      trace
      summary="Run setup"
      meta={
        metaParts.length > 0 ? metaParts.join(" · ") : "Runtime & revisions"
      }
    >
      <Stack gap="md" className="pt-2">
        <FactsDensityProvider density="compact">
          <EntityRecordFields
            entity="run"
            record={record}
            fields={[...RUNTIME_SETUP_FIELDS]}
            sectionTitle="Run setup"
          />
        </FactsDensityProvider>
        {run.restartInputs ? (
          <Disclosure
            trace
            summary="Restart inputs"
            meta={restartInputsMeta(run.restartInputs)}
          >
            <Stack gap="xs" className="pt-2">
              <Description size="xs">
                Copied when starting a new run with the same inputs. Proposals,
                decisions and conversation do not carry over.
              </Description>
              <CodeBlock>
                <CodeBlockHeader
                  label="Restart inputs JSON"
                  value={JSON.stringify(run.restartInputs, null, 2)}
                />
                <CodeBlockContent>
                  {JSON.stringify(run.restartInputs, null, 2)}
                </CodeBlockContent>
              </CodeBlock>
            </Stack>
          </Disclosure>
        ) : null}
      </Stack>
    </Disclosure>
  );
}

function useDeckTelemetry(
  data: ReturnType<typeof useRunConsoleData>,
  runStartMs: number,
) {
  const [historical, setHistorical] = useState(false);
  const [clockCursor, setClockCursor] = useState<{
    atMs: number;
    locked: boolean;
  } | null>(null);
  const toggleClock = () => {
    setHistorical((show) => !show);
    setClockCursor(null);
  };
  const operations = useMemo(
    () => operationSamples(data.run?.operations ?? []),
    [data.run?.operations],
  );
  const usageTimeline = data.aiUsage.data?.timeline;
  const phases = data.run?.health.phases;
  const endedAt = data.run?.endedAt;
  const clock = useMemo(() => {
    const start = Math.min(
      runStartMs,
      ...(phases ?? []).map((phase) => Date.parse(phase.startedAt)),
    );
    const closed = endedAt ? Date.parse(endedAt) : data.now;
    const end = Math.max(
      start + 1,
      closed,
      operations.at(-1)?.atMs ?? start,
      usageTimeline?.at(-1)?.atMs ?? start,
    );
    return { start, end };
  }, [runStartMs, phases, endedAt, data.now, operations, usageTimeline]);
  const samples = useMemo(
    () =>
      telemetrySamples(clock, usageTimeline, operations, data.waterfallMarkers),
    [clock, usageTimeline, operations, data.waterfallMarkers],
  );
  const selectedBucket =
    clockCursor === null ? null : clockBucket(clock, clockCursor.atMs);
  const cursorMs =
    selectedBucket === null ? null : (samples[selectedBucket]?.atMs ?? null);
  const clockLocked = clockCursor?.locked ?? false;
  const live = data.active && !historical;
  const previewTime = (atMs: number | null) => {
    const at =
      atMs === null ? null : (samples[clockBucket(clock, atMs)]?.atMs ?? null);
    setClockCursor((current) => {
      if (current?.locked || current?.atMs === at) return current;
      return at === null ? null : { atMs: at, locked: false };
    });
  };
  const lockTime = (atMs: number) => {
    setHistorical(true);
    setClockCursor({ atMs, locked: true });
  };

  return {
    live,
    selectedBucket,
    cursorMs,
    clockLocked,
    clock,
    samples,
    operations,
    previewTime,
    lockTime,
    clearClock: () => setClockCursor(null),
    toggleClock,
  };
}

const IMAGE_JOBS_PAGE_SIZE = 25;

function RunImageJobsFold({ runId }: { runId: RunOut["id"] }) {
  const query = useInfiniteQuery(
    entityListFor("imageJob").infiniteQueryOptions({
      filters: { runId: [runId] },
      pagination: { pageIndex: 0, pageSize: IMAGE_JOBS_PAGE_SIZE },
    }),
  );
  const failure = query.isError ? (
    <InlineLoadFailure
      error={query.error}
      onRetry={() =>
        void (query.isFetchNextPageError
          ? query.fetchNextPage()
          : query.refetch())
      }
    />
  ) : null;
  const jobs = query.data?.pages.flatMap((page) => page.items) ?? [];
  const total = query.data?.pages[0]?.meta.totalCount ?? 0;
  // A kept count of zero is no answer once the read that would change it fails.
  if (jobs.length === 0)
    return failure ? (
      <Disclosure trace summary="Image jobs" meta="Error">
        <div className="pt-2">{failure}</div>
      </Disclosure>
    ) : null;
  return (
    <Disclosure
      trace
      summary="Image jobs"
      meta={`${countLabel(total, "job")}${failure ? " · couldn't refresh" : ""}`}
    >
      <Stack gap="sm" className="pt-2">
        {failure}
        <RecordList aria-label="Image jobs">
          {jobs.map((job) => {
            const state = fieldValueOf(job.fields.state) ?? null;
            return (
              <RecordRow
                key={job.id}
                leading={
                  <RecordDot
                    state={
                      state === "ready"
                        ? "done"
                        : state === "failed"
                          ? "failed"
                          : "running"
                    }
                    label={state ?? "Job"}
                  />
                }
                primary={
                  <RecordPillHost host="mixed">
                    <EntityRefLink
                      entity="imageJob"
                      id={job.id}
                      name={job.kind.replaceAll("_", " ")}
                    />
                  </RecordPillHost>
                }
                secondary={job.lastError ?? undefined}
                trailing={
                  state ? (
                    <Badge
                      variant={
                        state === "ready"
                          ? "positive"
                          : state === "failed"
                            ? "destructive"
                            : "secondary"
                      }
                      size="xs"
                    >
                      {state}
                    </Badge>
                  ) : null
                }
              />
            );
          })}
        </RecordList>
        {query.hasNextPage ? (
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        ) : null}
      </Stack>
    </Disclosure>
  );
}

/**
 * Telemetry tab for Run: health annunciator, phase waterfall, telemetry charts,
 * dense agent transcript with inspector, step timings, and folded machinery
 * (Run setup, AI usage, browser commands, image jobs, system log, debug & passes).
 */
export const RunTelemetryDeck: DetailSlotComponent<"run"> = ({
  record,
  place,
}) => {
  const prefix = place ? place.anchor("telemetry-") : "telemetry-";
  return (
    <RunAnchorPrefix value={prefix}>
      <TelemetryContent
        key={record.id}
        record={record}
        prefix={prefix}
        place={place}
      />
    </RunAnchorPrefix>
  );
};

function TelemetryContent({
  record,
  prefix,
  place,
}: {
  record: RunOut;
  prefix: string;
  place: CustomSectionPlace;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [streamPaused, setStreamPaused] = useState(false);
  const data = useRunConsoleData(record, {
    includeTimeline: true,
    paused: streamPaused,
  });

  const retryRun = () => void data.runQuery.refetch();
  const loadError = data.runQuery.isError ? data.runQuery.error : undefined;
  useReportSectionLoad(
    place,
    data.run
      ? {
          state: "ready",
          error: loadError,
          retry: loadError ? retryRun : undefined,
        }
      : loadError
        ? { state: "error", error: loadError, retry: retryRun }
        : { state: "pending" },
  );

  const runStartMs = data.run ? Date.parse(data.run.startedAt) : data.now;
  const telemetry = useDeckTelemetry(data, runStartMs);
  const [filter, setFilter] = useState<TraceFilter>("all");
  const [selection, setSelection] = useState<DeckSelection>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("details");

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
      if (!data.active || (event.key !== "l" && event.key !== "L"))
        return false;
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat)
        return false;
      telemetry.toggleClock();
      return true;
    },
    { ownerRef: rootRef },
  );

  const liveCalls = data.active && data.conversation?.status === "running";
  const {
    live,
    selectedBucket,
    cursorMs,
    clockLocked,
    clock,
    samples,
    operations,
    previewTime,
    lockTime,
    clearClock,
    toggleClock,
  } = telemetry;

  const handleSelectTile = (tileId: AnnunciatorTileId) => {
    if (tileId === "context" || tileId === "cost") {
      setInspectorTab("context");
    } else if (tileId === "passes" && data.run?.health.debug.passes[0]) {
      setSelection({ kind: "pass", pass: data.run.health.debug.passes[0] });
      setInspectorTab("details");
    }
  };

  if (data.runQuery.isPending && !data.run) {
    return (
      <div className="@container/telemetry grid w-full min-w-0 gap-3">
        <Skeleton className="h-24 w-full rounded-sheet" />
        <Skeleton className="h-44 w-full rounded-sheet" />
        <div className="grid gap-3 @[48rem]/telemetry:grid-cols-[minmax(0,1fr)_minmax(17rem,21rem)]">
          <Skeleton className="h-64 w-full rounded-sheet" />
          <Skeleton className="h-64 w-full rounded-sheet" />
        </div>
      </div>
    );
  }

  if (!data.run || !data.annunciator) {
    // The section's frame shows a failed read and its Retry.
    if (loadError) return null;
    return (
      <div className="grid w-full min-w-0 gap-3">
        <ErrorDisplay
          error={new Error("Run telemetry unavailable")}
          title="run telemetry"
          onRetry={retryRun}
        />
      </div>
    );
  }

  const { run, annunciator, traceConversation, messages, settlements } = data;
  const { health } = run;
  const timedSteps = health.debug.passes.filter((pass) => "source" in pass);
  const browserCommandCount =
    traceConversation?.browserState?.browserCommands?.length ?? 0;

  return (
    <div
      ref={rootRef}
      data-testid="run-telemetry-deck"
      className="@container/telemetry flex w-full min-w-0 flex-col gap-4 text-foreground"
    >
      {/* Health & live/history clock */}
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground-strong">
              Run health
            </h2>
            {data.active ? (
              <>
                <Picker
                  mode="segmented"
                  label="Telemetry time range"
                  options={[
                    { value: "live", label: "Live" },
                    { value: "history", label: "History" },
                  ]}
                  value={live ? "live" : "history"}
                  onValueChange={(next) => {
                    if (next !== (live ? "live" : "history")) toggleClock();
                  }}
                />
                <Kbd className="hidden sm:inline-flex">L</Kbd>
              </>
            ) : null}
            {cursorMs !== null ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                {formatDuration(Math.max(0, cursorMs - runStartMs))} elapsed
                <button
                  type="button"
                  aria-label="Clear clock position"
                  onClick={clearClock}
                  className="text-muted-foreground hover:text-foreground"
                >
                  ×
                </button>
              </span>
            ) : null}
          </div>
        </div>

        <DeckTelemetryReadings
          reading={samples[selectedBucket ?? samples.length - 1]}
          atWindowEnd={
            selectedBucket === null || selectedBucket === samples.length - 1
          }
          recorded={data.aiUsage.data}
        />
        <AnnunciatorStrip
          tiles={annunciator.tiles}
          mode="full"
          onSelectTile={handleSelectTile}
        />
      </div>

      {/* Phase Waterfall + Telemetry Charts */}
      <section
        aria-label="Run timeline and telemetry charts"
        className="min-w-0 border-t border-border pt-4"
      >
        <RunPhaseWaterfall
          health={health}
          overview={data.stepOverview}
          operations={run.operations}
          clock={clock}
          waitUntil={health.waitingOn?.until ?? null}
          now={data.now}
          markers={data.waterfallMarkers}
          cursorMs={cursorMs}
          onSelectTime={previewTime}
          onLockTime={lockTime}
          onSelectMarker={(markerId) => {
            const msg = messages.find((m) => m.id === markerId);
            if (msg) {
              const ts = Date.parse(msg.createdAt);
              if (Number.isFinite(ts)) lockTime(ts);
              const firstTool = msg.parts.find(
                (p): p is ToolPart => p.type === "tool",
              );
              if (firstTool) {
                setSelection({
                  kind: "tool",
                  messageId: msg.id,
                  part: firstTool,
                  actionName: displayToolAction(
                    firstTool.toolName,
                    firstTool.input,
                  ),
                });
                setInspectorTab("details");
              }
            }
          }}
          compact
        />
        <div className="mt-2">
          <RunTelemetryCharts
            live={live}
            active={data.active}
            paused={streamPaused}
            onPausedChange={setStreamPaused}
            clock={clock}
            samples={samples}
            operations={operations}
            selected={selectedBucket}
            locked={clockLocked}
            onPreview={(index) =>
              previewTime(
                index === null ? null : (samples[index]?.atMs ?? null),
              )
            }
            onLock={(index) => {
              const sample = samples[index];
              if (sample) lockTime(sample.atMs);
            }}
            onClear={clearClock}
          />
        </div>
      </section>

      {/* Dense Trace + Live Inspector split */}
      <div className="grid min-w-0 items-start gap-4 border-t border-border pt-4 @[48rem]/telemetry:grid-cols-[minmax(0,1fr)_minmax(17rem,21rem)]">
        <section
          aria-label="Synchronized telemetry trace"
          className="@container/trace grid min-w-0 gap-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground-strong">
              Trace
            </h3>
            {messages.length > 0 ? (
              <Picker
                mode="segmented"
                label="Filter trace rows"
                options={FILTER_OPTIONS}
                value={filter}
                onValueChange={(next) => {
                  if (
                    next === "all" ||
                    next === "tools" ||
                    next === "thinking" ||
                    next === "writes" ||
                    next === "errors"
                  ) {
                    setFilter(next);
                  }
                }}
              />
            ) : null}
          </div>

          {messages.length > 0 || settlements.length > 0 ? (
            <AgentTranscript
              tracing={data.tracing}
              runId={run.publicId}
              messages={messages}
              settlements={settlements}
              live={liveCalls}
              generating={Boolean(data.conversation?.generating)}
              staleHeartbeat={annunciator.staleHeartbeat}
              now={data.now}
              runStartedAtMs={runStartMs}
              contained
              density="dense"
              hideHeader
              showTracing
              filter={filter}
              onInspectPart={(target) => {
                setSelection(target);
                setInspectorTab("details");
              }}
            />
          ) : data.stepOverview ? (
            <RunStepTimeline steps={data.stepOverview.steps} />
          ) : (
            <StatusText>No trace entries recorded for this Run yet.</StatusText>
          )}
        </section>

        <DeckInspector
          selection={selection}
          tab={inspectorTab}
          onTabChange={setInspectorTab}
          messages={messages}
          conversation={traceConversation}
          aiUsage={data.aiUsage}
          usageSettled={data.usageSettled}
        />
      </div>

      {/* Step timings */}
      {timedSteps.length > 0 ? (
        <section className="grid min-w-0 gap-1.5 border-t border-border pt-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground-strong">
              Step timings
            </h3>
            <p className="text-2xs text-muted-foreground">
              Elapsed wall time, including pauses
            </p>
          </div>
          <ul className="grid gap-1">
            {timedSteps.map((step) => (
              <li key={step.key}>
                <button
                  type="button"
                  onClick={() => {
                    setSelection({ kind: "pass", pass: step });
                    setInspectorTab("details");
                  }}
                  aria-pressed={
                    selection?.kind === "pass" &&
                    "source" in selection.pass &&
                    selection.pass.key === step.key
                  }
                  className="aria-pressed:bg-row-selected flex w-full min-w-0 items-center justify-between gap-2 rounded-control border border-transparent px-2 py-1 text-left transition-colors hover:bg-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span className="min-w-0">
                    <span
                      className="block truncate text-xs font-medium"
                      title={step.label}
                    >
                      {step.label}
                    </span>
                    <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                      {formatDuration(step.lastDurationMs)} last ·{" "}
                      {formatDuration(step.p50DurationMs)} p50 ·{" "}
                      {countLabel(step.sampleCount, "sample")}
                    </span>
                  </span>
                  <DurationSpark
                    durations={step.durationHistory}
                    p50={step.p50DurationMs}
                    label={`${step.label} recent elapsed durations`}
                  />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* Folded machinery: setup, browser commands, AI usage, system log, debug */}
      <Stack gap="sm" className="border-t border-border pt-3">
        <RunSetupFold record={record} run={run} />

        {messages.length === 0 &&
        settlements.length === 0 &&
        (data.tracing || data.hasAgent) ? (
          <RunTracing
            runId={run.publicId}
            tracing={data.tracing ?? { agents: [], workers: [] }}
          />
        ) : null}

        {browserCommandCount > 0 ? (
          <Disclosure
            trace
            summary="Browser commands"
            meta={countLabel(browserCommandCount, "command")}
          >
            <div className="pt-2">
              <RepairBrowserCommands
                runPublicId={run.publicId}
                browserState={traceConversation?.browserState}
              />
            </div>
          </Disclosure>
        ) : null}

        <Disclosure
          trace
          summary="AI usage & calls"
          meta={
            data.aiUsage.data?.tokensByModel.length
              ? countLabel(data.aiUsage.data.tokensByModel.length, "model")
              : undefined
          }
        >
          <div className="pt-2">
            <EntityReportSlot
              slot="run.ai-usage"
              id={record.id}
              status={record.status}
              nested
            />
          </div>
        </Disclosure>

        <RunWorkStates runId={record.id} />

        <RunSystemLog runId={record.id} />

        <RunImageJobsFold runId={record.id} />

        <RunDebugDrawer health={health} id={`${prefix}debug`} />

        {record.purpose === "background" ? (
          <Disclosure trace summary="Research pickup settings">
            <div className="pt-2">
              <ResearchPickupControls />
            </div>
          </Disclosure>
        ) : null}
      </Stack>
    </div>
  );
}
