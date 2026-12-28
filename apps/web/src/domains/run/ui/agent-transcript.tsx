import type {
  AgentConversation,
  AgentConversationEntityRef,
  AgentConversationMessage,
  AgentConversationPart,
  AgentConversationSettlement,
} from "@cubby/schemas/agent-conversation";
import { machineryCostLabel } from "@cubby/schemas/field-envelope-presentation";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";

import { displayToolAction } from "~/domains/run/ui/agent-tool-names";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { isBrowserRoutedEntity } from "~/entity/entities";
import { MarkdownText } from "~/entity/prose/markdown";
import { formatDuration } from "~/lib/format-duration";
import { mcpReadTiming, mcpSpan } from "~/lib/mcp-read-timing";
import { formatCompactCount } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { ActivityIcon } from "~/ui/icons/activity.gen";
import { AttachmentIcon } from "~/ui/icons/attachment.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CollapseIcon } from "~/ui/icons/collapse.gen";
import { DocumentIcon } from "~/ui/icons/document.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { FlaggedIcon } from "~/ui/icons/flagged.gen";
import { MoveDownIcon } from "~/ui/icons/move-down.gen";
import { NotificationIcon } from "~/ui/icons/notification.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { PhotosIcon } from "~/ui/icons/photos.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
import { TerminalIcon } from "~/ui/icons/terminal.gen";
import { ThinkingIcon } from "~/ui/icons/thinking.gen";
import { ToolsIcon } from "~/ui/icons/tools.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { WebIcon } from "~/ui/icons/web.gen";
import { Button } from "~/ui/primitives/button";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
} from "~/ui/primitives/code-block";
import { Spinner } from "~/ui/primitives/spinner";
import { StatusText } from "~/ui/primitives/status-text";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "~/ui/primitives/trace";

import { agentUrl } from "./agent-observation";
import {
  fallbackToolRefs,
  formatToolValue,
  toolPresentation,
  traceTool,
  toolSummary,
  type ToolCall,
  type ToolCategory,
} from "./agent-tool-renderers";
import {
  AgentToolTimeline,
  formatRelativeOffset,
  parseTimestampMs,
  resolveTimelineOriginMs,
  traceMessageEventId,
  traceToolEventId,
  type ToolTimelineSpan,
} from "./agent-tool-timeline";
import { useRunAnchorPrefix } from "./run-anchor";
import { formatLiveTimer } from "./run-annunciator";
import { RunTracing } from "./run-tracing";

export type ToolPart = Extract<AgentConversationPart, { type: "tool" }>;
type ReasoningPart = Extract<AgentConversationPart, { type: "reasoning" }>;

export type TraceFilter = "all" | "tools" | "thinking" | "errors" | "writes";

export type AgentTranscriptInspection =
  | {
      kind: "tool";
      messageId: string;
      part: ToolPart;
      actionName: string;
    }
  | {
      kind: "reasoning";
      messageId: string;
      part: ReasoningPart;
    }
  | {
      kind: "signal";
      message: AgentConversationMessage;
    };

/** Within this many pixels of the end, new rows keep a contained pane pinned. */
const PendingToolJump = createContext<string | null>(null);
const TranscriptRun = createContext<string | undefined>(undefined);
const BOTTOM_SLACK_PX = 24;
const INLINE_REASONING_MAX_CHARS = 240;

/**
 * Aligned three-column trace grid: relative offset | event body | duration.
 * Reflows cleanly inside narrow containers without clipping offsets or times.
 */
const TRACE_ROW_GRID =
  "grid min-w-0 grid-cols-[2.875rem_minmax(0,1fr)_2.75rem] items-baseline gap-x-2 @[460px]/trace:grid-cols-[3.75rem_minmax(0,1fr)_3.5rem]";

interface GroupedToolSegment {
  kind: "group";
  key: string;
  category: ToolCategory;
  verb: string;
  groupUnit: string;
  parts: ToolPart[];
  refs: AgentConversationEntityRef[];
  totalDurationMs: number | null;
  startedAt: string | undefined;
}

interface SinglePartSegment {
  kind: "part";
  key: string;
  part: AgentConversationPart;
  index: number;
}

type BeatSegment = GroupedToolSegment | SinglePartSegment;

function refsOfToolPart(part: ToolPart): AgentConversationEntityRef[] {
  if (part.refs && part.refs.length > 0) return part.refs;
  const call: ToolCall = {
    name: displayToolAction(part.toolName, part.input),
    input: part.input,
    output: part.output,
  };
  return fallbackToolRefs(call, Number.POSITIVE_INFINITY);
}

function dedupeRefs(
  lists: readonly (readonly AgentConversationEntityRef[])[],
): AgentConversationEntityRef[] {
  const seen = new Set<string>();
  const out: AgentConversationEntityRef[] = [];
  for (const list of lists) {
    for (const ref of list) {
      if (seen.has(ref.id)) continue;
      seen.add(ref.id);
      out.push(ref);
    }
  }
  return out;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function offsetFromOrigin(
  iso: string | undefined,
  originMs: number | null,
): { text: string; iso: string } | null {
  if (!iso || originMs === null) return null;
  const ms = parseTimestampMs(iso);
  if (ms === null) return null;
  return { text: formatRelativeOffset(ms - originMs), iso };
}

function toolPartMatchesFilter(
  part: ToolPart,
  filter: TraceFilter,
  live: boolean,
): boolean {
  if (filter === "all" || filter === "tools") return true;
  if (filter === "thinking") return false;
  if (filter === "errors") return traceTool(part, live).needsAttention;
  const category = toolPresentation(
    displayToolAction(part.toolName, part.input),
  ).category;
  return category === "write" || category === "photo";
}

function findToolPart(
  messages: readonly AgentConversationMessage[],
  toolCallId: string,
): ToolPart | null {
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool" && part.toolCallId === toolCallId) return part;
    }
  }
  return null;
}

/**
 * Groups consecutive successful read/search tool calls (without attached
 * settlements) into crisp single-line summary beats so transcripts read like
 * structured reasoning rather than raw RPC logs. Group keys stay anchored to
 * the first toolCallId so streaming additions never unmount expanded groups.
 */
