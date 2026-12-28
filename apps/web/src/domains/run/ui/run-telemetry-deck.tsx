import type {
  AgentConversationEntityRef,
  AgentConversationMessage,
} from "@cubby/schemas/agent-conversation";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import type { RunHealth } from "@cubby/schemas/run-health";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { GATE_STATUS_LABEL } from "~/domains/system/ui/sources/provider-gate-model";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCompactCount, formatCount } from "~/lib/number-format";
import { EChartSparkBars } from "~/ui/data-ink/spark-echarts";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Picker } from "~/ui/forms/picker";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
} from "~/ui/primitives/code-block";
import {
  ActionFailureNotice,
  ErrorDisplay,
} from "~/ui/primitives/error-display";
import { Kbd } from "~/ui/primitives/kbd";
import { Skeleton } from "~/ui/primitives/skeleton";
import { StatusText } from "~/ui/primitives/status-text";
import { Stack } from "~/ui/surfaces/stack";

import {
  AgentContextPerCall,
  AgentTokenAccounting,
} from "./agent-context-breakdown";
import { displayToolAction } from "./agent-tool-names";
import {
  fallbackToolRefs,
  formatToolValue,
  traceTool,
  toolSummary,
} from "./agent-tool-renderers";
import {
  AgentTranscript,
  ToolPayloads,
  type AgentTranscriptInspection,
  type ToolPart,
  type TraceFilter,
} from "./agent-transcript";
import { BrowserRepairJumpCard } from "./browser-repair-run-detail";
import { RunAnchorPrefix } from "./run-anchor";
import type { AnnunciatorTileId } from "./run-annunciator";
import {
  formatRunErrorReport,
  type ArmedRunCommand,
  unifiedRunCommands,
  useRunConsoleData,
} from "./run-console-shared";
import { AnnunciatorStrip } from "./run-deck";
import {
  clockTime,
  formatAge,
  formatCountdown,
  waitCauseLabel,
} from "./run-health-model";
import { RunPhaseWaterfall } from "./run-phase-waterfall";
import {
  DeckTelemetryReadings,
  RunModelBreakdown,
  RunTelemetryCharts,
  RunTokenMixWaffle,
} from "./run-telemetry-charts";
import {
  clockBucket,
  operationSamples,
  telemetrySamples,
} from "./run-telemetry-series";

type PassRow = RunHealth["debug"]["passes"][number];
type DeckCenterMode = "table" | "trace";
type InspectorTab = "details" | "payload" | "outcomes" | "context";

type DeckSelection =
  | AgentTranscriptInspection
  | { kind: "pass"; pass: PassRow }
  | null;

interface DenseTraceRow {
  id: string;
  messageId: string;
  atMs: number;
  offsetMs: number;
  kind:
    | "thinking"
    | "tool"
    | "error"
    | "attention"
    | "write"
    | "signal"
    | "text";
  label: string;
  detail: string;
  durationMs: number | null;
  refs: AgentConversationEntityRef[];
  inspection: AgentTranscriptInspection | null;
}

const FILTER_OPTIONS: ReadonlyArray<{ value: TraceFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "tools", label: "Tools" },
  { value: "thinking", label: "Thinking" },
  { value: "writes", label: "Writes" },
  { value: "errors", label: "Errors" },
];

const VIEW_MODE_OPTIONS: ReadonlyArray<{
  value: DeckCenterMode;
  label: string;
}> = [
  { value: "table", label: "Trace table" },
  { value: "trace", label: "Transcript" },
];

const INSPECTOR_TABS: ReadonlyArray<{ value: InspectorTab; label: string }> = [
  { value: "details", label: "Details" },
  { value: "payload", label: "Payload" },
  { value: "outcomes", label: "Outcomes" },
  { value: "context", label: "Context" },
];

