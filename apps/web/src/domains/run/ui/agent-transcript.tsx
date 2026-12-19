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
import { mcpReadTiming, mcpSpan } from "~/lib/mcp-read-timing";
import { formatCompactCount, formatCount } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { AttachmentIcon } from "~/ui/icons/attachment.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CodeIcon } from "~/ui/icons/code.gen";
import { CollapseIcon } from "~/ui/icons/collapse.gen";
import { DocumentIcon } from "~/ui/icons/document.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { FlaggedIcon } from "~/ui/icons/flagged.gen";
import { MoveDownIcon } from "~/ui/icons/move-down.gen";
import { NotificationIcon } from "~/ui/icons/notification.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { PhotosIcon } from "~/ui/icons/photos.gen";
import { SearchIcon } from "~/ui/icons/search.gen";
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
  toolRenderer,
  toolSummary,
  type ToolCall,
  type ToolCategory,
} from "./agent-tool-renderers";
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
const TranscriptRun = createContext<string | undefined>(undefined);
const BOTTOM_SLACK_PX = 24;

interface GroupedToolSegment {
  kind: "group";
  key: string;
  category: ToolCategory;
  verb: string;
  groupUnit: string;
  parts: ToolPart[];
  refs: AgentConversationEntityRef[];
  totalDurationMs: number | null;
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
  return fallbackToolRefs(call, 4);
}

function dedupeRefs(
  lists: readonly (readonly AgentConversationEntityRef[])[],
  limit = 4,
): AgentConversationEntityRef[] {
  const seen = new Set<string>();
  const out: AgentConversationEntityRef[] = [];
  for (const list of lists) {
    for (const ref of list) {
      if (out.length >= limit) return out;
      if (seen.has(ref.id)) continue;
      seen.add(ref.id);
      out.push(ref);
    }
  }
  return out;
}