function segmentMessageParts(
  message: AgentConversationMessage,
  settlementsAfter: ReadonlyMap<string, AgentConversationSettlement[]>,
): BeatSegment[] {
  const segments: BeatSegment[] = [];
  let buffer: ToolPart[] = [];
  let bufferCategory: ToolCategory | null = null;
  let bufferVerb = "";
  let bufferUnit = "read";

  const flush = () => {
    if (buffer.length === 0) return;
    if (buffer.length === 1) {
      const only = buffer[0]!;
      segments.push({
        kind: "part",
        key: only.toolCallId,
        part: only,
        index: -1,
      });
    } else {
      const refs = dedupeRefs(buffer.map(refsOfToolPart));
      const durations = buffer
        .map((p) => p.durationMs)
        .filter((d): d is number => d !== undefined);
      const totalDurationMs =
        durations.length === buffer.length
          ? durations.reduce((sum, d) => sum + d, 0)
          : null;
      const startedAt = buffer.find(
        (p) => parseTimestampMs(p.startedAt) !== null,
      )?.startedAt;
      segments.push({
        kind: "group",
        key: `group:${buffer[0]!.toolCallId}`,
        category: bufferCategory ?? "read",
        verb: bufferVerb,
        groupUnit: bufferUnit,
        parts: [...buffer],
        refs,
        totalDurationMs,
        startedAt,
      });
    }
    buffer = [];
    bufferCategory = null;
  };

  message.parts.forEach((part, index) => {
    if (part.type !== "tool") {
      flush();
      segments.push({
        kind: "part",
        key: `${message.id}:${index}`,
        part,
        index,
      });
      return;
    }
    const actionName = displayToolAction(part.toolName, part.input);
    const presentation = toolPresentation(actionName);
    const hasSettlement =
      (settlementsAfter.get(part.toolCallId)?.length ?? 0) > 0;
    const canGroup =
      (presentation.category === "read" ||
        presentation.category === "search") &&
      presentation.groupable &&
      part.state === "output-available" &&
      !hasSettlement;

    if (canGroup) {
      if (buffer.length === 0 || bufferCategory === presentation.category) {
        buffer.push(part);
        bufferCategory = presentation.category;
        bufferVerb = presentation.category === "search" ? "Searched" : "Read";
        bufferUnit = presentation.category === "search" ? "query" : "record";
        return;
      }
      flush();
      buffer.push(part);
      bufferCategory = presentation.category;
      bufferVerb = presentation.category === "search" ? "Searched" : "Read";
      bufferUnit = presentation.category === "search" ? "query" : "record";
      return;
    }
    flush();
    segments.push({
      kind: "part",
      key: part.toolCallId,
      part,
      index,
    });
  });

  flush();
  return segments;
}

function messageMatchesFilter(
  message: AgentConversationMessage,
  filter: TraceFilter,
): boolean {
  if (filter === "all") return true;
  if (message.role === "signal") return false;
  if (message.role === "user") return true;
  if (filter === "thinking")
    return message.parts.some((p) => p.type === "reasoning" && p.text.trim());
  if (filter === "tools") return message.parts.some((p) => p.type === "tool");
  if (filter === "errors")
    return message.parts.some(
      (p) => p.type === "tool" && traceTool(p).needsAttention,
    );
  if (filter === "writes")
    return message.parts.some((p) => {
      if (p.type !== "tool") return false;
      const cat = toolPresentation(
        displayToolAction(p.toolName, p.input),
      ).category;
      return cat === "write" || cat === "photo";
    });
  return true;
}

/**
 * The run agent's conversation rendered as an aligned, icon-rich trace:
 * true-scale tool timing overview above the trace (in console mode), real
 * relative offsets, readable reasoning beats, full inline EntityRefLink pills
 * without truncation loss, aligned durations/metadata, and raw payloads behind
 * expandable disclosures.
 */
