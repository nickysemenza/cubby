import type {
  AgentConversationMessage,
  AgentConversationPart,
  AgentConversationSettlement,
} from "@cubby/schemas/agent-conversation";
import { contextBreakdownSchema } from "@cubby/schemas/context-breakdown";
import { useQuery } from "@tanstack/react-query";
import {
  createContext,
  useContext,
  Fragment,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { z } from "zod";

import { displayToolAction } from "~/domains/run/ui/agent-tool-names";
import { MarkdownText } from "~/entity/prose/markdown";
import { mcpReadTiming, mcpSpan } from "~/lib/mcp-read-timing";
import { formatCompactCount, formatCount } from "~/lib/number-format";
import { AttachmentIcon } from "~/ui/icons/attachment.gen";
import { CheckIcon } from "~/ui/icons/check.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { CollapseIcon } from "~/ui/icons/collapse.gen";
import { FlaggedIcon } from "~/ui/icons/flagged.gen";
import { MoveDownIcon } from "~/ui/icons/move-down.gen";
import { NotificationIcon } from "~/ui/icons/notification.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { ThinkingIcon } from "~/ui/icons/thinking.gen";
import { ToolsIcon } from "~/ui/icons/tools.gen";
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
  formatToolValue,
  toolRenderer,
  toolSummary,
  type ToolCall,
} from "./agent-tool-renderers";

type ToolPart = Extract<AgentConversationPart, { type: "tool" }>;

/** Within this many pixels of the end, new rows keep the pane pinned. */
const TranscriptRun = createContext<string | undefined>(undefined);
const BOTTOM_SLACK_PX = 24;

/**
 * The run agent's conversation as one dense log: assistant prose, one line
 * per tool call (expandable to its payloads), wake signals and settlements.
 * `live` pins the pane to the newest row until the member scrolls away.
 */
