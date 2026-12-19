import type {
  AgentConversationEntityRef,
  AgentConversationMessage,
} from "@cubby/schemas/agent-conversation";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import type { RunHealth } from "@cubby/schemas/run-health";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useMemo, useState } from "react";

import { GATE_STATUS_LABEL } from "~/domains/system/ui/sources/provider-gate-model";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import type { EntityRecordProps } from "~/entity/entity-detail/summary-contract";
import { copyTextWithToast } from "~/lib/clipboard";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { ColorSchemeOverrideProvider } from "~/lib/hooks/use-appearance";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCompactCount, formatCount } from "~/lib/number-format";
import { EChartSparkBars } from "~/ui/data-ink/spark-echarts";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Picker } from "~/ui/forms/picker";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { LockIcon } from "~/ui/icons/lock.gen";
import { UnlockIcon } from "~/ui/icons/unlock.gen";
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
import { Disclosure } from "~/ui/surfaces/disclosure";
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
import { BrowserRepairRunView } from "./browser-repair-run-detail";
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
  { value: "trace", label: "Beat trace" },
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
  onRefresh,
}: {
  selection: DeckSelection;
  tab: InspectorTab;
  onTabChange: (next: InspectorTab) => void;
  run: NonNullable<ReturnType<typeof useRunConsoleData>["run"]>;
  messages: readonly AgentConversationMessage[];
  conversation: ReturnType<typeof useRunConsoleData>["conversation"];
  aiUsage: ReturnType<typeof useRunConsoleData>["aiUsage"];
  usageSettled: boolean;
  onRefresh: () => void;
}) {
  const tool = selection?.kind === "tool" ? traceTool(selection.part) : null;
  const renderedTool = tool?.renderer?.render?.(tool.call);
  return (
    <aside
      aria-label="Live inspector"
      data-testid="telemetry-inspector"
      className="flex min-w-0 flex-col rounded-sheet border border-border bg-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="text-xs font-semibold text-foreground-strong">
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

      <div className="grid min-w-0 gap-3 p-3 text-xs">
        {tab === "outcomes" ? (
          <Stack gap="sm">
            {run.purpose === "purchase_repair" ? (
              <BrowserRepairRunView
                run={run}
                browserState={conversation?.browserState}
                onRefresh={onRefresh}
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
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-2xs tabular-nums">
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
 * Telemetry Deck — the Full Record (`?lens=record`, `V`) dark-cockpit control
 * room for diagnosing stalls, 429 provider gates, pass retries, token deltas,
 * and deep trace inspection with synchronized Clock Lock. Keeps the declared
 * RecordDetailBody mounted below in a `keepMounted` disclosure so hash links
 * and E2E section helpers stay 100% functional.
 */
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

export function RunTelemetryDeck(props: EntityRecordProps<"run">) {
  return (
    <ColorSchemeOverrideProvider value="dark">
      <RunTelemetryDeckBody {...props} />
    </ColorSchemeOverrideProvider>
  );
}

function RunTelemetryDeckBody({
  record,
  onOpenSummary,
  fallbackRecordBody,
}: EntityRecordProps<"run">) {
  const [streamPaused, setStreamPaused] = useState(false);
  const data = useRunConsoleData(record, {
    includeTimeline: true,
    paused: streamPaused,
  });
  const hash = useLocation({
    select: (location) => location.hash.replace(/^#/u, ""),
  });

  const runStartMs = data.run ? Date.parse(data.run.startedAt) : data.now;
  const telemetry = useDeckTelemetry(data, runStartMs);
  const [centerMode, setCenterMode] = useState<DeckCenterMode>("table");
  const [filter, setFilter] = useState<TraceFilter>("all");
  const [selection, setSelection] = useState<DeckSelection>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("details");
  const [armedId, setArmedId] = useState<string | null>(null);
  const [rawOpen, setRawOpen] = useState(() => hash !== "");

  // When a deep link (#import-purchases, #changes, #evidence) lands on or
  // updates the Telemetry Deck after SSR hydration, open the declared record
  // disclosure and jump to the target band once the deck settles.
  useEffect(() => {
    if (!hash) return;
    setRawOpen(true);
  }, [hash]);

  useEffect(() => {
    if (!hash || !rawOpen || data.runQuery.isPending) return;
    const frame = requestAnimationFrame(() => {
      const target =
        document.getElementById(hash) ??
        document.querySelector<HTMLElement>(
          `[data-anchor="${CSS.escape(hash)}"]`,
        );
      target?.scrollIntoView({ behavior: "instant", block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [hash, rawOpen, data.runQuery.isPending]);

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
      <div className="grid gap-3 p-4">
        <Skeleton className="h-14 w-full" />
        <div className="grid gap-3 xl:grid-cols-[17rem_minmax(0,1fr)_21rem]">
          <Skeleton className="h-80 w-full" />
          <Skeleton className="h-80 w-full" />
          <Skeleton className="h-80 w-full" />
        </div>
      </div>
    );
  }

  if (data.runQuery.isError || !data.run || !data.annunciator) {
    return (
      <div className="grid gap-4 p-4">
        <ErrorDisplay
          error={data.runQuery.error ?? new Error("Run telemetry unavailable")}
          title="Telemetry Deck"
          onRetry={() => void data.runQuery.refetch()}
        />
        {fallbackRecordBody}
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

  // Highlight the row nearest the locked clock cursor when Clock Lock is active.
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
      data-theme="dark"
      className="mx-auto flex w-full max-w-[1680px] min-w-0 flex-col gap-3 bg-background px-3 py-3 text-foreground sm:px-4"
    >
      {/* Top Control Bar + 8-Tile First-Out Annunciator Band */}
      <div className="grid gap-2.5 rounded-sheet border border-border bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold tracking-tight text-foreground-strong">
              Telemetry Deck
            </span>
            <Button
              type="button"
              size="sm"
              variant={!live ? "secondary" : "outline"}
              aria-pressed={!live}
              title="Switch between live and historical telemetry (L)"
              onClick={toggleClock}
              disabled={!data.active}
            >
              {!live ? (
                <LockIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <UnlockIcon className="size-3.5" aria-hidden="true" />
              )}
              Clock Lock
              {live ? (
                <span className="text-muted-foreground">· Live</span>
              ) : null}
              <Kbd className="ml-0.5 hidden sm:inline-flex">L</Kbd>
            </Button>
            {cursorMs !== null ? (
              <span className="bg-row-selected/60 inline-flex items-center gap-1.5 rounded-chip border border-link/40 px-2 py-0.5 font-mono text-2xs text-foreground tabular-nums">
                T+{formatDuration(Math.max(0, cursorMs - runStartMs))}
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
              Console (V)
            </Button>
          </div>
        </div>

        {armedCommand ? (
          <fieldset className="flex flex-wrap items-center gap-2 rounded-well border border-warning/40 bg-warning-surface px-2.5 py-1.5 text-xs">
            <legend className="sr-only">Confirm {armedCommand.label}</legend>
            <Badge variant="warning">Armed</Badge>
            <p className="min-w-0 flex-1 text-foreground">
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

      {/* 3-Column Dark-Cockpit Grid: Systems Rail | Timeline + Trace | Live Inspector */}
      <div className="grid min-w-0 items-start gap-3 xl:grid-cols-[17rem_minmax(0,1fr)_21rem]">
        {/* Left: Systems Rail */}
        <aside
          aria-label="Systems rail"
          className="grid min-w-0 gap-3 rounded-sheet border border-border bg-card p-3 text-xs"
        >
          <div className="grid gap-1.5">
            <h3 className="font-semibold text-foreground-strong">
              Liveness & lease
            </h3>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-2xs tabular-nums">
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

          {health.externalGate ? (
            <div className="grid gap-1 border-t border-border pt-2.5">
              <div className="flex items-center justify-between gap-1">
                <h3 className="font-semibold text-foreground-strong">
                  External gate
                </h3>
                <Badge
                  variant={
                    health.externalGate.status === "open"
                      ? "positive"
                      : "warning"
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
                {formatCount(health.externalGate.upstream429Count)}× 429 ·
                streak {formatCount(health.externalGate.streak)} ·{" "}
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
            <section className="grid gap-1.5 border-t border-border pt-2.5">
              <h3 className="font-semibold text-foreground-strong">
                Step timings
              </h3>
              <p className="text-2xs text-muted-foreground">
                Elapsed wall time, including pauses
              </p>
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
                      className="aria-pressed:bg-row-selected flex w-full min-w-0 items-center justify-between gap-1 border-b border-border py-1 text-left hover:bg-well"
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
            <div className="grid gap-1.5 border-t border-border pt-2.5">
              <div className="flex items-center justify-between gap-1">
                <h3 className="font-semibold text-foreground-strong">Passes</h3>
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {formatCount(claims.length)}
                </span>
              </div>
              <ul className="grid gap-1">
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
                        onClick={() => {
                          setSelection({ kind: "pass", pass });
                          setInspectorTab("details");
                        }}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-well border px-2 py-1.5 text-left transition-colors",
                          activePass
                            ? "bg-row-selected/60 border-link"
                            : exhausted
                              ? "border-destructive/40 bg-destructive-surface/40"
                              : "border-border bg-well/30 hover:bg-well/70",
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

          <div className="grid gap-1.5 border-t border-border pt-2.5">
            <h3 className="font-semibold text-foreground-strong">
              Tokens & cache
            </h3>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-2xs tabular-nums">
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
        </aside>

        {/* Center: Synchronized Phase Waterfall + Dense Trace Table / Beat Trace */}
        <main className="grid min-w-0 gap-3">
          <div className="rounded-sheet border border-border bg-card p-3">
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
          </div>

          <section
            aria-label="Synchronized telemetry trace"
            className="grid min-w-0 gap-2 rounded-sheet border border-border bg-card p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Picker
                mode="segmented"
                label="Center trace view"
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
              <div className="max-h-[34rem] overflow-auto rounded-well border border-border">
                <div className="sticky top-0 z-10 grid grid-cols-[5rem_minmax(7rem,11rem)_minmax(0,1fr)_4.5rem] items-center gap-2 border-b border-border bg-tray px-2 py-1.5 text-2xs font-medium text-muted-foreground">
                  <span className="font-mono">Offset</span>
                  <span>Beat</span>
                  <span>Detail</span>
                  <span className="text-right font-mono">Dur</span>
                </div>
                <ul
                  aria-label="Dense trace rows"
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
                          selection.messageId === row.inspection.messageId));
                    return (
                      <li key={row.id}>
                        <button
                          type="button"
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
                            "grid w-full grid-cols-[5rem_minmax(7rem,11rem)_minmax(0,1fr)_4.5rem] items-center gap-2 px-2 py-1 text-left transition-colors hover:bg-row-hover focus-visible:bg-row-hover focus-visible:outline-none",
                            (isSelected || isClockMatch) &&
                              "bg-row-selected/70",
                          )}
                        >
                          <span className="font-mono text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
                            +{formatDuration(row.offsetMs)}
                          </span>
                          <span
                            className={cn(
                              "truncate font-medium",
                              row.kind === "attention"
                                ? "text-warning"
                                : row.kind === "error"
                                  ? "text-destructive"
                                  : "text-foreground",
                            )}
                          >
                            {row.label}
                          </span>
                          <span className="truncate text-muted-foreground">
                            {row.detail}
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
              <div className="max-h-[34rem] overflow-auto rounded-well border border-border">
                <div className="sticky top-0 z-10 grid grid-cols-[minmax(0,1fr)_8rem_7rem] items-center gap-2 border-b border-border bg-tray px-2 py-1.5 text-2xs font-medium text-muted-foreground">
                  <span>Step</span>
                  <span>Phase</span>
                  <span className="text-right font-mono">Processed</span>
                </div>
                <ul
                  aria-label="Run steps"
                  className="divide-y divide-border/60 text-xs"
                >
                  {data.stepOverview.steps.map((step) => (
                    <li
                      key={step.key}
                      className="grid grid-cols-[minmax(0,1fr)_8rem_7rem] items-center gap-2 px-2 py-1.5 hover:bg-row-hover"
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
              <StatusText>
                No trace entries recorded for this Run yet.
              </StatusText>
            )}
          </section>
        </main>

        {/* Right: Live Inspector */}
        <DeckInspector
          selection={selection}
          tab={inspectorTab}
          onTabChange={setInspectorTab}
          run={run}
          messages={messages}
          conversation={conversation}
          aiUsage={data.aiUsage}
          usageSettled={data.usageSettled}
          onRefresh={data.refreshConversation}
        />
      </div>

      {/* Declared Full Record sections kept mounted for hash deep links and E2E helpers */}
      <section
        aria-label="Full record schema and slots"
        className="rounded-sheet border border-border bg-card px-3 py-2"
      >
        <Disclosure
          trace
          keepMounted
          open={rawOpen}
          onOpenChange={setRawOpen}
          summary="Declared record sections, fields & audit log"
        >
          <div className="pt-2">{fallbackRecordBody}</div>
        </Disclosure>
      </section>
    </div>
  );
}