export function AgentTranscript({
  tracing,
  runId,
  messages,
  settlements,
  live,
  generating = false,
  retry,
  staleHeartbeat = false,
  now,
  runStartedAtMs,
  onRevealAll,
  contained = false,
  density = "reading",
  hideHeader = false,
  showTracing = false,
  filter = "all",
  highlightedEntityIds,
  messageJump,
  onHoverEntityIds,
  onInspectPart,
}: {
  runId?: string;
  messages: readonly AgentConversationMessage[];
  settlements: readonly AgentConversationSettlement[];
  live: boolean;
  generating?: boolean;
  tracing?: AgentConversation["tracing"];
  retry?: AgentConversation["retry"];
  staleHeartbeat?: boolean;
  now?: number;
  /** Real Run start timestamp (epoch ms) used as the `0s` origin for offsets and tool timing. */
  runStartedAtMs?: number;
  /** Called when a timeline jump targets an event hidden by the active filter. */
  onRevealAll?: () => void;
  /** When true, constrains height and scrolls internally (Telemetry Deck). */
  contained?: boolean;
  /** `dense` tightens row padding for the Telemetry trace view. */
  density?: "reading" | "dense";
  hideHeader?: boolean;
  /** Show the Cloudflare traces disclosure (Telemetry only, never live member trace). */
  showTracing?: boolean;
  filter?: TraceFilter;
  highlightedEntityIds?: ReadonlySet<string>;
  /** Each marker selection requests a jump, even for the same message. */
  messageJump?: { id: string } | null;
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void;
  onInspectPart?: (target: AgentTranscriptInspection) => void;
}) {
  const prefix = useRunAnchorPrefix();
  const paneRef = useRef<HTMLDivElement>(null);
  const headerAboveRef = useRef<HTMLDivElement>(null);
  const prevHeaderHeightRef = useRef<number | null>(null);
  const [pinned, setPinned] = useState(true);
  const [localNow, setLocalNow] = useState(() => Date.now());
  const [pendingJumpToolId, setPendingJumpToolId] = useState<string | null>(
    null,
  );
  const [jumpedToolId, setJumpedToolId] = useState<string | null>(null);
  const effectiveNow = now ?? localNow;
  const renderToolTimeline = !contained && density === "reading";

  // Tick once per second only when live without an external clock.
  const needsLocalClock = now === undefined && live && !staleHeartbeat;
  useEffect(() => {
    if (!needsLocalClock) return;
    setLocalNow(Date.now());
    const id = setInterval(() => setLocalNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [needsLocalClock]);

  const timelineOriginMs = useMemo(
    () => resolveTimelineOriginMs(messages, runStartedAtMs),
    [messages, runStartedAtMs],
  );

  const lastMessage = messages.at(-1);
  const tailKey = `${messages.length}:${lastMessage?.parts.length ?? 0}:${
    lastMessage?.parts
      .map((part) =>
        part.type === "tool"
          ? part.state
          : part.type === "file"
            ? ""
            : part.text.length,
      )
      .join() ?? ""
  }`;

  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (!contained || !pane || !live || !pinned) return;
    pane.scrollTop = pane.scrollHeight;
  }, [tailKey, contained, live, pinned]);

  // Preserve reading position in non-contained console mode when chrome above
  // the trace (tool timeline, retry banner, header) appears, wraps, or clears.
  useLayoutEffect(() => {
    if (contained) {
      prevHeaderHeightRef.current = null;
      return;
    }
    const header = headerAboveRef.current;
    const pane = paneRef.current;
    if (!header || !pane) return;
    const nextHeight = header.getBoundingClientRect().height;
    const prevHeight = prevHeaderHeightRef.current;
    prevHeaderHeightRef.current = nextHeight;
    if (prevHeight === null) return;
    const delta = nextHeight - prevHeight;
    if (
      Math.abs(delta) > 0.5 &&
      typeof window !== "undefined" &&
      typeof window.scrollBy === "function" &&
      window.scrollY > 40 &&
      pane.getBoundingClientRect().top < 100
    ) {
      window.scrollBy(0, delta);
    }
  }, [contained, messages, live, retry, renderToolTimeline, hideHeader]);

  useEffect(() => {
    if (!messageJump) return;
    const node = document.getElementById(
      prefix + traceMessageEventId(messageJump.id),
    );
    if (node && typeof node.scrollIntoView === "function") {
      if (contained) setPinned(false);
      node.focus({ preventScroll: true });
      node.scrollIntoView({
        behavior: prefersReducedMotion() ? "instant" : "smooth",
        block: "nearest",
      });
    }
  }, [messageJump, contained, prefix]);

  const triggerToolJump = (toolCallId: string) => {
    const target = findToolPart(messages, toolCallId);
    if (target && !toolPartMatchesFilter(target, filter, live)) {
      onRevealAll?.();
    }
    if (contained) setPinned(false);
    setJumpedToolId(toolCallId);
    setPendingJumpToolId(toolCallId);
  };

  const placed = useMemo(
    () => placeSettlements(messages, settlements),
    [messages, settlements],
  );

  const visibleMessages = useMemo(
    () => messages.filter((m) => messageMatchesFilter(m, filter)),
    [messages, filter],
  );

  useEffect(() => {
    if (!pendingJumpToolId) return;
    const node = document.getElementById(
      prefix + traceToolEventId(pendingJumpToolId),
    );
    if (node) {
      if (typeof node.scrollIntoView === "function") {
        node.scrollIntoView({
          behavior: prefersReducedMotion() ? "instant" : "smooth",
          block: contained ? "nearest" : "start",
        });
      }
      if (typeof node.focus === "function") {
        node.focus({ preventScroll: true });
      }
      setPendingJumpToolId(null);
      return;
    }
    const target = findToolPart(messages, pendingJumpToolId);
    if (!target || (filter !== "all" && !onRevealAll)) {
      setPendingJumpToolId(null);
    }
  }, [
    prefix,
    pendingJumpToolId,
    filter,
    visibleMessages,
    contained,
    messages,
    onRevealAll,
  ]);

  const backoff = live && retry && retry.at > retry.from ? retry : undefined;
  if (
    !(showTracing && tracing) &&
    !backoff &&
    messages.length === 0 &&
    settlements.length === 0
  )
    return <StatusText>No agent messages have been recorded yet.</StatusText>;

  const activityText = live
    ? staleHeartbeat
      ? "Waiting for heartbeat"
      : currentActivity(lastMessage)
    : "History";

  const handleSelectTimelineEvent = (span: ToolTimelineSpan) => {
    triggerToolJump(span.toolCallId);
  };

  return (
    <TranscriptRun.Provider value={runId}>
      <PendingToolJump.Provider value={pendingJumpToolId}>
        <div className="relative min-w-0">
          {showTracing && (tracing || runId) && (
            <RunTracing
              runId={runId}
              tracing={tracing ?? { agents: [], workers: [] }}
            />
          )}
          <div ref={headerAboveRef} className="grid min-w-0 gap-2">
            {renderToolTimeline ? (
              <AgentToolTimeline
                messages={messages}
                runStartedAtMs={runStartedAtMs}
                live={live}
                now={effectiveNow}
                activeToolCallId={jumpedToolId}
                onSelectEvent={handleSelectTimelineEvent}
                className="pb-1"
              />
            ) : null}
            {backoff ? (
              <output className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                {effectiveNow < backoff.at ? (
                  <>
                    <progress
                      aria-label="Model retry delay"
                      max={backoff.at - backoff.from}
                      value={Math.max(0, effectiveNow - backoff.from)}
                    />
                    Model retry in{" "}
                    {Math.ceil((backoff.at - effectiveNow) / 1000)}s
                  </>
                ) : staleHeartbeat ? (
                  "Retry due · Waiting for heartbeat"
                ) : (
                  "Retry due · Waiting for Pi"
                )}
              </output>
            ) : !hideHeader ? (
              <div className="flex items-center justify-between gap-2 pb-1 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">Agent trace</span>
                <output className="flex min-w-0 items-center gap-1.5">
                  {live && !staleHeartbeat ? (
                    <Spinner aria-hidden="true" />
                  ) : null}
                  <span
                    className={cn(
                      "truncate",
                      live &&
                        generating &&
                        !staleHeartbeat &&
                        "thinking-shimmer",
                    )}
                  >
                    {activityText}
                  </span>
                </output>
              </div>
            ) : null}
          </div>
          <div
            ref={paneRef}
            className={cn(
              "@container/trace min-w-0 border-t border-border py-1",
              contained && "max-h-[70vh] overflow-auto border-b",
            )}
            aria-label="Agent conversation transcript"
            onScroll={
              contained
                ? (event) => {
                    const pane = event.currentTarget;
                    setPinned(
                      pane.scrollHeight - pane.scrollTop - pane.clientHeight <=
                        BOTTOM_SLACK_PX,
                    );
                  }
                : undefined
            }
          >
            {visibleMessages.length === 0 ? (
              backoff ? null : (
                <StatusText className="py-3">
                  No trace entries match this filter.
                </StatusText>
              )
            ) : (
              visibleMessages.map((message, idx) => {
                const isLatestAssistant =
                  idx === visibleMessages.length - 1 &&
                  message.role === "assistant";
                return (
                  <TranscriptMessage
                    key={message.id}
                    message={message}
                    live={live}
                    isActivelyGenerating={
                      live &&
                      !backoff &&
                      isLatestAssistant &&
                      (generating || message.id === "live")
                    }
                    staleHeartbeat={staleHeartbeat}
                    now={effectiveNow}
                    originMs={timelineOriginMs}
                    filter={filter}
                    settlementsAfter={placed.afterTool}
                    highlightedEntityIds={highlightedEntityIds}
                    isFocused={messageJump?.id === message.id}
                    jumpedToolId={jumpedToolId}
                    onHoverEntityIds={onHoverEntityIds}
                    onInspectPart={onInspectPart}
                  />
                );
              })
            )}
            {placed.trailing.length ? (
              <Trace className="py-1">
                {placed.trailing.map((settlement) => (
                  <SettlementLine
                    key={settlement.operationId}
                    settlement={settlement}
                  />
                ))}
              </Trace>
            ) : null}
          </div>
          {contained && live && !pinned ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="absolute right-3 bottom-3"
              onClick={() => {
                const pane = paneRef.current;
                if (pane) pane.scrollTop = pane.scrollHeight;
                setPinned(true);
              }}
            >
              <MoveDownIcon aria-hidden="true" />
              Jump to latest
            </Button>
          ) : null}
        </div>
      </PendingToolJump.Provider>
    </TranscriptRun.Provider>
  );
}

function currentActivity(message: AgentConversationMessage | undefined) {
  const part = message?.parts.at(-1);
  if (part?.type === "tool" && part.state === "input-available") {
    const actionName = displayToolAction(part.toolName, part.input);
    const presentation = toolPresentation(actionName);
    return presentation.activeVerb !== actionName
      ? presentation.activeVerb
      : actionName;
  }
  if (part?.type === "reasoning") return "Thinking";
  if (part?.type === "text" && message?.role === "assistant") return "Writing";
  return "Working";
}

