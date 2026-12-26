import { BROWSER_READ_BATCH_SIZE } from "@cubby/schemas/browser-repair";
import type { ImportRunAgentToolName } from "@cubby/schemas/import-run-agent";
import { EXTRACT_ORDER_TOOL } from "@cubby/schemas/import-run-agent";
import {
  getCurrentSystemMessage,
  type ImageContent,
  type Message,
  type TextContent,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { z } from "zod";

import { parseJsonAs } from "~/lib/parse-json-as";

import { CLAIM_IMPORT_WORK_TOOL, CUBBY_MCP_TOOL_PREFIX } from "./tool-protocol";

const CLAIM: ImportRunAgentToolName = CLAIM_IMPORT_WORK_TOOL;

// ---- Email work-item handoffs -------------------------------------------

/**
 * Every handoff starts with this line. A tool that advances a Mail Run to a
 * new Email asks pi for `control: { handoff }`: pi appends a `pi.reset`
 * entry, so the next request (and every context read after it) starts at the
 * new Email instead of rescanning the whole Run. The Run's instructions are
 * the agent's configured system prompt and survive the reset; its member and
 * kickoff inputs are re-attached by {@link withPersistentInputs}.
 */
const HANDOFF_MARKER = "[cubby:work-item-handoff]";
const HANDOFF_PREAMBLE =
  "Earlier Emails of this Run are settled and their tool history is no longer in this context; Cubby's durable records are the only memory between Emails. Continue the Run with the claimed work item below (a claim_next_import_work result). Claim again only after resolving it.";

const claimedEmail = z.object({
  kind: z.literal("email"),
  email: z.object({
    mailboxId: z.string(),
    messageId: z.string(),
    subject: z.string().nullable().optional(),
  }),
});

/** The handoff for a claim result that names an Email, else undefined. */
export function workItemHandoff(work: unknown): string | undefined {
  if (!claimedEmail.safeParse(work).success) return undefined;
  // JSON.stringify escapes line breaks, so the claim is always the last line.
  return `${HANDOFF_MARKER}\n${HANDOFF_PREAMBLE}\n${JSON.stringify(work)}`;
}

const emptyMailClaim = z.strictObject({ kind: z.literal("none") });
export const isEmptyMailClaim = (value: unknown) =>
  emptyMailClaim.safeParse(value).success;
/** The writer already claimed the next item from the frozen Mail roster.
 * A trusted empty claim ends the model loop. Run settlement still audits
 * each original. Leave uncertain replies to the normal yield safeguard. */
export function mailContinuationControl(
  next: unknown,
  handoff: string | undefined,
) {
  if (handoff) return { control: { handoff } };
  if (isEmptyMailClaim(next)) return { control: { terminate: true as const } };
  return {};
}

/** The claim a handoff carries; undefined for any other text. */
export function handoffWork(text: string): unknown {
  if (!text.startsWith(`${HANDOFF_MARKER}\n`)) return undefined;
  try {
    return JSON.parse(text.slice(text.lastIndexOf("\n") + 1));
  } catch {
    // SILENT: a malformed handoff carries no claim; callers treat it as none.
    return undefined;
  }
}

/**
 * The compact stand-in a handing-off tool keeps in its own result: the full
 * claim (up to ~400 KB of Email evidence) lives once, in the handoff entry.
 */
export function handedOffWork(work: unknown) {
  const parsed = claimedEmail.safeParse(work);
  if (!parsed.success) return undefined;
  const { mailboxId, messageId, subject } = parsed.data.email;
  return {
    kind: "email" as const,
    handoff: true as const,
    email: { mailboxId, messageId, subject: subject ?? null },
  };
}

const isHandoff = (message: Message) =>
  message.role === "user" &&
  typeof message.content === "string" &&
  message.content.startsWith(`${HANDOFF_MARKER}\n`);

/**
 * The start of `continueMailImportOnYield`'s nudge. It names the Email of its
 * moment, so it never outlives a handoff.
 */
export const MAIL_YIELD_CONTINUATION =
  "The Mail import batch still has unfinished work.";

/** Inputs kept across handoffs: the kickoff, resumes and member messages. */
export type PersistentInput = { timestamp: number; content: string };
const PERSISTENT_INPUT_LIMIT = 24;
const PERSISTENT_INPUT_CHARS = 64 * 1024;
export const persistentInputs = z.array(
  z.object({ timestamp: z.number(), content: z.string() }),
);

const userText = (message: Message): string | undefined => {
  if (message.role !== "user") return undefined;
  if (typeof message.content === "string") return message.content;
  const texts = message.content.flatMap((part) =>
    part.type === "text" ? [part.text] : [],
  );
  return texts.length ? texts.join("\n") : undefined;
};

const inputKey = (input: PersistentInput) =>
  `${input.timestamp}\n${input.content}`;

function boundedPersistentInputs(
  all: readonly PersistentInput[],
): readonly PersistentInput[] {
  if (!all.length) return all;
  const [first, ...rest] = all;
  const kept: PersistentInput[] = [];
  let chars = first!.content.length;
  for (const input of rest.reverse()) {
    if (kept.length >= PERSISTENT_INPUT_LIMIT - 1) break;
    if (chars + input.content.length > PERSISTENT_INPUT_CHARS) break;
    chars += input.content.length;
    kept.unshift(input);
  }
  return [first!, ...kept];
}

/**
 * Append one explicitly admitted Run input (kickoff, resume, or member
 * steering message) by provenance, ignoring automatic yield nudges. Repeated
 * instructions (e.g. `stop -> continue -> stop`) are preserved in order; only
 * an exact `(timestamp, content)` duplicate is skipped.
 */
export function recordPersistentInput(
  stored: readonly PersistentInput[],
  input: PersistentInput,
): readonly PersistentInput[] {
  if (
    !input.content ||
    input.content.startsWith(MAIL_YIELD_CONTINUATION) ||
    input.content.startsWith(`${HANDOFF_MARKER}\n`)
  )
    return stored;
  if (stored.some((item) => inputKey(item) === inputKey(input))) return stored;
  return boundedPersistentInputs([...stored, input]);
}

/**
 * `stored` plus any legacy string-content user inputs already in the request
 * (excluding handoffs, yield nudges, and pi-durable compaction summaries,
 * which are emitted as user-role text arrays). Matches by multiset content
 * count so an admitted prompt whose pi-durable timestamp differs by a few ms
 * is not duplicated, while repeated member instructions are preserved.
 */
export function rememberPersistentInputs(
  stored: readonly PersistentInput[],
  messages: readonly Message[],
): readonly PersistentInput[] {
  const remainingByContent = new Map<string, number>();
  for (const item of stored) {
    remainingByContent.set(
      item.content,
      (remainingByContent.get(item.content) ?? 0) + 1,
    );
  }
  const added: PersistentInput[] = [];
  for (const message of messages) {
    // pi-durable compaction summaries are emitted as user-role text arrays,
    // whereas admitted harness.submit(...) prompts are string-content messages.
    if (
      message.role !== "user" ||
      typeof message.content !== "string" ||
      isHandoff(message)
    )
      continue;
    const content = message.content;
    if (content.startsWith(MAIL_YIELD_CONTINUATION)) continue;
    const accounted = remainingByContent.get(content) ?? 0;
    if (accounted > 0) {
      remainingByContent.set(content, accounted - 1);
      continue;
    }
    added.push({ timestamp: message.timestamp, content });
  }
  if (!added.length) return stored;
  return boundedPersistentInputs([...stored, ...added]);
}

/**
 * A context that starts at a handoff lost the inputs before it. Put the ones
 * it does not hold back ahead of the handoff, after the system prompt.
 * Already-present user inputs (matched from the tail of `stored` by content so
 * an independently timestamped steer is never duplicated, while earlier
 * repeated instructions like `stop -> continue -> stop` remain intact) stay
 * where they are in `messages`.
 */
export function withPersistentInputs(
  messages: readonly Message[],
  stored: readonly PersistentInput[],
): readonly Message[] {
  const handoff = messages.findIndex(isHandoff);
  if (handoff === -1 || !stored.length) return messages;
  const presentCounts = new Map<string, number>();
  for (const message of messages) {
    if (message.role !== "user" || isHandoff(message)) continue;
    const content = userText(message);
    if (content === undefined) continue;
    presentCounts.set(content, (presentCounts.get(content) ?? 0) + 1);
  }
  const skipIndexes = new Set<number>();
  for (let i = stored.length - 1; i >= 0; i--) {
    const content = stored[i]!.content;
    const remaining = presentCounts.get(content) ?? 0;
    if (remaining > 0) {
      skipIndexes.add(i);
      presentCounts.set(content, remaining - 1);
    }
  }
  const restored = stored
    .filter((_, index) => !skipIndexes.has(index))
    .map((input): UserMessage => ({
      role: "user",
      content: input.content,
      timestamp: input.timestamp,
    }));
  if (!restored.length) return messages;
  return [
    ...messages.slice(0, handoff),
    ...restored,
    ...messages.slice(handoff),
  ];
}

// ---- Ephemeral attachment images ----------------------------------------

/**
 * Attachment reads return up to ~4 MiB of base64 media each. Durable tool
 * results keep only this placeholder: the bytes stay in an isolate-local
 * {@link AttachmentImages} and are put back into the request in
 * `beforeRequest`, so they never reach `pi_entries`, pi's cached context or
 * its task cache.
 */
const ATTACHMENT_IMAGE = /^\[cubby:attachment-image:([\w-]+)\]/u;
const IMAGE_OMITTED =
  "[Image omitted from this request. Use any earlier findings with the attachment ID.]";
const IMAGE_UNAVAILABLE =
  "[Image unavailable before display. Read that attachment again to see it.]";

export function attachmentImagePlaceholder(
  key: string,
  mimeType: string,
): TextContent {
  return {
    type: "text",
    text: `[cubby:attachment-image:${key}] The attachment's original (${mimeType}) is shown to you as an image.`,
  };
}

/** The newest attachment images of one coordinator, bounded by count and size. */
export class AttachmentImages {
  readonly #images = new Map<string, ImageContent>();
  readonly #maxImages: number;
  readonly #maxChars: number;

  constructor(
    maxImages: number = BROWSER_READ_BATCH_SIZE,
    maxChars = 16 * 1024 * 1024,
  ) {
    this.#maxImages = maxImages;
    this.#maxChars = maxChars;
  }

  /** Hold `image` and return its placeholder for the durable result. */
  hold(image: Pick<ImageContent, "data" | "mimeType">): TextContent {
    const key = crypto.randomUUID();
    this.#images.set(key, {
      type: "image",
      data: image.data,
      mimeType: image.mimeType,
    });
    let chars = 0;
    for (const held of this.#images.values()) chars += held.data.length;
    // Oldest first; the newest image always stays.
    for (const oldest of this.#images.keys()) {
      if (
        this.#images.size <= 1 ||
        (this.#images.size <= this.#maxImages && chars <= this.#maxChars)
      )
        break;
      chars -= this.#images.get(oldest)!.data.length;
      this.#images.delete(oldest);
    }
    return attachmentImagePlaceholder(key, image.mimeType);
  }

  get(key: string): ImageContent | undefined {
    return this.#images.get(key);
  }

  /** Only the images still in the outgoing work item can be reused. */
  retain(messages: readonly Message[]) {
    if (!this.#images.size) return;
    const live = new Set<ImageContent>();
    for (const message of messages) {
      if (message.role !== "toolResult") continue;
      for (const part of message.content)
        if (part.type === "image") live.add(part);
    }
    for (const [key, image] of this.#images)
      if (!live.has(image)) this.#images.delete(key);
  }

  get size() {
    return this.#images.size;
  }
}

/** Swap held images back in for their placeholders, for one request only. */
export function hydrateAttachmentImages(
  messages: readonly Message[],
  images: Pick<AttachmentImages, "get">,
): readonly Message[] {
  let changed = false;
  const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
  const hydrated = messages.map((message, index) => {
    if (message.role !== "toolResult") return message;
    let own = false;
    const content = message.content.map((part) => {
      if (part.type !== "text") return part;
      const key = ATTACHMENT_IMAGE.exec(part.text)?.[1];
      if (!key) return part;
      own = true;
      return (
        images.get(key) ?? {
          type: "text" as const,
          text: index > lastAssistant ? IMAGE_UNAVAILABLE : IMAGE_OMITTED,
        }
      );
    });
    if (!own) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? hydrated : messages;
}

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
 * intact. Omission is a context limit, not a failed read.
 */
// Keep a candidate per listing across multiple repair_image calls. Mail
// still uses the smaller window. Both share the same byte ceiling.
const PHOTO_READ = "mcp__cubby__run_read";
const RETAINED_MAIL_IMAGES = 2;
const RETAINED_IMAGE_CHARS = 6 * 1024 * 1024;

function retainRecentImages(messages: readonly Message[]): readonly Message[] {
  const lastAssistantIndex = messages.findLastIndex(
    (m) => m.role === "assistant",
  );
  let kept = 0;
  let chars = 0;
  let changed = false;
  const retained = [...messages];
  for (let index = retained.length - 1; index >= 0; index--) {
    const message = retained[index]!;
    if (message.role !== "toolResult") continue;
    if (!message.content.some((part) => part.type === "image")) continue;
    const unseenByModel = index > lastAssistantIndex;
    const limit =
      message.toolName === PHOTO_READ
        ? BROWSER_READ_BATCH_SIZE
        : RETAINED_MAIL_IMAGES;
    let omitted = false;
    const content = message.content.map((part) => {
      if (part.type !== "image") return part;
      // Tool results after the last assistant turn have not been reviewed yet;
      // keep every image in them intact and trim only older already-seen ones.
      if (
        unseenByModel ||
        kept === 0 ||
        (kept < limit && chars + part.data.length <= RETAINED_IMAGE_CHARS)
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

const PHOTO_WRITE = "mcp__cubby__run";
const PLAYBOOK_READ = "mcp__cubby__playbook";
/** Bytes of tool evidence one photo request carries, beyond what it must. */
const PHOTO_EVIDENCE_BYTES = 96_000;
const photoClaim = z.object({ kind: z.literal("photo_inventory") });
const photoPage = z.object({
  remaining: z.literal(true),
  images: z.array(z.object({ id: z.string() })),
  boundaryGroup: z.unknown(),
});
const photoAcknowledgement = z.object({
  savedGroupKeys: z.array(z.string()),
});
const photoPublication = z.object({ action: z.literal("propose_groups") });

type ToolOutput = {
  isError?: boolean;
  content?: readonly { type: string; text?: string }[];
};

function toolValue<T>(output: ToolOutput, schema: z.ZodType<T>): T | undefined {
  if (output.isError) return undefined;
  const text = output.content?.find((part) => part.type === "text")?.text;
  // Truncated or legacy output cannot establish a durable checkpoint.
  return text === undefined ? undefined : parseJsonAs(schema, text);
}

/** A full (not compact) acknowledgement may be cut, so its call identifies it. */
const publishesPhotoGroups = (
  name: string,
  args: unknown,
  output: ToolOutput,
) =>
  name === PHOTO_WRITE &&
  !output.isError &&
  (photoPublication.safeParse(args).success ||
    toolValue(output, photoAcknowledgement) !== undefined);

/** Whether a tool call saved photo groups. A reply that saved none is no progress. */
export const savedPhotoGroups = (
  name: string,
  args: unknown,
  output: ToolOutput,
) =>
  publishesPhotoGroups(name, args, output) &&
  toolValue(output, photoAcknowledgement)?.savedGroupKeys.length !== 0;

/** One answered tool call: its assistant message, and the result that answers it. */
type ToolExchange = {
  id: string;
  name: string;
  args: unknown;
  call: number;
  result: number;
  output: ToolResultMessage;
};

/**
 * The answered tool calls, in result order, one per call id. An identical
 * request replays its stored Answer, call ids included, and providers expect a
 * call id once with its result. A replay that was aborted, failed or never
 * answered leaves the earlier exchange in place; a newer success replaces it.
 */
function answeredToolExchanges(messages: readonly Message[]) {
  const calls = new Map<string, Pick<ToolExchange, "name" | "args" | "call">>();
  const exchanges = new Map<string, ToolExchange>();
  let failedReplays = 0;
  for (const [index, message] of messages.entries()) {
    // A result can only answer a pending call in the same assistant turn.
    if (message.role === "assistant" || message.role === "user") calls.clear();
    if (message.role === "assistant") {
      // pi-ai drops these messages, so a result kept for one has no call.
      if (message.stopReason === "aborted" || message.stopReason === "error")
        continue;
      for (const part of message.content)
        if (part.type === "toolCall")
          calls.set(part.id, {
            name: part.name,
            args: part.arguments,
            call: index,
          });
    }
    if (message.role !== "toolResult") continue;
    const made = calls.get(message.toolCallId);
    if (!made) continue;
    calls.delete(message.toolCallId);
    const earlier = exchanges.get(message.toolCallId);
    if (earlier && !earlier.output.isError && message.isError) {
      failedReplays += 1;
      continue;
    }
    exchanges.set(message.toolCallId, {
      ...made,
      id: message.toolCallId,
      result: index,
      output: message,
    });
  }
  return {
    exchanges: [...exchanges.values()].sort((a, b) => a.result - b.result),
    failedReplays,
  };
}

const jsonBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * Photo decisions and the pending boundary live in proposals, not accumulated
 * reads. Publication closes a page; the next request reloads remaining photos
 * and its boundary. This projection never mutates pi's evidence transcript.
 *
 * Every tool result must change the next request. A model turn's Answer is
 * stored by its request, so a dropped result repeats that Answer forever.
 *
 * The claim and the playbook outlive a page. Dropping the claim when its page
 * arrived made the model claim again, and the server accepts groups only for a
 * page read after the latest claim, so the Run alternated both and saved nothing.
 */
export function currentPhotoWorkItemMessages(
  messages: readonly Message[],
): readonly Message[] {
  const { exchanges, failedReplays } = answeredToolExchanges(messages);
  const claim = exchanges.findLast(
    ({ name, output }) =>
      name === CLAIM && toolValue(output, photoClaim) !== undefined,
  );
  const checkpoint = exchanges.findLast(
    ({ name, args, output }) =>
      (name === PHOTO_READ && toolValue(output, photoPage) !== undefined) ||
      publishesPhotoGroups(name, args, output),
  );
  const page =
    checkpoint?.name === PHOTO_READ && checkpoint.result > (claim?.result ?? -1)
      ? checkpoint
      : undefined;
  // No page is open: continue with the lookups made since the last one closed.
  const start = page ? page.call : (checkpoint?.call ?? -1) + 1;
  const guides = new Map<string, ToolExchange>();
  for (const exchange of exchanges)
    if (exchange.name === PLAYBOOK_READ && !exchange.output.isError)
      guides.set(JSON.stringify(exchange.args), exchange);

  const current = exchanges.filter(({ call }) => call >= start);
  const latest = current.at(-1);
  const kept = new Set<string>();
  let bytes = 0;
  let omitted = false;
  const keep = (exchange: ToolExchange | undefined, required: boolean) => {
    if (!exchange || kept.has(exchange.id)) return;
    const size =
      jsonBytes(messages[exchange.call]) + jsonBytes(exchange.output);
    if (!required && bytes + size > PHOTO_EVIDENCE_BYTES) {
      omitted ||= exchange.call >= start;
      return;
    }
    bytes += size;
    kept.add(exchange.id);
  };
  for (const exchange of [page, claim, latest]) keep(exchange, true);
  for (const exchange of [...guides.values()].reverse()) keep(exchange, false);
  // Candidate reads are unpublished reasoning: the newest stay while they fit,
  // and saved decisions reload from proposals.
  for (const exchange of current.toReversed()) keep(exchange, false);

  const byId = new Map(exchanges.map((exchange) => [exchange.id, exchange]));
  const projected = messages.map((message, index): Message | undefined => {
    if (message.role === "user" || message.role === "system") return message;
    if (message.role === "toolResult")
      return kept.has(message.toolCallId) &&
        byId.get(message.toolCallId)?.result === index
        ? message
        : undefined;
    if (message.role !== "assistant") return undefined;
    const isKept = (id: string) => kept.has(id) && byId.get(id)?.call === index;
    const made = message.content.filter((part) => part.type === "toolCall");
    if (!made.length) return index >= start && !omitted ? message : undefined;
    if (made.every(({ id }) => isKept(id))) return message;
    // The other parts hold the reasoning a provider pairs with these calls.
    return made.some(({ id }) => isKept(id))
      ? {
          ...message,
          content: message.content.filter(
            (part) => part.type !== "toolCall" || isKept(part.id),
          ),
        }
      : undefined;
  });
  // Keep the initial instructions ahead of the changing reload notice.
  let insertAt = start;
  while (
    messages[insertAt]?.role === "user" ||
    messages[insertAt]?.role === "system"
  )
    insertAt += 1;
  // A kept exchange that spans the boundary must not be split by the notice.
  const boundary = exchanges.reduce(
    (at, { id, call, result }) =>
      kept.has(id) && call < at ? Math.max(at, result + 1) : at,
    insertAt,
  );
  const notice = [
    ...(omitted
      ? [
          page
            ? "The current photo page and the newest complete lookups are retained; earlier unpublished lookups were removed to stay within the model budget. Publish the supported item now with a durable boundary when needed, then reload remaining photos. Do not reconstruct earlier speculative choices from memory."
            : "Only the newest complete lookups are retained; earlier lookups were removed to stay within the model budget. Reload remaining photos before proposing groups.",
        ]
      : []),
    // Without this, a failed replay would leave the request unchanged.
    ...(failedReplays
      ? [
          `${failedReplays} repeated tool calls failed; their earlier successful results are retained.`,
        ]
      : []),
  ];
  return [
    ...projected.slice(0, boundary).filter((message) => message !== undefined),
    ...(page
      ? []
      : [
          reloadPhotoPage(
            messages
              .slice(0, start)
              .filter((message) => message.role === "toolResult").length,
            claim !== undefined,
          ),
        ]),
    ...projected.slice(boundary).filter((message) => message !== undefined),
    ...(notice.length
      ? [
          {
            role: "user" as const,
            timestamp: 0,
            content: notice.join("\n"),
          },
        ]
      : []),
  ];
}

/** Counting the results left out keeps each publication's request distinct. */
const reloadPhotoPage = (
  omittedResults: number,
  claimed: boolean,
): UserMessage => ({
  role: "user",
  timestamp: 0,
  content: `Reload durable photo grouping progress before further work: call run_read run_context with remaining: true and no cursor. It returns only uncovered photos and the saved mutable boundary group. Keep member and settled decisions unchanged.${claimed ? " The retained claim still covers this Run; do not claim again before publishing." : ""} Earlier tool evidence remains in the Run transcript${omittedResults ? ` (${omittedResults} tool results)` : ""}.`,
});