function buildDenseRows(
  messages: readonly AgentConversationMessage[],
  runStartMs: number,
  filter: TraceFilter,
  active: boolean,
): DenseTraceRow[] {
  const rows: DenseTraceRow[] = [];
  for (const message of messages) {
    const msgMs = Date.parse(message.createdAt);
    const atMs = Number.isFinite(msgMs) ? msgMs : runStartMs;
    const offsetMs = Math.max(0, atMs - runStartMs);

    if (message.role === "signal") {
      if (filter !== "all") continue;
      rows.push({
        id: `sig:${message.id}`,
        messageId: message.id,
        atMs,
        offsetMs,
        kind: "signal",
        label: message.signal?.type ?? "signal",
        detail: message.signal?.attributes
          ? Object.entries(message.signal.attributes)
              .map(([k, v]) => `${k}=${v}`)
              .join(" ")
          : message.display,
        durationMs: null,
        refs: [],
        inspection: { kind: "signal", message },
      });
      continue;
    }

    message.parts.forEach((part, idx) => {
      if (part.type === "reasoning") {
        if (!part.text.trim()) return;
        if (filter !== "all" && filter !== "thinking") return;
        const startMs = part.startedAt ? Date.parse(part.startedAt) : atMs;
        rows.push({
          id: `rsn:${message.id}:${idx}`,
          messageId: message.id,
          atMs: Number.isFinite(startMs) ? startMs : atMs,
          offsetMs: Math.max(
            0,
            (Number.isFinite(startMs) ? startMs : atMs) - runStartMs,
          ),
          kind: "thinking",
          label: "Thinking",
          detail: part.text.trim().split("\n")[0] ?? "",
          durationMs: part.durationMs ?? null,
          refs: [],
          inspection: { kind: "reasoning", messageId: message.id, part },
        });
        return;
      }
      if (part.type === "tool") {
        if (filter === "thinking") return;
        const {
          call,
          presentation: pres,
          failed,
          attention,
          needsAttention,
          headline,
        } = traceTool(part, active);
        const actionName = call.name;
        const isWrite = pres.category === "write" || pres.category === "photo";
        if (filter === "errors" && !needsAttention) return;
        if (filter === "writes" && !isWrite) return;
        const toolStartMs = part.startedAt ? Date.parse(part.startedAt) : atMs;
        const refs =
          part.refs && part.refs.length > 0
            ? part.refs
            : fallbackToolRefs(call, 3);
        rows.push({
          id: `tool:${part.toolCallId}`,
          messageId: message.id,
          atMs: Number.isFinite(toolStartMs) ? toolStartMs : atMs,
          offsetMs: Math.max(
            0,
            (Number.isFinite(toolStartMs) ? toolStartMs : atMs) - runStartMs,
          ),
          kind: failed
            ? "error"
            : attention
              ? "attention"
              : isWrite
                ? "write"
                : "tool",
          label: headline,
          detail: toolSummary(call) ?? actionName,
          durationMs: part.durationMs ?? null,
          refs,
          inspection: {
            kind: "tool",
            messageId: message.id,
            part,
            actionName,
          },
        });
        return;
      }
      if (part.type === "text" && part.text.trim() && filter === "all") {
        rows.push({
          id: `txt:${message.id}:${idx}`,
          messageId: message.id,
          atMs,
          offsetMs,
          kind: "text",
          label: message.role === "user" ? "Member" : "Assistant",
          detail: part.text.trim().split("\n")[0] ?? "",
          durationMs: null,
          refs: [],
          inspection: null,
        });
      }
    });
  }
  return rows;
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
  run,
  messages,
  conversation,
  aiUsage,
  usageSettled,
  onOpenRepair,
}: {
  selection: DeckSelection;
  tab: InspectorTab;
  onTabChange: (next: InspectorTab) => void;
  run: NonNullable<ReturnType<typeof useRunConsoleData>["run"]>;
  messages: readonly AgentConversationMessage[];
  conversation: ReturnType<typeof useRunConsoleData>["conversation"];
  aiUsage: ReturnType<typeof useRunConsoleData>["aiUsage"];
  usageSettled: boolean;
  onOpenRepair: () => void;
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
              next === "outcomes" ||
              next === "context"
            ) {
              onTabChange(next);
            }
          }}
        />
      </div>

      <div className="grid min-w-0 gap-3 py-3 text-sm">
        {tab === "outcomes" ? (
          <Stack gap="sm">
            {run.purpose === "purchase_repair" ? (
              <BrowserRepairJumpCard
                run={run}
                browserState={conversation?.browserState}
                onOpenRepair={onOpenRepair}
              />
            ) : null}
            {run.affectedPurchases.length > 0 ? (
              <div className="grid min-w-0 gap-1">
                <h4 className="font-semibold text-foreground-strong">
                  Affected purchases (
                  {formatCount(run.affectedPurchases.length)})
                </h4>
                <ul className="grid min-w-0 gap-1">
                  {run.affectedPurchases.map((p) => (
                    <li key={p.shortcode} className="min-w-0">
                      <RecordPillHost host="mixed">
                        <EntityRefLink
                          entity="purchase"
                          id={p.shortcode}
                          name={p.displayName}
                          className="max-w-full"
                        />
                      </RecordPillHost>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {run.targets.length > 0 ? (
              <div className="grid min-w-0 gap-1">
                <h4 className="font-semibold text-foreground-strong">
                  Targets ({formatCount(run.targets.length)})
                </h4>
                <ul className="grid min-w-0 gap-1">
                  {run.targets.slice(0, 12).map((t) => (
                    <li
                      key={t.id}
                      className="flex min-w-0 items-center justify-between gap-2 rounded-well border border-border px-2 py-1"
                    >
                      <span className="min-w-0 flex-1 overflow-hidden">
                        {t.targetShortcode &&
                        parseShortcode(t.targetShortcode) &&
                        isBrowserRoutedEntity(
                          parseShortcode(t.targetShortcode)!.type,
                        ) ? (
                          <RecordPillHost host="mixed">
                            <EntityRefLink
                              entity={parseShortcode(t.targetShortcode)!.type}
                              id={parseShortcode(t.targetShortcode)!.shortcode}
                              name={t.targetName}
                              className="max-w-full"
                            />
                          </RecordPillHost>
                        ) : (
                          <span className="block truncate">
                            {t.targetName ?? t.sourceLabel ?? t.id}
                          </span>
                        )}
                      </span>
                      <Badge variant="secondary" size="xs" className="shrink-0">
                        {t.outcome ?? t.state}
                      </Badge>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {run.purpose !== "purchase_repair" &&
            run.affectedPurchases.length === 0 &&
            run.targets.length === 0 ? (
              <StatusText>No recorded outcomes on this run yet.</StatusText>
            ) : null}
          </Stack>
        ) : tab === "context" ? (
          <Stack gap="sm">
            {aiUsage.data?.tokensByModel.length ? (
              <RunModelBreakdown rows={aiUsage.data.tokensByModel} />
            ) : (
              (() => {
                const sources =
                  conversation?.modelUsage && conversation.modelUsage.length > 0
                    ? conversation.modelUsage
                    : messages.flatMap((message) =>
                        message.metadata?.usage ? [message.metadata.usage] : [],
                      );
                const fallbackTotals = sources.reduce(
                  (acc, usage) => ({
                    inputTokens: acc.inputTokens + (usage.inputTokens ?? 0),
                    cacheReadTokens:
                      acc.cacheReadTokens + (usage.cacheReadTokens ?? 0),
                    cacheWriteTokens:
                      acc.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
                    outputTokens: acc.outputTokens + (usage.outputTokens ?? 0),
                  }),
                  {
                    inputTokens: 0,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                  },
                );
                return <RunTokenMixWaffle {...fallbackTotals} />;
              })()
            )}
            {messages.length > 0 ? (
              <>
                <AgentContextPerCall messages={messages} />
                <AgentTokenAccounting
                  piUsage={conversation?.modelUsage}
                  recorded={aiUsage.data?.tokensByModel}
                  settled={usageSettled}
                />
              </>
            ) : (
              <StatusText>No model context telemetry recorded.</StatusText>
            )}
          </Stack>
        ) : !selection ? (
          <StatusText>
            Select any trace row, thinking beat, or pass to inspect its details
            and raw payload.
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
            <p className="border-l border-border pl-3 text-xs/5 whitespace-pre-wrap text-foreground">
              {selection.part.text}
            </p>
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

/**
 * Run diagnostics inside the standard Full
 * Record (`DetailSections`) for diagnosing stalls, 429 provider gates, pass
 * retries, token deltas, and deep trace inspection with a shared time cursor.
 * Adapts to its enclosing record container width and inherits the active
 * Orchard light/dark appearance.
 */
interface RunTelemetryDeckProps {
  record: DetailRecordOf<"run">;
  /** Switch back to the Summary (Console) lens. */
  onOpenSummary: () => void;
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

export function RunTelemetryDeck(props: RunTelemetryDeckProps) {
  return (
    <RunAnchorPrefix value="telemetry-">
      <TelemetryContent key={props.record.id} {...props} />
    </RunAnchorPrefix>
  );
}

function TelemetryContent({ record, onOpenSummary }: RunTelemetryDeckProps) {
  const navigate = useNavigate();
  const [streamPaused, setStreamPaused] = useState(false);
  const openRepair = () => {
    void navigate({ to: ".", search: true, hash: "browser-repair" });
    if (window.location.hash !== "#browser-repair") {
      window.location.hash = "browser-repair";
    } else {
      const section = document.getElementById("browser-repair");
      section?.focus({ preventScroll: true });
      section?.scrollIntoView({ block: "start" });
    }
  };
  const data = useRunConsoleData(record, {
    includeTimeline: true,
    paused: streamPaused,
  });

  const runStartMs = data.run ? Date.parse(data.run.startedAt) : data.now;
  const telemetry = useDeckTelemetry(data, runStartMs);
  const [centerMode, setCenterMode] = useState<DeckCenterMode>("table");
  const [filter, setFilter] = useState<TraceFilter>("all");
  const [selection, setSelection] = useState<DeckSelection>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("details");
  const [armedId, setArmedId] = useState<string | null>(null);

  useScopedHotkeys((event) => {
    if (!data.active || (event.key !== "l" && event.key !== "L")) return false;
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat)
      return false;
    telemetry.toggleClock();
    return true;
  });

  const liveCalls = data.active && data.conversation?.status === "running";
  const denseRows = useMemo(
    () => buildDenseRows(data.messages, runStartMs, filter, liveCalls),
    [data.messages, runStartMs, filter, liveCalls],
  );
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

  if (data.runQuery.isPending) {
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

  if (data.runQuery.isError || !data.run || !data.annunciator) {
    return (
      <div className="grid w-full min-w-0 gap-3">
        <ErrorDisplay
          error={data.runQuery.error ?? new Error("Run telemetry unavailable")}
          title="run telemetry"
          onRetry={() => void data.runQuery.refetch()}
        />
      </div>
    );
  }

  const { run, annunciator, conversation, messages, settlements } = data;
  const { health } = run;
  const steps = health.debug.passes.filter((pass) => "source" in pass);
  const claims = health.debug.passes.filter((pass) => "stage" in pass);
  const commands = unifiedRunCommands(run, data.active && data.hasAgent);
  const armedCommand = commands.find((cmd) => cmd.id === armedId) ?? null;
  const errorReport = formatRunErrorReport(run);

  const confirmCommand = (cmd: ArmedRunCommand) => {
    setArmedId(null);
    if (cmd.kind === "abort_agent") {
      data.abortAgentMutation.mutate();
      return;
    }
    if (cmd.controlAction) {
      data.controlMutation.mutate({
        runId: run.publicId,
        action: cmd.controlAction,
      });
    }
  };

  // Highlight the row nearest the locked clock cursor when reviewing history.
  const clockMatchedRowId =
    cursorMs !== null && denseRows.length > 0
      ? denseRows.reduce((best, row) =>
          Math.abs(row.atMs - cursorMs) < Math.abs(best.atMs - cursorMs)
            ? row
            : best,
        ).id
      : null;

  return (
    <div
      data-testid="run-telemetry-deck"
      className="@container/telemetry flex w-full min-w-0 flex-col gap-3 text-foreground"
    >
      {/* Run controls and health */}
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground-strong">
              Run health
            </span>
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

          <div className="flex flex-wrap items-center gap-1.5">
            {commands.map((cmd) => (
              <Button
                key={cmd.id}
                type="button"
                size="sm"
                variant={armedId === cmd.id ? "default" : "outline"}
                aria-pressed={armedId === cmd.id}
                disabled={
                  data.controlMutation.isPending ||
                  data.abortAgentMutation.isPending
                }
                onClick={() =>
                  setArmedId((curr) => (curr === cmd.id ? null : cmd.id))
                }
              >
                {cmd.label}
              </Button>
            ))}
            {errorReport ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() =>
                  void copyTextWithToast(errorReport, "Copied Run error")
                }
              >
                <CopyIcon className="size-3.5" aria-hidden="true" />
                Copy error
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onOpenSummary}
            >
              Summary <Kbd className="hidden sm:inline-flex">V</Kbd>
            </Button>
          </div>
        </div>

        {armedCommand ? (
          <fieldset className="flex flex-wrap items-center gap-2 rounded-well border border-warning/40 bg-warning-surface px-2.5 py-1.5 text-xs">
            <legend className="sr-only">Confirm {armedCommand.label}</legend>
            <Badge variant="warning">Please confirm</Badge>
            <p className="min-w-0 flex-1 basis-48 text-foreground">
              {armedCommand.preflight}
            </p>
            <Button
              type="button"
              size="sm"
              variant={
                armedCommand.tone === "destructive" ? "destructive" : "default"
              }
              onClick={() => confirmCommand(armedCommand)}
            >
              Confirm {armedCommand.label.toLowerCase()}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setArmedId(null)}
            >
              Cancel
            </Button>
          </fieldset>
        ) : null}

        {data.controlMutation.error || data.abortAgentMutation.error ? (
          <ActionFailureNotice
            title="Couldn't change the run"
            error={
              (data.controlMutation.error ?? data.abortAgentMutation.error)!
            }
          />
        ) : null}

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

      {/* Full-width Phase Waterfall + Telemetry Charts so timelines stay legible in narrow record containers */}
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

      {/* Container-responsive Trace + Live Inspector split */}
      <div className="grid min-w-0 items-start gap-4 border-t border-border pt-4 @[48rem]/telemetry:grid-cols-[minmax(0,1fr)_minmax(17rem,21rem)]">
        <section
          aria-label="Synchronized telemetry trace"
          className="@container/trace grid min-w-0 gap-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Picker
              mode="segmented"
              label="Trace view"
              options={VIEW_MODE_OPTIONS}
              value={centerMode}
              onValueChange={(next) => {
                if (next === "table" || next === "trace") setCenterMode(next);
              }}
            />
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
          </div>

          {centerMode === "trace" ? (
            <AgentTranscript
              tracing={conversation?.tracing}
              runId={run.publicId}
              messages={messages}
              settlements={settlements}
              live={liveCalls}
              generating={Boolean(conversation?.generating)}
              staleHeartbeat={annunciator.staleHeartbeat}
              now={data.now}
              contained
              hideHeader
              filter={filter}
              onInspectPart={(target) => {
                setSelection(target);
                setInspectorTab("details");
              }}
            />
          ) : denseRows.length > 0 ? (
            <div className="max-h-[34rem] overflow-auto border-y border-border">
              <div className="sticky top-0 z-10 grid grid-cols-[4rem_minmax(0,1fr)_3.75rem] items-center gap-2 border-b border-border bg-card px-2 py-2 text-xs font-medium text-muted-foreground @[32rem]/trace:grid-cols-[4.5rem_minmax(6.5rem,10rem)_minmax(0,1fr)_4.25rem]">
                <span>Offset</span>
                <span>Event</span>
                <span className="hidden @[32rem]/trace:inline">Detail</span>
                <span className="text-right">Duration</span>
              </div>
              <ul
                aria-label="Trace events"
                className="divide-y divide-border/60 text-xs"
              >
                {denseRows.map((row) => {
                  const isClockMatch = row.id === clockMatchedRowId;
                  const isSelected =
                    selection !== null &&
                    row.inspection !== null &&
                    ((selection.kind === "tool" &&
                      row.inspection.kind === "tool" &&
                      selection.part.toolCallId ===
                        row.inspection.part.toolCallId) ||
                      (selection.kind === "reasoning" &&
                        row.inspection.kind === "reasoning" &&
                        selection.messageId === row.inspection.messageId) ||
                      (selection.kind === "signal" &&
                        row.inspection.kind === "signal" &&
                        selection.message.id === row.inspection.message.id));
                  return (
                    <li key={row.id}>
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        onMouseEnter={() => previewTime(row.atMs)}
                        onMouseLeave={() => previewTime(null)}
                        onClick={() => {
                          lockTime(row.atMs);
                          if (row.inspection) {
                            setSelection(row.inspection);
                            setInspectorTab("details");
                          }
                        }}
                        className={cn(
                          "grid w-full grid-cols-[4rem_minmax(0,1fr)_3.75rem] items-center gap-2 px-2 py-1.5 text-left transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset @[32rem]/trace:grid-cols-[4.5rem_minmax(6.5rem,10rem)_minmax(0,1fr)_4.25rem] @[32rem]/trace:py-1",
                          (isSelected || isClockMatch) && "bg-row-selected/70",
                        )}
                      >
                        <span className="font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
                          +{formatDuration(row.offsetMs)}
                        </span>
                        <span className="grid min-w-0 @[32rem]/trace:contents">
                          <span
                            className={cn(
                              "truncate font-medium",
                              row.kind === "attention"
                                ? "text-warning-ink"
                                : row.kind === "error"
                                  ? "text-destructive"
                                  : "text-foreground",
                            )}
                          >
                            {row.label}
                          </span>
                          <span className="truncate text-2xs text-muted-foreground @[32rem]/trace:text-xs">
                            {row.detail}
                          </span>
                        </span>
                        <span className="text-right font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
                          {row.durationMs !== null
                            ? formatDuration(row.durationMs)
                            : "—"}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : data.stepOverview ? (
            <div className="max-h-[34rem] overflow-auto border-y border-border">
              <div className="sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_6.5rem_5.5rem] items-center gap-2 border-b border-border bg-card px-2 py-2 text-xs font-medium text-muted-foreground @[32rem]/trace:grid-cols-[minmax(0,1fr)_8rem_7rem]">
                <span>Step</span>
                <span>Phase</span>
                <span className="text-right">Processed</span>
              </div>
              <ul
                aria-label="Run steps"
                className="divide-y divide-border/60 text-xs"
              >
                {data.stepOverview.steps.map((step) => (
                  <li
                    key={step.key}
                    className="grid grid-cols-[minmax(0,1fr)_6.5rem_5.5rem] items-center gap-2 px-2 py-1.5 hover:bg-row-hover @[32rem]/trace:grid-cols-[minmax(0,1fr)_8rem_7rem]"
                  >
                    <span className="truncate font-medium text-foreground">
                      {step.label}
                    </span>
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {step.phase}
                    </span>
                    <span className="text-right font-mono text-2xs tabular-nums">
                      {formatCount(step.processed)} {step.unit}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <StatusText>No trace entries recorded for this Run yet.</StatusText>
          )}
        </section>

        {/* Live Inspector */}
        <DeckInspector
          selection={selection}
          tab={inspectorTab}
          onTabChange={setInspectorTab}
          run={run}
          messages={messages}
          conversation={conversation}
          aiUsage={data.aiUsage}
          usageSettled={data.usageSettled}
          onOpenRepair={openRepair}
        />
      </div>

      {/* Systems Rail: adaptive multi-column band inside narrow record containers */}
      <aside
        aria-label="Run details"
        className="grid min-w-0 gap-3 border-t border-border pt-4 text-sm @[34rem]/telemetry:grid-cols-2 @[56rem]/telemetry:grid-cols-3"
      >
        <div className="grid min-w-0 content-start gap-1.5 wrap-anywhere">
          <h3 className="font-semibold text-foreground-strong">
            Activity & lease
          </h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs tabular-nums">
            <dt className="text-muted-foreground">Heartbeat</dt>
            <dd className="text-foreground">
              {health.heartbeatAgeS !== null
                ? `${formatAge(health.heartbeatAgeS)} ago`
                : "—"}
            </dd>
            <dt className="text-muted-foreground">Progress</dt>
            <dd className="text-foreground">
              {health.lastProgressAgeS !== null
                ? `${formatAge(health.lastProgressAgeS)} ago`
                : "—"}
            </dd>
            <dt className="text-muted-foreground">Lease</dt>
            <dd
              className={cn(
                health.lease?.expired
                  ? "font-semibold text-destructive"
                  : "text-foreground",
              )}
            >
              {health.lease
                ? `${health.lease.executor ?? "executor"}${health.lease.expired ? " (expired)" : ""}`
                : "Unclaimed"}
            </dd>
            <dt className="text-muted-foreground">Next wake</dt>
            <dd className="text-foreground">
              {health.nextWakeAt
                ? `${formatCountdown(Date.parse(health.nextWakeAt), data.now)} · ${clockTime(health.nextWakeAt)}`
                : "—"}
            </dd>
          </dl>
        </div>

        <div className="grid min-w-0 content-start gap-1.5 wrap-anywhere">
          <h3 className="font-semibold text-foreground-strong">
            Tokens & cache
          </h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs tabular-nums">
            <dt className="text-muted-foreground">Input</dt>
            <dd className="text-foreground">
              {formatCompactCount(health.cost.tokensIn, 1)}
            </dd>
            <dt className="text-muted-foreground">Output</dt>
            <dd className="text-foreground">
              {formatCompactCount(health.cost.tokensOut, 1)}
            </dd>
            <dt className="text-muted-foreground">Cache hit</dt>
            <dd className="text-foreground">
              {annunciator.context.cacheHitPercent !== null
                ? `${annunciator.context.cacheHitPercent}%`
                : "—"}
            </dd>
            <dt className="text-muted-foreground">Turns</dt>
            <dd className="text-foreground">
              {formatCount(annunciator.context.turnCount)}
            </dd>
          </dl>
        </div>

        {health.externalGate ? (
          <div className="grid min-w-0 content-start gap-1 wrap-anywhere">
            <div className="flex items-center justify-between gap-1">
              <h3 className="font-semibold text-foreground-strong">
                External gate
              </h3>
              <Badge
                variant={
                  health.externalGate.status === "open" ? "positive" : "warning"
                }
                size="xs"
              >
                {GATE_STATUS_LABEL[health.externalGate.status]}
              </Badge>
            </div>
            <p className="truncate text-foreground">
              {health.externalGate.label}
            </p>
            <p className="font-mono text-2xs text-muted-foreground tabular-nums">
              {formatCount(health.externalGate.upstream429Count)}× 429 · streak{" "}
              {formatCount(health.externalGate.streak)} ·{" "}
              {formatCount(health.externalGate.localDeferralCount)} deferred
            </p>
            {health.externalGate.lastErrorDetail ? (
              <p className="line-clamp-2 font-mono text-2xs text-destructive">
                {health.externalGate.lastErrorDetail}
              </p>
            ) : null}
          </div>
        ) : null}

        {steps.length ? (
          <section className="grid min-w-0 content-start gap-1.5 border-t border-border pt-3 wrap-anywhere @[34rem]/telemetry:col-span-2 @[56rem]/telemetry:col-span-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="font-semibold text-foreground-strong">
                Step timings
              </h3>
              <p className="text-2xs text-muted-foreground">
                Elapsed wall time, including pauses
              </p>
            </div>
            <ul className="grid gap-1">
              {steps.map((step) => (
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
                        {formatCount(step.sampleCount)}{" "}
                        {step.sampleCount === 1 ? "sample" : "samples"}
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

        {claims.length ? (
          <div className="grid min-w-0 content-start gap-1.5 border-t border-border pt-3 wrap-anywhere @[34rem]/telemetry:col-span-2 @[56rem]/telemetry:col-span-3">
            <div className="flex items-center justify-between gap-1">
              <h3 className="font-semibold text-foreground-strong">Passes</h3>
              <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                {formatCount(claims.length)}
              </span>
            </div>
            <ul className="grid gap-1.5 @[34rem]/telemetry:grid-cols-2">
              {claims.map((pass) => {
                const exhausted =
                  pass.stage === "stuck" || pass.attempts >= pass.maxAttempts;
                const activePass =
                  selection?.kind === "pass" &&
                  "name" in selection.pass &&
                  selection.pass.name === pass.name &&
                  selection.pass.key === pass.key;
                return (
                  <li key={`${pass.name}:${pass.key}`}>
                    <button
                      type="button"
                      aria-pressed={activePass}
                      onClick={() => {
                        setSelection({ kind: "pass", pass });
                        setInspectorTab("details");
                      }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-well border px-2 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        activePass
                          ? "bg-row-selected/60 border-link"
                          : exhausted
                            ? "border-destructive/40 bg-destructive-surface/40"
                            : "border-border bg-card hover:bg-row-hover",
                      )}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-2xs font-medium text-foreground">
                          {pass.name}
                        </div>
                        <div className="font-mono text-2xs text-muted-foreground tabular-nums">
                          {pass.attempts}/{pass.maxAttempts} ·{" "}
                          {kernelStageLabel(pass.stage)}
                        </div>
                      </div>
                      <DurationSpark
                        durations={pass.durationHistory}
                        label={`${pass.name} recent elapsed durations`}
                      />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </aside>
    </div>
  );
}