/**
 * Places each settlement directly after its tool call. Uses the server-bound
 * `toolCallId` in O(1) when present; falls back to string scan only for older
 * retained snapshots.
 */
function placeSettlements(
  messages: readonly AgentConversationMessage[],
  settlements: readonly AgentConversationSettlement[],
) {
  const afterTool = new Map<string, AgentConversationSettlement[]>();
  const trailing: AgentConversationSettlement[] = [];
  if (settlements.length === 0) return { afterTool, trailing };

  const unresolved: AgentConversationSettlement[] = [];
  for (const settlement of settlements) {
    if (settlement.toolCallId) {
      const existing = afterTool.get(settlement.toolCallId);
      if (existing) existing.push(settlement);
      else afterTool.set(settlement.toolCallId, [settlement]);
    } else {
      unresolved.push(settlement);
    }
  }

  if (unresolved.length > 0) {
    const tools = messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "tool"
          ? [
              {
                id: part.toolCallId,
                text: `${JSON.stringify(part.input)}${JSON.stringify(part.output ?? null)}`,
              },
            ]
          : [],
      ),
    );
    for (const settlement of unresolved) {
      const tool = tools
        .filter(({ text }) => text.includes(settlement.operationId))
        .at(-1);
      if (!tool) {
        trailing.push(settlement);
        continue;
      }
      const existing = afterTool.get(tool.id);
      if (existing) existing.push(settlement);
      else afterTool.set(tool.id, [settlement]);
    }
  }
  return { afterTool, trailing };
}

function collectMessageEntityIds(
  message: AgentConversationMessage,
): Set<string> {
  const ids = new Set<string>();
  for (const part of message.parts) {
    if (part.type === "tool") {
      for (const ref of refsOfToolPart(part)) ids.add(ref.id);
    }
  }
  return ids;
}

function setsOverlap(
  a: ReadonlySet<string>,
  b: ReadonlySet<string> | undefined,
): boolean {
  if (!b || b.size === 0 || a.size === 0) return false;
  for (const item of a) if (b.has(item)) return true;
  return false;
}

function OffsetCell({
  offset,
}: {
  offset: { text: string; iso: string } | null;
}) {
  if (!offset) {
    return <span aria-hidden="true" className="font-mono text-2xs" />;
  }
  return (
    <time
      dateTime={offset.iso}
      title={offset.iso}
      className="font-mono text-2xs text-muted-foreground tabular-nums"
    >
      {offset.text}
    </time>
  );
}

function DurationCell({
  duration,
  title,
}: {
  duration: string | null;
  title?: string;
}) {
  return (
    <span
      title={title}
      className="text-right font-mono text-2xs text-muted-foreground tabular-nums"
    >
      {duration ?? ""}
    </span>
  );
}

function TranscriptMessage({
  message,
  live,
  isActivelyGenerating,
  staleHeartbeat,
  now,
  originMs,
  filter,
  settlementsAfter,
  highlightedEntityIds,
  isFocused,
  jumpedToolId,
  onHoverEntityIds,
  onInspectPart,
}: {
  message: AgentConversationMessage;
  live: boolean;
  isActivelyGenerating: boolean;
  staleHeartbeat: boolean;
  now: number;
  originMs: number | null;
  filter: TraceFilter;
  settlementsAfter: ReadonlyMap<string, AgentConversationSettlement[]>;
  highlightedEntityIds?: ReadonlySet<string>;
  isFocused?: boolean;
  jumpedToolId?: string | null;
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void;
  onInspectPart?: (target: AgentTranscriptInspection) => void;
}) {
  const prefix = useRunAnchorPrefix();
  const messageEntityIds = useMemo(
    () => collectMessageEntityIds(message),
    [message],
  );
  const segments = useMemo(
    () =>
      message.role === "assistant"
        ? segmentMessageParts(message, settlementsAfter)
        : [],
    [message, settlementsAfter],
  );

  if (message.role === "signal") {
    return (
      <SignalLine
        message={message}
        originMs={originMs}
        onInspect={
          onInspectPart
            ? () => onInspectPart({ kind: "signal", message })
            : undefined
        }
      />
    );
  }

  const member = message.role === "user";
  const isCrossHighlighted =
    isFocused || setsOverlap(messageEntityIds, highlightedEntityIds);
  const messageOffset = offsetFromOrigin(message.createdAt, originMs);

  return (
    <article
      id={prefix + traceMessageEventId(message.id)}
      tabIndex={-1}
      data-highlighted={isCrossHighlighted ? "true" : undefined}
      className={cn(
        "scroll-mt-40",
        member
          ? "my-2 ml-auto w-fit max-w-[90%] min-w-0 rounded-well border border-border bg-well px-3 py-2"
          : "min-w-0 border-b border-border/60 py-2 last:border-b-0",
        !member &&
          isCrossHighlighted &&
          "bg-row-selected/50 -mx-2 rounded-well px-2",
      )}
      aria-label={`${message.purpose} · ${message.display}`}
    >
      <div
        className={cn(member ? "grid min-w-0 gap-1" : "grid min-w-0 gap-1.5")}
        onMouseEnter={
          onHoverEntityIds && messageEntityIds.size > 0
            ? () => onHoverEntityIds(messageEntityIds)
            : undefined
        }
        onMouseLeave={
          onHoverEntityIds && messageEntityIds.size > 0
            ? () => onHoverEntityIds(new Set())
            : undefined
        }
      >
        {member ? (
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <PersonIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="font-medium text-foreground">
              {message.purpose}
            </span>
            {messageOffset ? (
              <time
                dateTime={messageOffset.iso}
                title={messageOffset.iso}
                className="font-mono text-2xs tabular-nums"
              >
                {messageOffset.text}
              </time>
            ) : null}
            <span className="font-mono text-2xs tabular-nums">
              {message.display}
            </span>
          </p>
        ) : null}
        <Trace className="gap-1.5">
          {member
            ? message.parts.map((part, index) =>
                part.type === "tool" || part.type === "reasoning" ? null : (
                  // oxlint-disable-next-line react/no-array-index-key
                  <MessagePart key={`${message.id}:${index}`} part={part} />
                ),
              )
            : segments.map((segment, segIndex) => {
                if (segment.kind === "group") {
                  if (filter === "thinking" || filter === "errors") return null;
                  if (filter === "writes") return null;
                  return (
                    <GroupedToolBeat
                      key={segment.key}
                      segment={segment}
                      messageId={message.id}
                      live={live}
                      now={now}
                      originMs={originMs}
                      highlightedEntityIds={highlightedEntityIds}
                      jumpedToolId={jumpedToolId}
                      onInspectPart={onInspectPart}
                    />
                  );
                }
                const { part } = segment;
                if (part.type === "reasoning") {
                  if (filter !== "all" && filter !== "thinking") return null;
                  const isStreamingReasoning =
                    isActivelyGenerating && segIndex === segments.length - 1;
                  return (
                    <ReasoningBeat
                      key={segment.key}
                      part={part}
                      streaming={isStreamingReasoning}
                      staleHeartbeat={staleHeartbeat}
                      now={now}
                      originMs={originMs}
                      onInspect={
                        onInspectPart
                          ? () =>
                              onInspectPart({
                                kind: "reasoning",
                                messageId: message.id,
                                part,
                              })
                          : undefined
                      }
                    />
                  );
                }
                if (part.type !== "tool") {
                  if (filter !== "all") return null;
                  return (
                    <div key={segment.key} className={TRACE_ROW_GRID}>
                      <OffsetCell
                        offset={segIndex === 0 ? messageOffset : null}
                      />
                      <div className="min-w-0 [overflow-wrap:anywhere]">
                        <MessagePart part={part} />
                      </div>
                      <DurationCell duration={null} />
                    </div>
                  );
                }
                if (!toolPartMatchesFilter(part, filter, live)) return null;
                return (
                  <Fragment key={part.toolCallId}>
                    <ToolStep
                      part={part}
                      messageId={message.id}
                      live={live}
                      now={now}
                      originMs={originMs}
                      highlightedEntityIds={highlightedEntityIds}
                      isJumped={jumpedToolId === part.toolCallId}
                      onInspectPart={onInspectPart}
                    />
                    {settlementsAfter
                      .get(part.toolCallId)
                      ?.map((settlement) => (
                        <SettlementLine
                          key={settlement.operationId}
                          settlement={settlement}
                        />
                      ))}
                  </Fragment>
                );
              })}
        </Trace>
        {member ? null : <TurnMetadata message={message} />}
      </div>
    </article>
  );
}

