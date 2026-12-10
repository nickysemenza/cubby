import type { ImportRunAgentToolName } from "@cubby/schemas/import-run-agent";
import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import { parseJsonAs } from "@cubby/shared/parse-json-as";
import { getCurrentSystemMessage, type Message } from "@earendil-works/pi-ai";
import { z } from "zod";

import { CLAIM_IMPORT_WORK_TOOL, CUBBY_MCP_TOOL_PREFIX } from "./tool-protocol";

const CLAIM: ImportRunAgentToolName = CLAIM_IMPORT_WORK_TOOL;

const continuation = z.object({
  kind: z.enum(["commit_result", "resolve_result"]),
  nextWork: z.object({ kind: z.enum(["email", "none", "stopped"]) }),
});
const CONTINUING_TOOLS: readonly string[] = [
  EXTRACT_ORDER_TOOL,
  `${CUBBY_MCP_TOOL_PREFIX}purchase_import`,
];
// Both writers serialize the continuation with `kind` first, so a prefix test
// skips parsing every other (often large) result text on each request.
const CONTINUATION_PREFIXES = continuation.shape.kind.options.map(
  (kind) => `{"kind":"${kind}"`,
);
const isContinuation = (text: string) =>
  CONTINUATION_PREFIXES.some((prefix) => text.startsWith(prefix)) &&
  parseJsonAs(continuation, text) !== undefined;

/**
 * Attachment reads return up to ~4 MiB of base64 media each, and every
 * request resends the work item's whole history. The newest images stay
 * intact; older ones become a note the model can act on by reading again.
 */
const RETAINED_IMAGES = 2;
const RETAINED_IMAGE_CHARS = 6 * 1024 * 1024;
const IMAGE_OMITTED =
  "[An earlier attachment image was omitted from this request after you reviewed it. Read that attachment again if you need to look at it.]";

function retainRecentImages(messages: readonly Message[]): readonly Message[] {
  let lastAssistantIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "assistant") {
      lastAssistantIndex = index;
      break;
    }
  }
  let kept = 0;
  let chars = 0;
  let changed = false;
  const retained = [...messages];
  for (let index = retained.length - 1; index >= 0; index--) {
    const message = retained[index]!;
    if (message.role !== "toolResult") continue;
    if (!message.content.some((part) => part.type === "image")) continue;
    const unseenByModel = index > lastAssistantIndex;
    let omitted = false;
    const content = message.content.map((part) => {
      if (part.type !== "image") return part;
      // Tool results after the last assistant turn have not been reviewed yet;
      // keep every image in them intact and trim only older already-seen ones.
      if (
        unseenByModel ||
        kept === 0 ||
        (kept < RETAINED_IMAGES &&
          chars + part.data.length <= RETAINED_IMAGE_CHARS)
      ) {
        kept += 1;
        chars += part.data.length;
        return part;
      }
      omitted = true;
      return { type: "text" as const, text: IMAGE_OMITTED };
    });
    if (!omitted) continue;
    retained[index] = { ...message, content };
    changed = true;
  }
  return changed ? retained : messages;
}

/**
 * A request's messages without earlier work items: everything from the first
 * claim up to the latest claim is dropped except user messages (kickoff,
 * resume, member input) and the current system state. Prior tool declarations
 * are folded with the claim's unload delta, so dormant schemas do not survive
 * in Responses additional_tools history. Durable records are the only memory between work
 * items; the stored transcript keeps every item for the Run page. Within the
 * current item only the newest attachment images are resent.
 */
export function currentWorkItemMessages(
  messages: readonly Message[],
): readonly Message[] {
  const continued = new Set(
    messages.flatMap((message) => {
      if (
        message.role !== "toolResult" ||
        !CONTINUING_TOOLS.includes(message.toolName)
      )
        return [];
      // An unreadable continuation cannot discard earlier evidence.
      return message.content.some(
        (part) => part.type === "text" && isContinuation(part.text),
      )
        ? [message.toolCallId]
        : [];
    }),
  );
  const claims = (message: Message) =>
    message.role === "assistant" &&
    message.content.some(
      (block) =>
        block.type === "toolCall" &&
        (block.name === CLAIM || continued.has(block.id)),
    );
  const first = messages.findIndex(claims);
  if (first === -1) return retainRecentImages(messages);
  const latest =
    messages.length - 1 - [...messages].reverse().findIndex(claims);
  if (first === latest) return retainRecentImages(messages);
  const prior = messages
    .slice(0, latest)
    .filter((message) => message.role === "user" || message.role === "system");
  const next = messages
    .slice(latest + 1)
    .findIndex((message) => message.role === "assistant");
  const boundary = next === -1 ? messages.length : latest + 1 + next;
  const claim = messages.slice(latest, boundary);
  const system = getCurrentSystemMessage([
    ...prior,
    ...claim.filter((message) => message.role === "system"),
  ]);
  return retainRecentImages([
    ...(system ? [system] : []),
    ...prior.filter((message) => message.role === "user"),
    ...claim.filter((message) => message.role !== "system"),
    ...messages.slice(boundary),
  ]);
}