/**
 * Groups consecutive successful read/search tool calls (without attached
 * settlements) into crisp single-line summary beats so transcripts read like
 * structured reasoning rather than raw RPC logs.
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
      const refs = dedupeRefs(buffer.map(refsOfToolPart), 4);
      const durations = buffer
        .map((p) => p.durationMs)
        .filter((d): d is number => d !== undefined);
      const totalDurationMs =
        durations.length > 0 ? durations.reduce((sum, d) => sum + d, 0) : null;
      segments.push({
        kind: "group",
        key: `group:${buffer[0]!.toolCallId}:${buffer.length}`,
        category: bufferCategory ?? "read",
        verb: bufferVerb,
        groupUnit: bufferUnit,
        parts: [...buffer],
        refs,
        totalDurationMs,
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
      (p) => p.type === "tool" && p.state === "output-error",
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
 * The run agent's conversation rendered with thinking-state beats:
 * shimmering live `Thinking 0:04` settling to `Thought for Ns`, hairline
 * reasoning rail, human-verb grouped tool steps with inline EntityRefLink
 * pills, and raw payloads demoted behind an expandable tab.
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
  contained = false,
  hideHeader = false,
  filter = "all",
  highlightedEntityIds,
  activeMessageId,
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
  /** When true, constrains height and scrolls internally (Telemetry Deck). */
  contained?: boolean;
  hideHeader?: boolean;
  filter?: TraceFilter;
  highlightedEntityIds?: ReadonlySet<string>;
  activeMessageId?: string | null;
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void;
  onInspectPart?: (target: AgentTranscriptInspection) => void;
}) {
  const paneRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const [localNow, setLocalNow] = useState(() => Date.now());
  const effectiveNow = now ?? localNow;

  // Tick once per second only when live without an external clock.
  const needsLocalClock = now === undefined && live && !staleHeartbeat;
  useEffect(() => {
    if (!needsLocalClock) return;
    setLocalNow(Date.now());
    const id = setInterval(() => setLocalNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [needsLocalClock]);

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

  useEffect(() => {
    if (!activeMessageId) return;
    const node = document.getElementById(`trace-msg-${activeMessageId}`);
    node?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
      block: "nearest",
    });
  }, [activeMessageId]);

  const placed = useMemo(
    () => placeSettlements(messages, settlements),
    [messages, settlements],
  );

  const visibleMessages = useMemo(
    () => messages.filter((m) => messageMatchesFilter(m, filter)),
    [messages, filter],
  );

  const backoff = live && retry && retry.at > retry.from ? retry : undefined;
  if (!tracing && !backoff && messages.length === 0 && settlements.length === 0)
    return <StatusText>No agent messages have been recorded yet.</StatusText>;

  const activityText = live
    ? staleHeartbeat
      ? "Waiting for heartbeat"
      : currentActivity(lastMessage)
    : "History";

  return (
    <TranscriptRun.Provider value={runId}>
      {(tracing || runId) && (
        <RunTracing
          runId={runId}
          tracing={tracing ?? { agents: [], workers: [] }}
        />
      )}
      <div className="relative min-w-0">
        {backoff ? (
          <output className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
            {effectiveNow < backoff.at ? (
              <>
                <progress
                  aria-label="Model retry delay"
                  max={backoff.at - backoff.from}
                  value={Math.max(0, effectiveNow - backoff.from)}
                />
                Model retry in {Math.ceil((backoff.at - effectiveNow) / 1000)}s
              </>
            ) : staleHeartbeat ? (
              "Retry due · Waiting for heartbeat"
            ) : (
              "Retry due · Waiting for Pi"
            )}
          </output>
        ) : !hideHeader ? (
          <div className="flex items-center justify-between gap-2 pb-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Agent trace</span>
            <output className="flex min-w-0 items-center gap-1.5">
              {live && !staleHeartbeat ? <Spinner aria-hidden="true" /> : null}
              <span
                className={cn(
                  "truncate",
                  live && generating && !staleHeartbeat && "thinking-shimmer",
                )}
              >
                {activityText}
              </span>
            </output>
          </div>
        ) : null}
        <div
          ref={paneRef}
          className={cn(
            "min-w-0 border-t border-border py-1",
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
                  filter={filter}
                  settlementsAfter={placed.afterTool}
                  highlightedEntityIds={highlightedEntityIds}
                  isFocused={activeMessageId === message.id}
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

function TranscriptMessage({
  message,
  live,
  isActivelyGenerating,
  staleHeartbeat,
  now,
  filter,
  settlementsAfter,
  highlightedEntityIds,
  isFocused,
  onHoverEntityIds,
  onInspectPart,
}: {
  message: AgentConversationMessage;
  live: boolean;
  isActivelyGenerating: boolean;
  staleHeartbeat: boolean;
  now: number;
  filter: TraceFilter;
  settlementsAfter: ReadonlyMap<string, AgentConversationSettlement[]>;
  highlightedEntityIds?: ReadonlySet<string>;
  isFocused?: boolean;
  onHoverEntityIds?: (ids: ReadonlySet<string>) => void;
  onInspectPart?: (target: AgentTranscriptInspection) => void;
}) {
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

  return (
    <article
      id={`trace-msg-${message.id}`}
      data-highlighted={isCrossHighlighted ? "true" : undefined}
      className={cn(
        member
          ? "my-2 ml-auto w-fit max-w-[90%] min-w-0 rounded-well border border-border bg-well px-3 py-2"
          : "min-w-0 border-b border-border/60 py-2.5 last:border-b-0",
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
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <PersonIcon aria-hidden="true" className="size-3.5" />
            <span className="font-medium text-foreground">
              {message.purpose}
            </span>
            <span className="font-mono text-2xs tabular-nums">
              {message.display}
            </span>
          </p>
        ) : null}
        <Trace className="gap-1">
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
                      highlightedEntityIds={highlightedEntityIds}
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
                  return <MessagePart key={segment.key} part={part} />;
                }
                if (filter === "thinking") return null;
                if (filter === "errors" && part.state !== "output-error")
                  return null;
                if (filter === "writes") {
                  const cat = toolPresentation(
                    displayToolAction(part.toolName, part.input),
                  ).category;
                  if (cat !== "write" && cat !== "photo") return null;
                }
                return (
                  <Fragment key={part.toolCallId}>
                    <ToolStep
                      part={part}
                      messageId={message.id}
                      live={live}
                      highlightedEntityIds={highlightedEntityIds}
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
  onInspect,
}: {
  part: ReasoningPart;
  streaming: boolean;
  staleHeartbeat: boolean;
  now: number;
  onInspect?: () => void;
}) {
  const trimmed = part.text.trim();
  if (!trimmed) return null;

  const firstLine = trimmed.split("\n")[0] ?? trimmed;
  const startedMs = part.startedAt ? Date.parse(part.startedAt) : null;
  const liveElapsedMs =
    streaming && startedMs !== null && Number.isFinite(startedMs)
      ? Math.max(0, now - startedMs)
      : null;

  const label = streaming
    ? staleHeartbeat
      ? "Thinking (heartbeat stale)"
      : liveElapsedMs !== null
        ? `Thinking ${formatLiveTimer(liveElapsedMs)}`
        : "Thinking…"
    : part.durationMs !== undefined && part.durationMs > 0
      ? `Thought for ${formatDuration(part.durationMs)}`
      : "Thought";

  // Keep streaming thoughts open; collapse settled multi-line thoughts with a
  // crisp single-line preview right on the hairline header.
  return (
    <TraceCollapsible defaultOpen={streaming}>
      <div className="flex min-w-0 items-center gap-1.5">
        <TraceCollapsibleTrigger className="min-w-0">
          <TraceLine status={streaming ? "running" : undefined}>
            <TraceIcon>
              <ThinkingIcon />
            </TraceIcon>
            <TraceTitle
              className={cn(
                "shrink-0 font-sans text-xs font-medium",
                streaming && !staleHeartbeat
                  ? "thinking-shimmer"
                  : "text-foreground-secondary",
              )}
            >
              {label}
            </TraceTitle>
            {!streaming ? (
              <>
                <span aria-hidden="true" className="text-muted-foreground/60">
                  ·
                </span>
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {firstLine}
                </span>
              </>
            ) : null}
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
        <p className="font-sans text-xs/5 whitespace-pre-wrap text-muted-foreground">
          {part.text}
        </p>
      </TraceCollapsibleContent>
    </TraceCollapsible>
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
      <MarkdownText className="py-0.5 text-sm/relaxed text-foreground">
        {part.text}
      </MarkdownText>
    );
  }
  return (
    <TraceLine>
      <TraceIcon>
        <AttachmentIcon />
      </TraceIcon>
      <TraceTitle>{part.filename ?? "Agent attachment"}</TraceTitle>
      <TraceDescription>{part.mediaType}</TraceDescription>
    </TraceLine>
  );
}

function CategoryIcon({ category }: { category: ToolCategory }) {
  switch (category) {
    case "search":
      return <SearchIcon />;
    case "read":
      return <DocumentIcon />;
    case "write":
      return <EditIcon />;
    case "browser":
      return <WebIcon />;
    case "photo":
      return <PhotosIcon />;
    case "code":
      return <CodeIcon />;
    default:
      return <ToolsIcon />;
  }
}

function InlineEntityRefs({
  refs,
  max = 3,
}: {
  refs: readonly AgentConversationEntityRef[];
  max?: number;
}) {
  const routable = refs.flatMap((ref) => {
    const parsed = parseShortcode(ref.id);
    if (!parsed || !isBrowserRoutedEntity(parsed.type)) return [];
    return [{ entity: parsed.type, id: parsed.shortcode, label: ref.label }];
  });
  if (routable.length === 0) return null;
  const shown = routable.slice(0, max);
  const extra = routable.length - shown.length;
  return (
    <RecordPillHost host="mixed">
      <span className="inline-flex flex-wrap items-center gap-1">
        {shown.map((ref) => (
          <EntityRefLink
            key={ref.id}
            entity={ref.entity}
            id={ref.id}
            name={ref.label}
          />
        ))}
        {extra > 0 ? (
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            +{extra}
          </span>
        ) : null}
      </span>
    </RecordPillHost>
  );
}

function GroupedToolBeat({
  segment,
  messageId,
  live,
  highlightedEntityIds,
  onInspectPart,
}: {
  segment: GroupedToolSegment;
  messageId: string;
  live: boolean;
  highlightedEntityIds?: ReadonlySet<string>;
  onInspectPart?: (target: AgentTranscriptInspection) => void;
}) {
  const highlighted = segment.refs.some((ref) =>
    highlightedEntityIds?.has(ref.id),
  );
  return (
    <TraceCollapsible>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <TraceCollapsibleTrigger className="min-w-0">
          <TraceLine highlighted={highlighted}>
            <TraceIcon>
              <CategoryIcon category={segment.category} />
            </TraceIcon>
            <TraceTitle className="shrink-0 font-medium text-foreground">
              {segment.verb}{" "}
              {countLabel(segment.parts.length, segment.groupUnit)}
            </TraceTitle>
            {segment.totalDurationMs !== null ? (
              <TraceDescription className="font-mono text-2xs">
                {formatDuration(segment.totalDurationMs)}
              </TraceDescription>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <InlineEntityRefs refs={segment.refs} max={3} />
      </div>
      <TraceCollapsibleContent>
        {segment.parts.map((part) => (
          <ToolStep
            key={part.toolCallId}
            part={part}
            messageId={messageId}
            live={live}
            highlightedEntityIds={highlightedEntityIds}
            onInspectPart={onInspectPart}
          />
        ))}
      </TraceCollapsibleContent>
    </TraceCollapsible>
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
  highlightedEntityIds,
  onInspectPart,
}: {
  part: ToolPart;
  messageId: string;
  live: boolean;
  highlightedEntityIds?: ReadonlySet<string>;
  onInspectPart?: (target: AgentTranscriptInspection) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const actionName = displayToolAction(part.toolName, part.input);
  const call: ToolCall = {
    name: actionName,
    input: part.input,
    output: part.output,
  };
  const presentation = toolPresentation(actionName);
  const refs = useMemo(() => refsOfToolPart(part), [part]);
  const highlighted = refs.some((ref) => highlightedEntityIds?.has(ref.id));
  const failed = part.state === "output-error";
  const pending = part.state === "input-available";
  const renderer =
    part.state === "output-available" ? toolRenderer(call.name) : undefined;
  const attention = renderer?.attention?.(call);
  const rendered = renderer?.render?.(call);
  const nested =
    call.name === "codemode"
      ? codeDetails.safeParse(part.output).data?.details.calls
      : undefined;
  const timing = nested && mcpReadTiming(nested);
  const summary = nested
    ? `${nested.length} nested ${nested.length === 1 ? "call" : "calls"}`
    : toolSummary(call);
  const headline =
    attention ??
    (pending && live ? presentation.activeVerb : presentation.verb);
  const showRawToolName = headline !== call.name;

  return (
    <TraceCollapsible defaultOpen={failed || !!attention}>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <TraceCollapsibleTrigger className="min-w-0">
          <TraceLine
            highlighted={highlighted}
            status={
              failed
                ? "error"
                : pending
                  ? live
                    ? "running"
                    : "pending"
                  : undefined
            }
          >
            <TraceIcon>
              {failed ? (
                <CloseIcon />
              ) : attention ? (
                <WarningIcon className="text-warning" />
              ) : pending && live ? (
                <Spinner size="sm" aria-label="Running" />
              ) : pending ? (
                <CategoryIcon category={presentation.category} />
              ) : presentation.category === "write" ? (
                <CheckIcon className="text-positive" />
              ) : (
                <CategoryIcon category={presentation.category} />
              )}
            </TraceIcon>
            <TraceTitle className="shrink-0 font-medium text-foreground">
              {headline}
            </TraceTitle>
            {summary ? (
              <TraceTitle className="text-xs text-muted-foreground">
                {summary}
              </TraceTitle>
            ) : showRawToolName ? (
              <TraceTitle className="font-mono text-2xs text-muted-foreground">
                {call.name}
              </TraceTitle>
            ) : null}
            {part.durationMs !== undefined ? (
              <TraceDescription className="font-mono text-2xs">
                {formatDuration(part.durationMs)}
              </TraceDescription>
            ) : pending && !live ? (
              <TraceDescription className="font-mono text-2xs">
                no result
              </TraceDescription>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <InlineEntityRefs refs={refs} max={3} />
        {onInspectPart ? (
          <button
            type="button"
            onClick={() =>
              onInspectPart({
                kind: "tool",
                messageId,
                part,
                actionName,
              })
            }
            className="ml-auto shrink-0 rounded-chip px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-well hover:text-foreground"
          >
            Inspect
          </button>
        ) : null}
      </div>
      <TraceCollapsibleContent>
        {showRawToolName ? (
          <p className="font-mono text-2xs text-muted-foreground">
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
            <TraceCollapsible key={row.id} defaultOpen={row.status === "error"}>
              <TraceCollapsibleTrigger>
                <TraceLine
                  status={row.status === "error" ? "error" : undefined}
                >
                  <TraceIcon>
                    <CategoryIcon category={nestedPres.category} />
                  </TraceIcon>
                  <TraceTitle className="font-mono text-xs text-foreground">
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
                  <ToolPayload label="Argument preview" value={row.args} />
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
      </TraceCollapsibleContent>
    </TraceCollapsible>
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

function SignalLine({
  message,
  onInspect,
}: {
  message: AgentConversationMessage;
  onInspect?: () => void;
}) {
  const signal = message.signal;
  const compaction = signal?.type === "compaction";
  const attributes = signal?.attributes
    ? Object.entries(signal.attributes)
        .map(([key, value]) => `${key}=${value}`)
        .join(" ")
    : "";
  const detailText = message.parts
    .flatMap((part) => (part.type === "text" && part.text ? [part.text] : []))
    .join("\n");
  const title = (
    <>
      {compaction ? "Context compacted" : (signal?.type ?? message.purpose)}
      {attributes ? ` · ${attributes}` : ""}
    </>
  );
  if (!detailText) {
    return (
      <div className="flex items-center gap-1.5 border-b border-border/50 py-1">
        <TraceLine
          className="px-1 py-0.5 text-xs"
          aria-label={`${message.purpose} signal`}
        >
          <TraceIcon>
            {compaction ? <CollapseIcon /> : <NotificationIcon />}
          </TraceIcon>
          <TraceTitle>{title}</TraceTitle>
          <TraceDescription className="font-mono text-2xs">
            {message.display}
          </TraceDescription>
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
    );
  }
  return (
    <TraceCollapsible className="border-b border-border/50 py-1">
      <div className="flex items-center gap-1.5">
        <TraceCollapsibleTrigger
          className="px-1 py-0.5"
          aria-label={`${message.purpose} signal`}
        >
          <TraceIcon>
            {compaction ? <CollapseIcon /> : <NotificationIcon />}
          </TraceIcon>
          <TraceTitle className="text-xs">{title}</TraceTitle>
          <TraceDescription className="font-mono text-2xs">
            {message.display}
          </TraceDescription>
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
      <TraceCollapsibleContent>
        <CodeBlock>
          <CodeBlockHeader label="handoff" value={detailText} />
          <CodeBlockContent>{detailText}</CodeBlockContent>
        </CodeBlock>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function SettlementLine({
  settlement,
}: {
  settlement: AgentConversationSettlement;
}) {
  return (
    <TraceLine status={settlement.outcome === "done" ? undefined : "error"}>
      <TraceIcon>
        <FlaggedIcon />
      </TraceIcon>
      <TraceTitle className="shrink-0 text-xs">
        Settled {settlement.operationId}
      </TraceTitle>
      <TraceDescription className="text-xs">
        {settlement.reason ??
          (settlement.outcome === "done" ? "Done" : "Unanswered")}
      </TraceDescription>
    </TraceLine>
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
    <p className="font-mono text-2xs text-muted-foreground tabular-nums">
      {facts.join(" · ")}
    </p>
  );
}

function formatDuration(ms: number): string {
  return ms < 1_000 ? `${formatCount(ms)}ms` : `${formatCount(ms / 1_000, 1)}s`;
}