function ReasoningBeat({
  part,
  streaming,
  staleHeartbeat,
  now,
  originMs,
  onInspect,
}: {
  part: ReasoningPart;
  streaming: boolean;
  staleHeartbeat: boolean;
  now: number;
  originMs: number | null;
  onInspect?: () => void;
}) {
  const trimmed = part.text.trim();
  if (!trimmed) return null;

  const lines = trimmed.split("\n");
  const firstLine = stripMarkdownInline(lines[0] ?? trimmed);
  const startedMs = parseTimestampMs(part.startedAt);
  const liveElapsedMs =
    streaming && startedMs !== null ? Math.max(0, now - startedMs) : null;
  const offset = offsetFromOrigin(part.startedAt, originMs);

  const label = streaming
    ? staleHeartbeat
      ? "Thinking (heartbeat stale)"
      : liveElapsedMs !== null
        ? `Thinking ${formatLiveTimer(liveElapsedMs)}`
        : "Thinking…"
    : "Thought";

  const durationText = streaming
    ? liveElapsedMs !== null
      ? formatDuration(liveElapsedMs)
      : "—"
    : part.durationMs !== undefined && part.durationMs > 0
      ? formatDuration(part.durationMs)
      : "—";

  const inlineReadable =
    !streaming &&
    trimmed.length <= INLINE_REASONING_MAX_CHARS &&
    lines.length <= 2 &&
    !trimmed.includes("\n\n");

  if (inlineReadable) {
    return (
      <div className={TRACE_ROW_GRID} data-trace-entry="reasoning">
        <OffsetCell offset={offset} />
        <div className="flex min-w-0 items-start gap-1.5 [overflow-wrap:anywhere]">
          <TraceIcon className="mt-0.5 text-muted-foreground">
            <ThinkingIcon />
          </TraceIcon>
          <MarkdownText className="min-w-0 flex-1 font-sans text-xs/5 text-foreground-secondary">
            {trimmed}
          </MarkdownText>
          {onInspect ? (
            <button
              type="button"
              onClick={onInspect}
              className="ml-auto shrink-0 rounded-chip px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-well hover:text-foreground"
            >
              Inspect
            </button>
          ) : null}
        </div>
        <DurationCell duration={durationText} />
      </div>
    );
  }

  // Keep streaming thoughts open; collapse long multi-line thoughts with an
  // untruncated wrapped lead line so readers never lose context before expanding.
  return (
    <div className={TRACE_ROW_GRID} data-trace-entry="reasoning">
      <OffsetCell offset={offset} />
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <TraceCollapsible defaultOpen={streaming}>
          <div className="flex min-w-0 items-start gap-1.5">
            <TraceCollapsibleTrigger className="min-w-0 flex-1">
              <TraceLine
                status={streaming ? "running" : undefined}
                className="w-full items-start px-0.5 py-0"
              >
                <TraceIcon className="mt-0.5">
                  <ThinkingIcon />
                </TraceIcon>
                <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                  <TraceTitle
                    className={cn(
                      "shrink-0 font-sans text-xs font-medium whitespace-normal",
                      streaming && !staleHeartbeat
                        ? "thinking-shimmer"
                        : "text-foreground-secondary",
                    )}
                  >
                    {label}
                  </TraceTitle>
                  {!streaming ? (
                    <span className="min-w-0 font-sans text-xs/5 [overflow-wrap:anywhere] whitespace-normal text-muted-foreground">
                      {firstLine}
                    </span>
                  ) : null}
                </span>
              </TraceLine>
            </TraceCollapsibleTrigger>
            {onInspect ? (
              <button
                type="button"
                onClick={onInspect}
                className="ml-auto shrink-0 rounded-chip px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-well hover:text-foreground"
              >
                Inspect
              </button>
            ) : null}
          </div>
          <TraceCollapsibleContent className="border-l border-border/80 pl-3">
            <MarkdownText className="font-sans text-xs/5 [overflow-wrap:anywhere] text-foreground-secondary">
              {part.text}
            </MarkdownText>
          </TraceCollapsibleContent>
        </TraceCollapsible>
      </div>
      <DurationCell duration={durationText} />
    </div>
  );
}

function MessagePart({
  part,
}: {
  part: Exclude<AgentConversationPart, { type: "tool" | "reasoning" }>;
}) {
  if (part.type === "text") {
    if (!part.text.trim()) return null;
    return (
      <MarkdownText className="py-0.5 text-sm/relaxed [overflow-wrap:anywhere] text-foreground">
        {part.text}
      </MarkdownText>
    );
  }
  return (
    <TraceLine>
      <TraceIcon>
        <AttachmentIcon />
      </TraceIcon>
      <TraceTitle className="overflow-visible wrap-anywhere text-clip whitespace-normal">
        {part.filename ?? "Agent attachment"}
      </TraceTitle>
      <TraceDescription>{part.mediaType}</TraceDescription>
    </TraceLine>
  );
}

function CategoryIcon({ category }: { category: ToolCategory }) {
  switch (category) {
    case "search":
      return <SearchIcon className="text-positive" />;
    case "read":
      return <DocumentIcon className="text-positive" />;
    case "write":
      return <EditIcon className="text-warning-ink" />;
    case "browser":
      return <WebIcon className="text-info" />;
    case "photo":
      return <PhotosIcon className="text-warning-ink" />;
    case "code":
      return <TerminalIcon className="text-positive" />;
    case "control":
      return <ActivityIcon className="text-positive" />;
    default:
      return <ToolsIcon />;
  }
}