const PHOTO_READ = "mcp__cubby__run_read";
const PHOTO_WRITE = "mcp__cubby__run";
const photoPage = z.object({
  remaining: z.literal(true),
  images: z.array(z.object({ id: z.string() })),
  boundaryGroup: z.unknown(),
});
const photoAcknowledgement = z.object({
  savedGroupKeys: z.array(z.string()),
});

function toolValue<T>(message: Message, schema: z.ZodType<T>): T | undefined {
  if (message.role !== "toolResult" || message.isError) return undefined;
  const text = message.content.find((part) => part.type === "text");
  // Truncated or legacy output cannot establish a durable checkpoint.
  return text?.type === "text" ? parseJsonAs(schema, text.text) : undefined;
}

/**
 * Photo decisions and the pending boundary live in proposals, not accumulated
 * reads. Publication closes a page; the next request reloads remaining photos
 * and its boundary. This projection never mutates pi's evidence transcript.
 */
export function currentPhotoWorkItemMessages(
  messages: readonly Message[],
): readonly Message[] {
  const calls = new Map<string, number>();
  for (const [index, message] of messages.entries()) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "toolCall") calls.set(block.id, index);
    }
  }
  let start: number | undefined;
  let pageCallId: string | undefined;
  let published = false;
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    if (message.toolName === PHOTO_READ && toolValue(message, photoPage)) {
      start = calls.get(message.toolCallId);
      pageCallId = message.toolCallId;
      published = false;
    }
    if (
      message.toolName === PHOTO_WRITE &&
      toolValue(message, photoAcknowledgement)
    ) {
      start = calls.get(message.toolCallId);
      published = true;
    }
  }
  const persistent = messages.filter(
    (message) => message.role === "user" || message.role === "system",
  );
  if (start === undefined || published) {
    return [
      ...persistent,
      {
        role: "user",
        timestamp: 0,
        content:
          "Reload durable photo grouping progress before further work: call run_read run_context with remaining: true and no cursor. It returns only uncovered photos and the saved mutable boundary group. Keep member and settled decisions unchanged. Earlier tool evidence remains in the Run transcript.",
      },
    ];
  }
  const current = [
    ...messages
      .slice(0, start)
      .filter(
        (message) => message.role === "user" || message.role === "system",
      ),
    ...messages.slice(start),
  ];
  if (new TextEncoder().encode(JSON.stringify(current)).byteLength <= 96_000)
    return current;
  const latest = [...messages]
    .reverse()
    .find((message) => message.role === "toolResult");
  const keep = new Set([
    pageCallId,
    latest?.role === "toolResult" ? latest.toolCallId : undefined,
  ]);
  // Candidate reads are unpublished reasoning. Retain complete exchanges for
  // this page and the latest lookup; saved decisions reload from proposals.
  return [
    ...messages.flatMap((message): Message[] => {
      if (message.role === "user" || message.role === "system")
        return [message];
      if (message.role === "toolResult")
        return keep.has(message.toolCallId) ? [message] : [];
      if (message.role !== "assistant") return [];
      const content = message.content.filter(
        (part) => part.type === "toolCall" && keep.has(part.id),
      );
      return content.length ? [{ ...message, content }] : [];
    }),
    {
      role: "user",
      timestamp: 0,
      content:
        "The current photo page and latest complete lookup are retained; earlier unpublished lookups were removed to stay within the model budget. Publish the supported item now with a durable boundary when needed, then reload remaining photos. Do not reconstruct earlier speculative choices from memory.",
    },
  ];
}