export function AgentTranscript({
  runId,
  messages,
  settlements,
  live,
}: {
  runId?: string;
  messages: readonly AgentConversationMessage[];
  settlements: readonly AgentConversationSettlement[];
  live: boolean;
}) {
  const paneRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const lastMessage = messages.at(-1);
  // The whole snapshot is replaced on every stream frame; the newest message
  // is where rows grow, so its parts and their states are what move the tail.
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
    if (!pane || !live || !pinned) return;
    pane.scrollTop = pane.scrollHeight;
  }, [tailKey, live, pinned]);

  if (messages.length === 0 && settlements.length === 0)
    return <StatusText>No agent messages have been recorded yet.</StatusText>;

  const placed = placeSettlements(messages, settlements);
  return (
    <TranscriptRun.Provider value={runId}>
      <div className="relative">
        <div className="flex items-center justify-between gap-2 py-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Pi activity</span>
          <output className="flex min-w-0 items-center gap-1.5">
            {live ? <Spinner aria-hidden="true" /> : null}
            {live ? currentActivity(lastMessage) : "History"}
          </output>
        </div>
        <div
          ref={paneRef}
          className="max-h-[70vh] overflow-auto border-y border-border py-1"
          aria-label="Agent conversation transcript"
          onScroll={(event) => {
            const pane = event.currentTarget;
            setPinned(
              pane.scrollHeight - pane.scrollTop - pane.clientHeight <=
                BOTTOM_SLACK_PX,
            );
          }}
        >
          {messages.map((message) => (
            <TranscriptMessage
              key={message.id}
              message={message}
              live={live}
              settlementsAfter={placed.afterTool}
            />
          ))}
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
        {live && !pinned ? (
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
  if (part?.type === "tool" && part.state === "input-available")
    return displayToolAction(part.toolName, part.input);
  if (part?.type === "reasoning") return "Thinking";
  if (part?.type === "text" && message?.role === "assistant") return "Writing";
  return "Working";
}

/**
 * Settlements carry no timestamp, so each one follows the last tool call
 * whose payload names its operation; the rest close the transcript.
 */
function placeSettlements(
  messages: readonly AgentConversationMessage[],
  settlements: readonly AgentConversationSettlement[],
) {
  const afterTool = new Map<string, AgentConversationSettlement[]>();
  const trailing: AgentConversationSettlement[] = [];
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
  for (const settlement of settlements) {
    const tool = tools
      .filter(({ text }) => text.includes(settlement.operationId))
      .at(-1);
    if (!tool) {
      trailing.push(settlement);
      continue;
    }
    afterTool.set(tool.id, [...(afterTool.get(tool.id) ?? []), settlement]);
  }
  return { afterTool, trailing };
}

function TranscriptMessage({
  message,
  live,
  settlementsAfter,
}: {
  message: AgentConversationMessage;
  live: boolean;
  settlementsAfter: ReadonlyMap<string, AgentConversationSettlement[]>;
}) {
  if (message.role === "signal") return <SignalLine message={message} />;
  const member = message.role === "user";
  return (
    <article
      className={
        member
          ? "my-2 ml-auto grid w-fit max-w-[92%] min-w-0 gap-1 rounded-well bg-well px-3 py-2"
          : "grid min-w-0 gap-1 py-2"
      }
      aria-label={`${message.purpose} · ${message.display}`}
    >
      {member ? (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <PersonIcon aria-hidden="true" className="size-3.5" />
          <span className="font-medium text-foreground">{message.purpose}</span>
          <span>{message.display}</span>
        </p>
      ) : null}
      <Trace>
        {message.parts.map((part, index) => {
          if (part.type !== "tool")
            return (
              // A recorded message's parts are positional and append-only.
              // oxlint-disable-next-line react/no-array-index-key
              <MessagePart key={`${message.id}:${index}`} part={part} />
            );
          return (
            <Fragment key={part.toolCallId}>
              <ToolStep part={part} live={live} />
              {settlementsAfter.get(part.toolCallId)?.map((settlement) => (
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
    </article>
  );
}

function MessagePart({
  part,
}: {
  part: Exclude<AgentConversationPart, { type: "tool" }>;
}) {
  if (part.type === "text")
    return <MarkdownText className="py-0.5">{part.text}</MarkdownText>;
  if (part.type === "reasoning") {
    if (!part.text.trim()) return null;
    return (
      <TraceCollapsible defaultOpen>
        <TraceCollapsibleTrigger>
          <TraceLine>
            <TraceIcon>
              <ThinkingIcon />
            </TraceIcon>
            <TraceTitle className="font-sans italic">Thinking</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <p className="text-xs whitespace-pre-wrap text-muted-foreground">
            {part.text}
          </p>
        </TraceCollapsibleContent>
      </TraceCollapsible>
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

function ToolStep({ part, live }: { part: ToolPart; live: boolean }) {
  const call: ToolCall = {
    name: displayToolAction(part.toolName, part.input),
    input: part.input,
    output: part.output,
  };
  const failed = part.state === "output-error";
  const pending = part.state === "input-available";
  const rendered =
    part.state === "output-available"
      ? (toolRenderer(call.name)?.render?.(call) ?? null)
      : null;
  const nested =
    call.name === "codemode"
      ? codeDetails.safeParse(part.output).data?.details.calls
      : undefined;
  const timing = nested && mcpReadTiming(nested);
  const summary = nested
    ? `${nested.length} nested ${nested.length === 1 ? "call" : "calls"}`
    : toolSummary(call);
  return (
    <TraceCollapsible defaultOpen={failed}>
      <TraceCollapsibleTrigger>
        <TraceLine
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
            ) : pending && live ? (
              <Spinner size="sm" aria-label="Running" />
            ) : pending ? (
              <ToolsIcon />
            ) : (
              <CheckIcon className="text-positive" />
            )}
          </TraceIcon>
          <TraceTitle className="shrink-0 font-medium text-foreground">
            {call.name}
          </TraceTitle>
          {summary ? <TraceTitle>{summary}</TraceTitle> : null}
          {part.durationMs !== undefined ? (
            <TraceDescription>
              {formatDuration(part.durationMs)}
            </TraceDescription>
          ) : pending && !live ? (
            <TraceDescription>no result</TraceDescription>
          ) : null}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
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
          return (
            <TraceCollapsible key={row.id} defaultOpen={row.status === "error"}>
              <TraceCollapsibleTrigger>
                <TraceLine
                  status={row.status === "error" ? "error" : undefined}
                >
                  <TraceTitle>{displayToolAction(row.name, input)}</TraceTitle>
                  <TraceDescription>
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
            <TraceCollapsible>
              <TraceCollapsibleTrigger>
                <TraceLine>
                  <TraceTitle>Raw arguments and result</TraceTitle>
                </TraceLine>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <ToolPayloads part={part} />
              </TraceCollapsibleContent>
            </TraceCollapsible>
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

function ToolPayloads({ part }: { part: ToolPart }) {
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

function SignalLine({ message }: { message: AgentConversationMessage }) {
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
      <TraceLine className="px-2 py-1" aria-label={`${message.purpose} signal`}>
        <TraceIcon>
          {compaction ? <CollapseIcon /> : <NotificationIcon />}
        </TraceIcon>
        <TraceTitle>{title}</TraceTitle>
        <TraceDescription>{message.display}</TraceDescription>
      </TraceLine>
    );
  }
  return (
    <TraceCollapsible>
      <TraceCollapsibleTrigger
        className="px-2 py-1"
        aria-label={`${message.purpose} signal`}
      >
        <TraceIcon>
          {compaction ? <CollapseIcon /> : <NotificationIcon />}
        </TraceIcon>
        <TraceTitle>{title}</TraceTitle>
        <TraceDescription>{message.display}</TraceDescription>
      </TraceCollapsibleTrigger>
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
      <TraceTitle className="shrink-0">
        Settled {settlement.operationId}
      </TraceTitle>
      <TraceDescription>
        {settlement.reason ??
          (settlement.outcome === "done" ? "Done" : "Unanswered")}
      </TraceDescription>
    </TraceLine>
  );
}

function TurnMetadata({ message }: { message: AgentConversationMessage }) {
  const usage = message.metadata?.usage;
  const model = message.metadata?.model;
  const breakdown = contextBreakdownSchema.safeParse(
    message.metadata?.contextBreakdown,
  ).data;
  const context = breakdown?.calls
    .map(({ sections }) =>
      [
        `instructions ${formatCompactCount(sections.instructions, 1)}`,
        `tool schemas ${formatCompactCount(sections.agentToolSchemas + sections.mcpToolSchemas, 1)}`,
        `conversation ${formatCompactCount(sections.conversation, 1)}`,
        `tool results ${formatCompactCount(
          Object.values(sections.toolResults).reduce((sum, n) => sum + n, 0),
          1,
        )}`,
      ].join(" · "),
    )
    .join("\n");
  const facts = [
    message.purpose,
    message.display,
    model,
    usage ? `${formatCompactCount(usage.inputTokens, 1)} in` : null,
    usage ? `${formatCompactCount(usage.outputTokens, 1)} out` : null,
    usage?.cacheReadTokens
      ? `${formatCompactCount(usage.cacheReadTokens, 1)} cached`
      : null,
  ].filter(Boolean);
  return (
    <p
      className="text-xs/4 text-muted-foreground tabular-nums"
      title={context ? `Context: ${context}` : undefined}
    >
      {facts.join(" · ")}
    </p>
  );
}

function formatDuration(ms: number): string {
  return ms < 1_000 ? `${formatCount(ms)}ms` : `${formatCount(ms / 1_000, 1)}s`;
}