function InlineEntityRefs({
  refs,
}: {
  refs: readonly AgentConversationEntityRef[];
}) {
  const routable = refs.flatMap((ref) => {
    const parsed = parseShortcode(ref.id);
    if (!parsed || !isBrowserRoutedEntity(parsed.type)) return [];
    return [{ entity: parsed.type, id: parsed.shortcode, label: ref.label }];
  });
  if (routable.length === 0) return null;
  return (
    <RecordPillHost host="mixed">
      <div className="flex min-w-0 flex-wrap items-center gap-1 pt-0.5 [&_[data-entity-pill]]:max-w-full [&_[data-record-pill-name]]:[overflow-wrap:anywhere] [&_[data-record-pill-name]]:whitespace-normal">
        {routable.map((ref) => (
          <EntityRefLink
            key={ref.id}
            entity={ref.entity}
            id={ref.id}
            name={ref.label}
          />
        ))}
      </div>
    </RecordPillHost>
  );
}

function GroupedToolBeat({
  segment,
  messageId,
  live,
  now,
  originMs,
  highlightedEntityIds,
  jumpedToolId,
  onInspectPart,
}: {
  segment: GroupedToolSegment;
  messageId: string;
  live: boolean;
  now: number;
  originMs: number | null;
  highlightedEntityIds?: ReadonlySet<string>;
  jumpedToolId?: string | null;
  onInspectPart?: (target: AgentTranscriptInspection) => void;
}) {
  const pending = useContext(PendingToolJump);
  const containsJumped =
    pending != null &&
    segment.parts.some((part) => part.toolCallId === pending);
  const [open, setOpen] = useState(containsJumped);

  useEffect(() => {
    if (containsJumped) setOpen(true);
  }, [containsJumped]);

  const highlighted = segment.refs.some((ref) =>
    highlightedEntityIds?.has(ref.id),
  );
  const offset = offsetFromOrigin(segment.startedAt, originMs);
  const durationText =
    segment.totalDurationMs !== null
      ? formatDuration(segment.totalDurationMs)
      : "—";

  return (
    <div className="grid min-w-0 gap-1" data-trace-entry="group">
      <TraceCollapsible open={open || containsJumped} onOpenChange={setOpen}>
        <div className={TRACE_ROW_GRID}>
          <OffsetCell offset={offset} />
          <div className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
            <TraceCollapsibleTrigger className="min-w-0">
              <TraceLine
                highlighted={highlighted}
                className="w-full items-start px-0.5 py-0"
              >
                <TraceIcon className="mt-0.5">
                  <CategoryIcon category={segment.category} />
                </TraceIcon>
                <TraceTitle className="overflow-visible font-medium wrap-anywhere text-clip whitespace-normal text-foreground">
                  {segment.verb}{" "}
                  {countLabel(segment.parts.length, segment.groupUnit)}
                </TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <InlineEntityRefs refs={segment.refs} />
          </div>
          <DurationCell duration={durationText} />
        </div>
        <TraceCollapsibleContent className="ml-0 border-l-0 pl-0">
          <div className="grid min-w-0 gap-1.5 border-l border-border/70 pl-2">
            {segment.parts.map((part) => (
              <ToolStep
                key={part.toolCallId}
                part={part}
                messageId={messageId}
                live={live}
                now={now}
                originMs={originMs}
                highlightedEntityIds={highlightedEntityIds}
                isJumped={jumpedToolId === part.toolCallId}
                onInspectPart={onInspectPart}
              />
            ))}
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </div>
  );
}

// Pi saves argument previews and call outcomes, not each nested response.
// Preserve the original payload even when an older detail format is unknown.
const codeDetails = z.object({
  details: z.object({
    calls: z.array(
      z.object({
        id: z.union([z.number(), z.string()]),
        name: z.string(),
        detailRef: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        ...mcpSpan.partial().shape,
        detailMissing: z.string().optional(),
        args: z.string().optional(),
        status: z.string(),
        durationMs: z.number().optional(),
        error: z.string().optional(),
      }),
    ),
  }),
});

function ToolStep({
  part,
  messageId,
  live,
  now,
  originMs,
  highlightedEntityIds,
  isJumped = false,
  onInspectPart,
}: {
  part: ToolPart;
  messageId: string;
  live: boolean;
  now: number;
  originMs: number | null;
  highlightedEntityIds?: ReadonlySet<string>;
  isJumped?: boolean;
  onInspectPart?: (target: AgentTranscriptInspection) => void;
}) {
  const prefix = useRunAnchorPrefix();
  const [showRaw, setShowRaw] = useState(false);
  const { call, presentation, failed, pending, renderer, attention, headline } =
    traceTool(part, live);
  const refs = useMemo(() => refsOfToolPart(part), [part]);
  const highlighted =
    isJumped || refs.some((ref) => highlightedEntityIds?.has(ref.id));
  const rendered = renderer?.render?.(call);
  const nested =
    call.name === "codemode"
      ? codeDetails.safeParse(part.output).data?.details.calls
      : undefined;
  const timing = nested && mcpReadTiming(nested);
  const summary = nested
    ? `${nested.length} nested ${nested.length === 1 ? "call" : "calls"}`
    : toolSummary(call);
  const showRawToolName = headline !== call.name;
  const offset = offsetFromOrigin(part.startedAt, originMs);
  const startedMs = parseTimestampMs(part.startedAt);
  const liveDurationMs =
    pending && live && startedMs !== null ? Math.max(0, now - startedMs) : null;
  const durationText =
    part.durationMs !== undefined
      ? formatDuration(part.durationMs)
      : liveDurationMs !== null
        ? formatDuration(liveDurationMs)
        : "—";

  return (
    <div
      id={prefix + traceToolEventId(part.toolCallId)}
      tabIndex={-1}
      data-trace-entry="tool"
      data-tool-call-id={part.toolCallId}
      data-jumped={isJumped ? "true" : undefined}
      className={cn(
        "scroll-mt-40 rounded-well transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
        isJumped &&
          "bg-row-selected/75 -mx-1.5 px-1.5 py-0.5 ring-1 ring-link/30",
      )}
    >
      <TraceCollapsible defaultOpen={failed || !!attention}>
        <div className={TRACE_ROW_GRID}>
          <OffsetCell offset={offset} />
          <div className="grid min-w-0 gap-1 [overflow-wrap:anywhere]">
            <div className="flex min-w-0 items-start gap-1.5">
              <TraceCollapsibleTrigger className="min-w-0 flex-1">
                <TraceLine
                  highlighted={highlighted && !isJumped}
                  status={
                    failed
                      ? "error"
                      : pending
                        ? live
                          ? "running"
                          : "pending"
                        : undefined
                  }
                  className="w-full items-start px-0.5 py-0"
                >
                  <TraceIcon className="mt-0.5">
                    {failed ? (
                      <CloseIcon />
                    ) : attention ? (
                      <WarningIcon className="text-warning-ink" />
                    ) : pending && live ? (
                      <Spinner size="sm" aria-label="Running" />
                    ) : (
                      <CategoryIcon category={presentation.category} />
                    )}
                  </TraceIcon>
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                    <TraceTitle className="overflow-visible font-medium wrap-anywhere text-clip whitespace-normal text-foreground">
                      {headline}
                    </TraceTitle>
                    {summary ? (
                      <TraceTitle className="overflow-visible text-xs wrap-anywhere text-clip whitespace-normal text-muted-foreground">
                        {summary}
                      </TraceTitle>
                    ) : null}
                  </span>
                </TraceLine>
              </TraceCollapsibleTrigger>
              {onInspectPart ? (
                <button
                  type="button"
                  onClick={() =>
                    onInspectPart({
                      kind: "tool",
                      messageId,
                      part,
                      actionName: call.name,
                    })
                  }
                  className="ml-auto shrink-0 rounded-chip px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-well hover:text-foreground"
                >
                  Inspect
                </button>
              ) : null}
            </div>
            <InlineEntityRefs refs={refs} />
          </div>
          <DurationCell duration={durationText} />
        </div>
        <TraceCollapsibleContent className="ml-0 border-l-0 pl-0">
          <div className={TRACE_ROW_GRID}>
            <span aria-hidden="true" />
            <div className="grid min-w-0 gap-1.5 border-l border-border pl-3 [overflow-wrap:anywhere]">
              {showRawToolName ? (
                <p className="font-mono text-2xs [overflow-wrap:anywhere] text-muted-foreground">
                  {call.name}
                </p>
              ) : null}
              {failed ? (
                <CodeBlock className="border-destructive/30 text-destructive">
                  <CodeBlockHeader label="Error" value={part.errorText ?? ""} />
                  <CodeBlockContent>
                    {part.errorText ?? "No error text"}
                  </CodeBlockContent>
                </CodeBlock>
              ) : null}
              {timing ? (
                <TraceLine>
                  <TraceTitle>
                    MCP reads{timing.concurrent ? " · overlapping" : ""}
                  </TraceTitle>
                  <TraceDescription>
                    {formatDuration(timing.busyMs)} active
                  </TraceDescription>
                </TraceLine>
              ) : null}
              {nested?.map((row) => {
                let input: unknown;
                try {
                  input = JSON.parse(row.args ?? "null");
                } catch {
                  // SILENT: A truncated preview is shown verbatim below.
                }
                const nestedAction = displayToolAction(row.name, input);
                const nestedPres = toolPresentation(nestedAction);
                return (
                  <TraceCollapsible
                    key={row.id}
                    defaultOpen={row.status === "error"}
                  >
                    <TraceCollapsibleTrigger>
                      <TraceLine
                        status={row.status === "error" ? "error" : undefined}
                      >
                        <TraceIcon>
                          <CategoryIcon category={nestedPres.category} />
                        </TraceIcon>
                        <TraceTitle className="overflow-visible font-mono text-xs wrap-anywhere text-clip whitespace-normal text-foreground">
                          {nestedAction}
                        </TraceTitle>
                        <TraceDescription className="font-mono text-2xs">
                          {row.status}
                          {row.durationMs !== undefined
                            ? " · " + formatDuration(row.durationMs)
                            : ""}
                        </TraceDescription>
                      </TraceLine>
                    </TraceCollapsibleTrigger>
                    <TraceCollapsibleContent>
                      {row.detailRef ? (
                        <CallDetail reference={row.detailRef} />
                      ) : null}
                      {row.detailMissing ? (
                        <StatusText>
                          {row.detailMissing === "limit"
                            ? "Run detail storage limit reached (16 MiB)."
                            : "Full call details were unavailable."}
                        </StatusText>
                      ) : null}
                      {row.args && !row.detailRef ? (
                        <ToolPayload
                          label="Argument preview"
                          value={row.args}
                        />
                      ) : null}
                      {row.error ? (
                        <ToolPayload label="Call error" value={row.error} />
                      ) : null}
                    </TraceCollapsibleContent>
                  </TraceCollapsible>
                );
              })}
              {rendered ? (
                <>
                  {rendered}
                  <div className="pt-0.5">
                    <button
                      type="button"
                      onClick={() => setShowRaw((open) => !open)}
                      className="text-2xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      {showRaw ? "Hide payload" : "Payload (raw JSON)"}
                    </button>
                    {showRaw ? (
                      <div className="mt-1.5 grid gap-1.5">
                        <ToolPayloads part={part} />
                      </div>
                    ) : null}
                  </div>
                </>
              ) : (
                <ToolPayloads part={part} />
              )}
            </div>
            <span aria-hidden="true" />
          </div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </div>
  );
}

function CallDetail({ reference }: { reference: string }) {
  const runId = useContext(TranscriptRun);
  const detail = useQuery({
    queryKey: ["pi-call", runId, reference],
    enabled: Boolean(runId),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!runId) throw new Error("Missing Run");
      const response = await fetch(agentUrl(runId) + "/calls/" + reference, {
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      if (!response.ok) throw new Error("Unable to read call");
      return z
        .object({
          args: z.json(),
          result: z.json(),
          diagnostics: z.array(z.json()),
        })
        .parse(await response.json());
    },
  });
  if (detail.isError)
    return (
      <Button variant="outline" size="sm" onClick={() => void detail.refetch()}>
        Retry loading call details
      </Button>
    );
  if (!detail.data) return <StatusText>Loading call details…</StatusText>;
  return (
    <>
      <ToolPayload label="Arguments" value={detail.data.args} />
      <ToolPayload label="Result" value={detail.data.result} />
      {detail.data.diagnostics.length ? (
        <ToolPayload label="Diagnostics" value={detail.data.diagnostics} />
      ) : null}
    </>
  );
}

export function ToolPayloads({ part }: { part: ToolPart }) {
  return (
    <>
      <ToolPayload label="Arguments" value={part.input} />
      {part.state === "output-available" || part.output !== undefined ? (
        <ToolPayload
          label={part.state === "output-error" ? "Recorded details" : "Result"}
          value={part.output}
        />
      ) : null}
    </>
  );
}

function ToolPayload({
  label,
  value,
}: {
  label: string;
  value: ToolCall["output"];
}) {
  const text = formatToolValue(value);
  return (
    <CodeBlock>
      <CodeBlockHeader label={label} value={text} />
      <CodeBlockContent>{text}</CodeBlockContent>
    </CodeBlock>
  );
}

const SIGNAL_LABELS: Record<string, string> = {
  compaction: "Context compacted",
  "purchase-import.start_or_resume": "Run started",
  start_or_resume: "Run started",
  "purchase-import.resume": "Run resumed",
  "purchase-import.abort": "Run aborted",
  "purchase-import.user_prompt": "Member instruction",
  "purchase-repair.start": "Repair started",
  "purchase-repair.resume": "Repair resumed",
};

function stripMarkdownInline(text: string): string {
  return text
    .replace(/^#{1,6}\s+/u, "")
    .replace(/^[-*+]\s+/u, "")
    .replace(/\*\*(.+?)\*\*/gu, "$1")
    .replace(/__(.+?)__/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\*(.+?)\*/gu, "$1")
    .trim();
}

function signalLabel(type: string | undefined, purpose: string): string {
  const key = type ?? purpose;
  if (SIGNAL_LABELS[key]) return SIGNAL_LABELS[key];
  const tail = key.split(".").at(-1) ?? key;
  const words = tail.replaceAll(/[_-]+/gu, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "Signal";
}

function SignalLine({
  message,
  originMs,
  onInspect,
}: {
  message: AgentConversationMessage;
  originMs: number | null;
  onInspect?: () => void;
}) {
  const prefix = useRunAnchorPrefix();
  const signal = message.signal;
  const compaction = signal?.type === "compaction";
  const attributes = signal?.attributes
    ? Object.entries(signal.attributes)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n")
    : "";
  const detailText = [
    attributes,
    ...message.parts.flatMap((part) =>
      part.type === "text" && part.text ? [part.text] : [],
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
  const offset = offsetFromOrigin(message.createdAt, originMs);
  const titleText = signalLabel(signal?.type, message.purpose);
  const subline = message.display?.trim() || "";

  if (!detailText) {
    return (
      <div
        id={prefix + traceMessageEventId(message.id)}
        tabIndex={-1}
        data-trace-entry="signal"
        className={cn(
          TRACE_ROW_GRID,
          "scroll-mt-40 border-b border-border/50 py-1.5",
        )}
      >
        <OffsetCell offset={offset} />
        <div className="flex min-w-0 items-start gap-1.5 [overflow-wrap:anywhere]">
          <TraceLine
            className="w-full items-start px-0.5 py-0 text-xs"
            aria-label={`${message.purpose} signal`}
          >
            <TraceIcon className="mt-0.5">
              {compaction ? <CollapseIcon /> : <NotificationIcon />}
            </TraceIcon>
            <span className="grid min-w-0 flex-1 gap-0.5">
              <TraceTitle className="overflow-visible font-medium wrap-anywhere text-clip whitespace-normal text-foreground">
                {titleText}
              </TraceTitle>
              {subline ? (
                <span className="text-2xs [overflow-wrap:anywhere] text-muted-foreground">
                  {subline}
                </span>
              ) : null}
            </span>
          </TraceLine>
          {onInspect ? (
            <button
              type="button"
              onClick={onInspect}
              className="ml-auto shrink-0 rounded-chip px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-well hover:text-foreground"
            >
              Inspect
            </button>
          ) : null}
        </div>
        <DurationCell duration={null} />
      </div>
    );
  }
  return (
    <TraceCollapsible className="border-b border-border/50 py-1.5">
      <div
        id={prefix + traceMessageEventId(message.id)}
        tabIndex={-1}
        data-trace-entry="signal"
        className={cn(TRACE_ROW_GRID, "scroll-mt-40")}
      >
        <OffsetCell offset={offset} />
        <div className="flex min-w-0 items-start gap-1.5 [overflow-wrap:anywhere]">
          <TraceCollapsibleTrigger className="min-w-0 flex-1 px-0.5 py-0">
            <TraceLine
              className="w-full items-start px-0 py-0 text-xs"
              aria-label={`${message.purpose} signal`}
            >
              <TraceIcon className="mt-0.5">
                {compaction ? <CollapseIcon /> : <NotificationIcon />}
              </TraceIcon>
              <span className="grid min-w-0 flex-1 gap-0.5">
                <TraceTitle className="overflow-visible font-medium wrap-anywhere text-clip whitespace-normal text-foreground">
                  {titleText}
                </TraceTitle>
                {subline ? (
                  <span className="text-2xs [overflow-wrap:anywhere] text-muted-foreground">
                    {subline}
                  </span>
                ) : null}
              </span>
            </TraceLine>
          </TraceCollapsibleTrigger>
          {onInspect ? (
            <button
              type="button"
              onClick={onInspect}
              className="ml-auto shrink-0 rounded-chip px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-well hover:text-foreground"
            >
              Inspect
            </button>
          ) : null}
        </div>
        <DurationCell duration={null} />
      </div>
      <TraceCollapsibleContent className="ml-0 border-l-0 pl-0">
        <div className={TRACE_ROW_GRID}>
          <span aria-hidden="true" />
          <div className="min-w-0 border-l border-border pl-3">
            <CodeBlock>
              <CodeBlockHeader label="Signal details" value={detailText} />
              <CodeBlockContent>{detailText}</CodeBlockContent>
            </CodeBlock>
          </div>
          <span aria-hidden="true" />
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function SettlementLine({
  settlement,
}: {
  settlement: AgentConversationSettlement;
}) {
  const statusLabel = settlement.outcome === "done" ? "Saved" : "Not answered";
  return (
    <TraceCollapsible className="py-0.5">
      <div className={TRACE_ROW_GRID} data-trace-entry="settlement">
        <span aria-hidden="true" />
        <TraceCollapsibleTrigger className="min-w-0 px-0.5 py-0">
          <TraceLine
            status={settlement.outcome === "done" ? undefined : "error"}
            className="w-full items-start px-0 py-0"
          >
            <TraceIcon className="mt-0.5">
              <FlaggedIcon />
            </TraceIcon>
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 [overflow-wrap:anywhere]">
              <TraceTitle className="overflow-visible text-xs font-medium wrap-anywhere text-clip whitespace-normal text-foreground">
                {statusLabel}
              </TraceTitle>
              {settlement.reason ? (
                <TraceDescription className="min-w-0 shrink text-xs wrap-anywhere whitespace-normal">
                  {settlement.reason}
                </TraceDescription>
              ) : null}
            </span>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <DurationCell duration={null} />
      </div>
      <TraceCollapsibleContent className="ml-0 border-l-0 pl-0">
        <div className={TRACE_ROW_GRID}>
          <span aria-hidden="true" />
          <p className="min-w-0 border-l border-border pl-3 font-mono text-2xs break-all text-muted-foreground">
            Operation {settlement.operationId}
          </p>
          <span aria-hidden="true" />
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function TurnMetadata({ message }: { message: AgentConversationMessage }) {
  const usage = message.metadata?.usage;
  const model = message.metadata?.model;
  const costMicros = message.metadata?.costMicros;
  const contextWindow = message.metadata?.contextWindow;
  const totalIn = usage
    ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
    : 0;
  const cachePct =
    totalIn > 0 && usage?.cacheReadTokens
      ? Math.round((usage.cacheReadTokens / totalIn) * 100)
      : null;
  const ctxPct =
    contextWindow && totalIn > 0
      ? Math.min(100, Math.round((totalIn / contextWindow) * 100))
      : null;

  const facts = [
    model,
    usage ? `${formatCompactCount(usage.inputTokens, 1)} in` : null,
    usage ? `${formatCompactCount(usage.outputTokens, 1)} out` : null,
    cachePct ? `${cachePct}% cached` : null,
    costMicros ? machineryCostLabel(costMicros) : null,
    ctxPct ? `${ctxPct}% ctx` : null,
  ].filter(Boolean);

  if (facts.length === 0) return null;

  return (
    <div className={TRACE_ROW_GRID}>
      <span aria-hidden="true" />
      <p className="min-w-0 font-mono text-2xs [overflow-wrap:anywhere] text-muted-foreground tabular-nums">
        {facts.join(" · ")}
      </p>
      <span aria-hidden="true" />
    </div>
  );
}
