import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import type { ChatTier, OpenAiEffort } from "@cubby/schemas/values/ai/models";
import {
  getChatModelConfig,
  providerFor,
  supportedChatModelSchema,
  type SupportedChatModel,
  type SupportedEmbeddingModel,
} from "@cubby/schemas/values/ai/models";
import type {
  AiAvoidedUsage,
  AiCostEvidence,
} from "@cubby/schemas/values/ai/pricing";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sha256Hex } from "@cubby/schemas/values/sha256";
/**
 * The one runner for structured AI calls, driven by each feature's declaration
 * in `features.ts` (tier ladder, error surfacing, usage accounting, and
 * application-cache coordination).
 *
 * Structured calls use a synthetic `respond` tool whose parameters are the
 * feature's JSON-Schema-strict schema (forced when supported, or `auto` where
 * a provider requires it) and accept the first matching `respond` call's
 * arguments rather than response text.
 */
import {
  type AssistantMessage,
  type Context,
  type ImageContent,
  type JsonObject,
  type JsonValue,
  type TextContent,
  type Tool,
  type ToolCall,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { z } from "zod";

import { getVerifiedImageRendition } from "~/domains/image/server/repo/image-identification";
import { inspectImageFile } from "~/domains/image/server/repo/image-integrity";
import { prepareEmbeddingText } from "~/lib/embedding-input";
import { findErrorCause } from "~/lib/error-diagnostics";
import type { UnparsedError } from "~/lib/error-utils";
import { nextMailCheck } from "~/lib/household-schedule";
import { analysisImageUrl, originalImageUrl } from "~/lib/image-url";
import { piCallTarget, type PiCallTarget } from "~/server/ai/adapters";
import { withPlanAvailability } from "~/server/ai/budget";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import {
  anyFundingRefusal,
  classifyFundingRefusal,
} from "~/server/ai/funding-refusal";
import { stopForFunding } from "~/server/ai/funding-wait";
import {
  cachedCall,
  type GatewayCallOptions,
  type GatewayMetadata,
} from "~/server/ai/gateway";
import { wrapAiGatewayError } from "~/server/ai/gateway-error";
import {
  type GatewayResponseFailure,
  type GatewayResponseInfo,
  type GatewayResponseWire,
} from "~/server/ai/gateway-request";
import {
  chatAttemptOutcome,
  type ChatRefusedAttemptHandler,
  type ChatRoutingPolicy,
  piTokenUsage,
} from "~/server/ai/pi-providers";
import {
  MODEL_FOR_TIER,
  type AiChatRequest,
  type AiContentPart,
  type AiDocumentPart,
  type AiImagePart,
  type AiMessage,
} from "~/server/ai/policy/feature-identity";
import type {
  AiChatFeature,
  AiStructuredFeature,
} from "~/server/ai/policy/features";
import { declaredRefusal, insideProduce } from "~/server/ai/produce-ledger";
import {
  AiResponseCacheBatch,
  type AiResponseCacheKeyInput,
  type ApplicationCacheStatus,
  withAiResponseCache,
} from "~/server/ai/response-cache";
import {
  type AiRunContext,
  type FeatureUsageOutcome,
  recordApplicationCacheHit,
  recordFeatureUsage,
  type UsageCallContext,
} from "~/server/ai/usage";
import {
  isOurBucketUrl,
  extractKeyFromUrl,
  getR2PublicUrl,
} from "~/server/clients/r2-public-url";
import type { Database } from "~/server/db";
import { WorkDeferredError } from "~/server/errors/work-errors";
import {
  fetchExternalResponse,
  readResponseWithLimit,
} from "~/server/external-fetch";
import { call, traced, Wave } from "~/server/lib/effect-runtime";

import { captureAiInput, preparingAiInputs } from "./evaluation-inputs";
import {
  GatewayProviderStopError,
  gatewayProviderStop,
  isGatewayAdmissionWait,
} from "./gateway-egress-client";
import { modelAskSpecFor, structuredModelInput } from "./model-ask-spec";
import {
  mediaBase64,
  type ResolvedMedia,
  resolvedMedia,
  retainModelMedia,
} from "./model-media";

interface Answered<T> {
  value: T;
  model: SupportedChatModel;
}
const answeredEntry = z.object({
  value: z.unknown(),
  model: supportedChatModelSchema,
});

function describeResponseFailure(failure: GatewayResponseFailure): string {
  return `HTTP ${failure.status} ${failure.statusText}: ${failure.body}`;
}

/**
 * Everything the runner decides before it touches the network, separated out
 * so `run-feature.unit.test.ts` can assert the policy without faking a
 * provider.
 */
interface StructuredRunPlan {
  tier: AiChatFeature["tier"];
  model: SupportedChatModel;
  policy: ChatRoutingPolicy;
  call: GatewayCallOptions;
}

function requestTimeRemaining(deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0)
    throw new Error("Structured AI request exceeded its deadline");
  return remaining;
}

export function planStructuredRun<T = unknown>(
  spec: Pick<
    AiChatFeature,
    "feature" | "model" | "tier" | "cache" | "collectPayload" | "privatePayload"
  >,
  ctx: AiRunContext<T>,
): StructuredRunPlan {
  const metadata: GatewayMetadata = {
    feature: spec.feature,
    operation: ctx.operation,
  };
  // The entity id stays in the usage ledger, never a gateway label.
  if (ctx.entity) metadata.entityKind = ctx.entity.entityKind;

  // Normal structured calls run the tier ladder; a model override runs direct
  // unless funding is constrained, which pins the ladder to that model's route.
  const policy: ChatRoutingPolicy =
    spec.model === MODEL_FOR_TIER[spec.tier]
      ? { mode: "tier", funding: ctx.funding }
      : ctx.funding !== undefined
        ? { mode: "pinned", funding: ctx.funding }
        : { mode: "direct" };
  const defaultTimeout = ctx.ownAsk ? 30_000 : undefined;
  const remaining =
    ctx.requestDeadlineMs === undefined
      ? undefined
      : requestTimeRemaining(ctx.requestDeadlineMs);

  return {
    tier: spec.tier,
    model: spec.model,
    policy,
    call: {
      ...(spec.cache && !spec.privatePayload
        ? cachedCall({ metadata, force: ctx.force })
        : { metadata, skipCache: true }),
      collectPayload: spec.privatePayload ? false : spec.collectPayload,
      ...(spec.privatePayload ? { privatePayload: true } : {}),
      // No member waits on automatic work, so it takes the half-price tier.
      flex: !ctx.interactive,
      requestTimeoutMs:
        remaining === undefined
          ? defaultTimeout
          : Math.min(remaining, defaultTimeout ?? Infinity),
      beforeRequest: ctx.beforeRequest,
      beforePlanRequest: withPlanAvailability(
        ctx.db,
        { model: spec.model },
        ctx.beforePlanRequest,
      ),
    },
  };
}

/** The one seam `run-feature.unit.test.ts` fakes: resolving a model and
 * placing one `complete()` call against it. */
export interface StructuredRunPorts {
  callTarget: (
    model: SupportedChatModel,
    call: GatewayCallOptions,
    policy: ChatRoutingPolicy,
    onRefusedAttempt?: ChatRefusedAttemptHandler,
  ) => PiCallTarget;
}

/** Only a call on these ports reads and stores Answers. */
export const productionStructuredRunPorts: StructuredRunPorts = {
  callTarget: piCallTarget,
};

/**
 * Cap on a rejected candidate's serialized length inside a repair turn, so a
 * large structured output (e.g. a recipe-flow dependency graph) cannot blow
 * the one retry's context budget.
 */
const MAX_REPAIR_PAYLOAD_CHARS = 8000;

/**
 * The follow-up user turn a failed {@link AiRunContext.validate} appends
 * before the one repair call: the issues the validator raised, followed by
 * the rejected answer so the model can see exactly what it produced.
 */
function buildRepairTurn<T>(issues: string[], previousOutput: T): AiMessage {
  const serialized =
    JSON.stringify(previousOutput, null, 2) ?? String(previousOutput);
  const truncated =
    serialized.length > MAX_REPAIR_PAYLOAD_CHARS
      ? `${serialized.slice(0, MAX_REPAIR_PAYLOAD_CHARS)}\n… (truncated)`
      : serialized;

  return {
    role: "user",
    content: `The previous answer failed validation:\n${issues
      .map((issue) => `- ${issue}`)
      .join(
        "\n",
      )}\nReturn a corrected, complete answer.\n\nPrevious answer:\n${truncated}`,
  };
}

// ---------------------------------------------------------------------------
// Images: request builders carry a URL; pi-ai's `ImageContent` is base64
// only, so every image/document part is resolved to bytes right before the
// call.
// ---------------------------------------------------------------------------

/**
 * A generous cap under every provider's own per-image limit. Resolution
 * fetches the whole body into memory (base64 encoding needs the full
 * buffer), so an unbounded source could exhaust a Worker's memory on a
 * single call.
 */
const MAX_AI_IMAGE_BYTES = 20 * 1024 * 1024;

async function readMedia(
  part: AiImagePart | AiDocumentPart,
  db?: Database,
): Promise<ResolvedMedia> {
  let bytes: Uint8Array;
  const sourceUrl =
    part.source.type === "url" &&
    part.type === "image" &&
    isOurBucketUrl(part.source.value)
      ? originalImageUrl(part.source.value)
      : part.source.value;
  if (part.source.type === "inline") {
    if (
      part.source.value.length > Math.ceil(MAX_AI_IMAGE_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(part.source.value)
    )
      throw new Error(
        "Inline AI input exceeds the byte bound or is not base64.",
      );
    bytes = Buffer.from(part.source.value, "base64");
    if (
      bytes.byteLength > MAX_AI_IMAGE_BYTES ||
      Buffer.from(bytes).toString("base64") !== part.source.value
    )
      throw new Error(
        "Inline AI input exceeds the byte bound or has invalid base64 encoding.",
      );
  } else {
    const response = await fetchExternalResponse(sourceUrl);
    if (!response.ok)
      throw new Error(
        `Failed to fetch AI ${part.type} input (HTTP ${response.status} ${response.statusText}): ${part.source.value}`,
      );
    bytes = await readResponseWithLimit(response, MAX_AI_IMAGE_BYTES);
  }
  // Preserve already-normalized evidence exactly. Headers and explicit MIME
  // overrides are not proof of format; only unsupported bytes need conversion.
  let inspected = await inspectImageFile(bytes, "application/octet-stream");
  const supportedImages = [
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
  ];
  if (
    part.type === "image" &&
    !supportedImages.includes(inspected.detectedContentType) &&
    part.source.type === "url"
  ) {
    if (isOurBucketUrl(sourceUrl)) {
      const sourceKey = extractKeyFromUrl(sourceUrl);
      const retained =
        db && sourceKey
          ? await getVerifiedImageRendition(db, {
              sourceKey,
              sourceHash: inspected.sha256,
            })
          : null;
      // AVIF normalization already belongs to the device image pipeline. Do
      // not pay for an unsupported request or repeatedly ask the refusing edge.
      if (!retained && inspected.detectedContentType === "image/avif")
        throw new WorkDeferredError(
          `AI image is waiting for device JPEG normalization (${inspected.sha256})`,
          nextMailCheck(),
          "device",
          "rendition",
        );
      const url = retained
        ? getR2PublicUrl(retained.key)
        : analysisImageUrl(sourceUrl, 2048);
      const response = await fetchExternalResponse(url);
      if (!response.ok)
        throw new Error(
          `Failed to fetch normalized AI image (HTTP ${response.status} ${response.statusText}): ${url}`,
        );
      bytes = await readResponseWithLimit(response, MAX_AI_IMAGE_BYTES);
      inspected = await inspectImageFile(bytes, "application/octet-stream");
      if (retained && inspected.sha256 !== retained.sha256)
        throw new Error(
          "Retained AI image bytes do not match their recorded hash",
        );
    }
  }
  const mimeType = inspected.detectedContentType;
  if (
    part.type === "document"
      ? mimeType !== "application/pdf"
      : !supportedImages.includes(mimeType)
  )
    throw new Error(`Unsupported AI ${part.type} input format: ${mimeType}`);
  return {
    content: {
      type: "image",
      data: mediaBase64(bytes),
      mimeType,
    },
    sha256: inspected.sha256,
  };
}

/**
 * A part's checked bytes, read once however many tiers and hashes use them.
 * A URL is read each time it is asked for: what it serves can change between
 * calls. Admission turns it into the inline part every later step uses.
 */
function resolveMedia(
  part: AiImagePart | AiDocumentPart,
  db?: Database,
): Promise<ResolvedMedia> {
  const known = resolvedMedia.get(part);
  if (known) return known;
  if (part.source.type === "url") return readMedia(part, db);
  const reading = readMedia(part, db);
  resolvedMedia.set(part, reading);
  // A failed read is tried again.
  reading.catch(() => resolvedMedia.delete(part));
  return reading;
}

/**
 * A request's media as the provider receives it (`sent`) and as the
 * application cache keys it (`keyed`). Admission can select a retained JPEG
 * for an original, so media is keyed by actual admitted bytes, not a source URL.
 */
export async function identifyMedia(
  request: AiChatRequest,
  db?: Database,
): Promise<{ sent: AiChatRequest; keyed: AiChatRequest }> {
  const sent: AiMessage[] = [];
  const keyed: AiMessage[] = [];
  for (const message of request.messages) {
    if (isTextOnlyContent(message.content)) {
      sent.push(message);
      keyed.push(message);
      continue;
    }
    const sentParts: AiContentPart[] = [];
    const keyedParts: AiContentPart[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        sentParts.push(part);
        keyedParts.push(part);
        continue;
      }
      const resolved = await resolveMedia(part, db);
      const { data: value, mimeType } = resolved.content;
      const inline = {
        ...part,
        source: { type: "inline" as const, value, mimeType },
      };
      resolvedMedia.set(inline, Promise.resolve(resolved));
      sentParts.push(inline);
      keyedParts.push({
        ...inline,
        source: {
          ...inline.source,
          value: `sha256:${await sha256Hex(value)}`,
        },
      });
    }
    sent.push({ ...message, content: sentParts });
    keyed.push({ ...message, content: keyedParts });
  }
  return {
    sent: { ...request, messages: sent },
    keyed: { ...request, messages: keyed },
  };
}

/** `content is string` is the one shape `allowInTypeGuards` recognizes as a
 * type guard, so the `typeof` narrowing this needs lives in its own
 * predicate function rather than inline. */
function isTextOnlyContent(content: AiMessage["content"]): content is string {
  return typeof content === "string";
}

async function toPiMessages(
  messages: readonly AiMessage[],
  db?: Database,
): Promise<UserMessage[]> {
  const result: UserMessage[] = [];
  for (const message of messages) {
    if (isTextOnlyContent(message.content)) {
      result.push({
        role: "user",
        content: message.content,
        timestamp: Date.now(),
      });
      continue;
    }
    const content: (TextContent | ImageContent)[] = [];
    for (const part of message.content) {
      content.push(
        part.type === "text"
          ? { type: "text", text: part.content }
          : (await resolveMedia(part, db)).content,
      );
    }
    result.push({ role: "user", content, timestamp: Date.now() });
  }
  return result;
}

// ---------------------------------------------------------------------------
// The forced `respond` tool: the feature's Zod schema, verbatim as its tool
// parameters. `constrainedSampling: {type: "json_schema", strict: "prefer"}`
// asks pi-ai itself to send it in each provider's strict dialect — pi-ai's
// `makeStrictJsonSchema` (`@earendil-works/pi-ai/api/constrained-sampling`)
// already does exactly the transform the removed TanStack OpenAI adapter
// used to hand-roll
// (every property required, an optional property's type widened with
// `null`, `additionalProperties: false`), with "prefer" falling back to a
// plain tool call when a provider can't honor it (e.g. the schema has a
// `$ref`, which strict mode rejects). This module still has to know which
// properties strict mode *would* widen, independent of whether a given call
// ends up strict: {@link stripSyntheticNulls} needs those paths to tell "the
// model omitted this" apart from "this field is genuinely nullable" in the
// answer that comes back. Memoized per schema since every feature's schema
// is a module-level singleton.
// ---------------------------------------------------------------------------

export const RESPOND_TOOL_NAME = "respond";

/**
 * The narrow subset of JSON Schema this module actually has to walk:
 * `$ref`/`$defs` resolution, the union keywords, array `items`, and object
 * `properties`/`required`. `z.toJSONSchema()`'s output carries many more
 * keywords (`description`, `enum`, `format`, …) that this never reads;
 * `looseObject` keeps them on the parsed value — unchanged — rather than
 * stripping them, since the parsed value is also the exact object handed to
 * the provider as the tool's `parameters`.
 */
interface AiJsonSchemaNode {
  $ref?: string;
  type?: string | string[];
  items?: AiJsonSchemaNode;
  properties?: Record<string, AiJsonSchemaNode>;
  required?: string[];
  anyOf?: AiJsonSchemaNode[];
  oneOf?: AiJsonSchemaNode[];
  allOf?: AiJsonSchemaNode[];
  $defs?: Record<string, AiJsonSchemaNode>;
  const?: JsonValue;
  enum?: JsonValue[];
}

const aiJsonSchemaNode: z.ZodType<AiJsonSchemaNode> = z.lazy(() =>
  z.looseObject({
    $ref: z.string().optional(),
    type: z.union([z.string(), z.array(z.string())]).optional(),
    items: aiJsonSchemaNode.optional(),
    properties: z.record(z.string(), aiJsonSchemaNode).optional(),
    required: z.array(z.string()).optional(),
    anyOf: z.array(aiJsonSchemaNode).optional(),
    oneOf: z.array(aiJsonSchemaNode).optional(),
    allOf: z.array(aiJsonSchemaNode).optional(),
    $defs: z.record(z.string(), aiJsonSchemaNode).optional(),
    const: z.json().optional(),
    enum: z.array(z.json()).optional(),
  }),
);

/** Whether the original Zod-generated schema already accepts a literal null. */
function schemaAcceptsNull(
  schema: AiJsonSchemaNode,
  defs: Readonly<Record<string, AiJsonSchemaNode>>,
  activeRefs: Set<string> = new Set(),
): boolean {
  if (schema.$ref !== undefined) {
    const name = schema.$ref.replace(/^#\/\$defs\//, "");
    const target = defs[name];
    if (!target || activeRefs.has(name)) return false;
    activeRefs.add(name);
    const accepts = schemaAcceptsNull(target, defs, activeRefs);
    activeRefs.delete(name);
    return accepts;
  }
  if (typeof schema.type === "string" && schema.type !== "null") return false;
  if (Array.isArray(schema.type) && !schema.type.includes("null")) return false;
  if (Object.hasOwn(schema, "const") && schema.const !== null) return false;
  if (schema.enum && !schema.enum.includes(null)) return false;
  const accepts = (branch: AiJsonSchemaNode) =>
    schemaAcceptsNull(branch, defs, activeRefs);
  return (
    (!schema.anyOf || schema.anyOf.some(accepts)) &&
    (!schema.oneOf || schema.oneOf.filter(accepts).length === 1) &&
    (!schema.allOf || schema.allOf.every(accepts))
  );
}

/** Records paths where pi-ai strict sampling introduces null for omission. */
function collectOptionalPaths(
  schema: AiJsonSchemaNode,
  path: string,
  optionalPaths: Set<string>,
  defs: Readonly<Record<string, AiJsonSchemaNode>>,
  activeRefs: Set<string>,
): void {
  if (schema.$ref !== undefined) {
    const name = schema.$ref.replace(/^#\/\$defs\//, "");
    if (activeRefs.has(name)) return;
    activeRefs.add(name);
    const target = defs[name];
    if (target)
      collectOptionalPaths(target, path, optionalPaths, defs, activeRefs);
    activeRefs.delete(name);
    return;
  }
  for (const branch of [
    ...(schema.anyOf ?? []),
    ...(schema.oneOf ?? []),
    ...(schema.allOf ?? []),
  ]) {
    collectOptionalPaths(branch, path, optionalPaths, defs, activeRefs);
  }
  if (schema.items) {
    collectOptionalPaths(
      schema.items,
      `${path}[]`,
      optionalPaths,
      defs,
      activeRefs,
    );
  }
  if (schema.properties) {
    const required = new Set(schema.required ?? []);
    for (const [key, sub] of Object.entries(schema.properties)) {
      const childPath = path ? `${path}.${key}` : key;
      if (!required.has(key) && !schemaAcceptsNull(sub, defs))
        optionalPaths.add(childPath);
      collectOptionalPaths(sub, childPath, optionalPaths, defs, activeRefs);
    }
  }
}

/** `value is JsonObject` is the one shape `allowInTypeGuards` recognizes as
 * a type guard, so the representation check this needs lives in its own
 * predicate function rather than an inline `typeof`. */
function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && !Array.isArray(value) && typeof value === "object";
}

/**
 * Undoes the stand-in strict mode sends a model for "omitted": deletes a key
 * whose value is `null` at a path {@link collectOptionalPaths} recorded as
 * optional-only, so `spec.schema.parse()` sees an absent optional field
 * rather than a `null` its own (un-widened) Zod shape would reject. A path
 * not in `optionalPaths` is left untouched — a genuinely nullable field
 * keeps its `null`.
 */
function stripSyntheticNulls(
  value: JsonValue,
  path: string,
  optionalPaths: ReadonlySet<string>,
): JsonValue {
  if (Array.isArray(value)) {
    return value.map((item) =>
      stripSyntheticNulls(item, `${path}[]`, optionalPaths),
    );
  }
  if (isJsonObject(value)) {
    const result: JsonObject = {};
    for (const [key, sub] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      if (sub === null && optionalPaths.has(childPath)) continue;
      result[key] = stripSyntheticNulls(sub, childPath, optionalPaths);
    }
    return result;
  }
  return value;
}

interface RespondTool {
  tool: Tool;
  optionalPaths: Set<string>;
}

const respondToolCache = new WeakMap<z.ZodType, RespondTool>();

function respondToolFor(schema: z.ZodType): RespondTool {
  const cached = respondToolCache.get(schema);
  if (cached) return cached;

  // Parsed at the boundary where the dynamically-generated schema becomes a
  // domain value this module actually walks; `$schema` (the generated
  // dialect marker) is the one key callers never want on the wire.
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, {
    // Strict constrained sampling rejects string length bounds on some
    // providers (Anthropic 400s the whole request), and pi-ai still sends
    // such a schema strict. Zod enforces the bounds on the answer.
    override: ({ jsonSchema: node }) => {
      delete node.minLength;
      delete node.maxLength;
    },
  });
  const jsonSchema = aiJsonSchemaNode.parse(rest);
  const optionalPaths = new Set<string>();
  collectOptionalPaths(
    jsonSchema,
    "",
    optionalPaths,
    jsonSchema.$defs ?? {},
    new Set(),
  );

  const tool: Tool = {
    name: RESPOND_TOOL_NAME,
    description: "Return the final structured answer.",
    // Plain, cloneable JSON Schema: pi-ai `structuredClone`s strict tool
    // parameters. The runner validates the answer with the feature's Zod schema.
    parameters: jsonSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
  };
  const built: RespondTool = { tool, optionalPaths };
  respondToolCache.set(schema, built);
  return built;
}

/**
 * The application-cache identity of one structured call: everything that
 * shapes the provider request. Provider options derive from the model,
 * `maxTokens` and `effort`; the respond tool carries the output schema.
 */
export function structuredCacheKeyInput(
  spec: Pick<
    AiStructuredFeature<unknown>,
    "feature" | "model" | "promptVersion" | "tier" | "maxTokens" | "effort"
  > & { schema: z.ZodType },
  request: AiChatRequest,
): AiResponseCacheKeyInput {
  const keyInput: AiResponseCacheKeyInput = {
    feature: spec.feature,
    model: spec.model,
    promptVersion: spec.promptVersion,
    tier: spec.tier,
    maxTokens: spec.maxTokens,
    outputSchema: respondToolFor(spec.schema).tool.parameters,
    request,
  };
  if (spec.effort !== undefined) keyInput.effort = spec.effort;
  return keyInput;
}

class MissingForcedToolCallError extends Error {}

/**
 * Place one call: resolve the model, force the `respond` tool, and parse its
 * arguments against `schema`. Throws on a non-`toolUse`/missing-call result
 * (including `stopReason: "error"`/`"aborted"`, which pi-ai never throws —
 * it reports them on the resolved message) so callers keep one error path.
 */
async function placeStructuredCall<T>(args: {
  ports: StructuredRunPorts;
  model: SupportedChatModel;
  call: GatewayCallOptions;
  policy: ChatRoutingPolicy;
  onRefusedAttempt?: ChatRefusedAttemptHandler;
  request: AiChatRequest;
  db?: Database;
  schema: z.ZodType<T>;
  maxTokens: number;
  effort?: OpenAiEffort;
  signal?: AbortSignal;
  /** Receives the response before validation, which may still reject it. */
  onResponse: (message: AssistantMessage) => void;
}): Promise<{ value: T; message: AssistantMessage }> {
  const { tool, optionalPaths } = respondToolFor(args.schema);
  const target = args.ports.callTarget(
    args.model,
    args.call,
    args.policy,
    args.onRefusedAttempt,
  );
  const context: Context = {
    // Claude thinking models take tool_choice "auto" (a forced choice 400s),
    // so the instruction carries the requirement.
    systemPrompt: [
      ...args.request.systemPrompts,
      `Give your final answer only by calling the ${tool.name} tool.`,
    ].join("\n\n"),
    messages: await toPiMessages(args.request.messages, args.db),
    tools: [tool],
  };
  args.signal?.throwIfAborted();
  const message = await target.complete(context, {
    maxTokens: args.maxTokens,
    structured: { toolName: tool.name, effort: args.effort },
    ...(args.signal && { signal: args.signal }),
  });
  args.onResponse(message);
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    throw new Error(
      message.errorMessage ??
        `AI request ended with stopReason "${message.stopReason}"`,
    );
  }
  const toolCall = message.content.find(
    (block): block is ToolCall =>
      block.type === "toolCall" && block.name === tool.name,
  );
  if (!toolCall) {
    throw new MissingForcedToolCallError(
      `Expected a forced "${tool.name}" tool call but got stopReason "${message.stopReason}"`,
    );
  }
  const stripped = stripSyntheticNulls(toolCall.arguments, "", optionalPaths);
  return { value: args.schema.parse(stripped), message };
}

/** A response's token classes and gateway verdict, as one usage outcome. */
function messageUsage(
  message: AssistantMessage,
  gateway: GatewayResponseInfo | undefined,
) {
  return {
    ...piTokenUsage(message),
    gatewayLogId: gateway?.gatewayLogId,
    gatewayCacheStatus: gateway?.gatewayCacheStatus,
  } satisfies Partial<FeatureUsageOutcome>;
}

/**
 * Place one structured call for `spec`, record its usage row from the
 * `AssistantMessage`'s own usage, and parse the forced tool call's
 * arguments against `spec.schema`.
 *
 * When `ctx.validate` rejects an answer, the next tier repairs it, and a call
 * whose last tier is rejected throws. See {@link AiRunContext.validate}. With a
 * database, only an accepted answer is stored and replayed.
 */
export function runStructuredFeature<T>(
  spec: AiStructuredFeature<T>,
  request: AiChatRequest,
  ctx: AiRunContext<T>,
  ports: StructuredRunPorts = productionStructuredRunPorts,
): Promise<T> {
  return traceStructured(
    spec,
    "ai.structured",
    { feature: spec.feature, operation: ctx.operation },
    async () => {
      if (ctx.requestDeadlineMs === undefined)
        return structuredFeature(spec, request, ctx, ports);

      const remaining = requestTimeRemaining(ctx.requestDeadlineMs);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const failure = new Error(
            "Structured AI request exceeded its deadline",
          );
          controller.abort(failure);
          reject(failure);
        }, remaining);
      });
      try {
        const answer = await Promise.race([
          structuredFeature(spec, request, ctx, ports, controller.signal),
          deadline,
        ]);
        requestTimeRemaining(ctx.requestDeadlineMs);
        return answer;
      } finally {
        clearTimeout(timer);
      }
    },
  );
}

const PRIVATE_REQUEST_FAILURE = "Private structured AI request failed.";

function traceStructured<T>(
  spec: Pick<AiChatFeature, "privatePayload">,
  name: string,
  attributes: Record<string, string>,
  work: () => Promise<T>,
): Promise<T> {
  return traced(name, attributes, async () => {
    try {
      return await work();
    } catch (error) {
      if (!spec.privatePayload) throw error;
      // Provider and schema errors can echo request or response content.
      const safeError = new Error(PRIVATE_REQUEST_FAILURE);
      if (error instanceof Error && unusableAnswers.has(error))
        unusableAnswers.add(safeError);
      throw safeError;
    }
  });
}

function terminalConfigurationStop(
  responseFailure: GatewayResponseFailure | undefined,
): GatewayProviderStopError | undefined {
  if (responseFailure) {
    const stop = gatewayProviderStop(
      responseFailure.status,
      responseFailure.body,
    );
    return stop?.kind === "configuration" ? stop : undefined;
  }
  return findErrorCause(
    declaredRefusal(),
    (cause): cause is GatewayProviderStopError =>
      cause instanceof GatewayProviderStopError &&
      cause.kind === "configuration",
  );
}

function terminalFundingRefusalFor(input: {
  funding: AiRunContext["funding"];
  attemptOutcome: ReturnType<typeof chatAttemptOutcome> | undefined;
  responseFailure: GatewayResponseFailure | undefined;
  responseWire: GatewayResponseWire | undefined;
  error: unknown;
}) {
  if (input.attemptOutcome !== undefined) return input.attemptOutcome.refusal;
  const specificFunding =
    input.funding && input.funding !== "included" ? input.funding : undefined;
  if (input.responseFailure !== undefined) {
    return specificFunding
      ? classifyFundingRefusal({
          funding: specificFunding,
          status: input.responseFailure.status,
          text: input.responseFailure.body,
        })
      : anyFundingRefusal({
          status: input.responseFailure.status,
          text: input.responseFailure.body,
        });
  }
  if (input.responseWire !== undefined) return null;
  const text = getErrorMessage(input.error);
  return specificFunding
    ? classifyFundingRefusal({ funding: specificFunding, text })
    : anyFundingRefusal({ text });
}

async function structuredFeature<T>(
  spec: AiStructuredFeature<T>,
  request: AiChatRequest,
  ctx: AiRunContext<T>,
  ports: StructuredRunPorts,
  signal?: AbortSignal,
): Promise<T> {
  if (!spec.privatePayload) await captureAiInput(spec, ctx.operation, request);
  if (preparingAiInputs()) {
    if (spec.feature !== "selection-overflow")
      throw new Error("Only field selection supports input-only preparation");
    return spec.schema.parse({
      selectedId: null,
      confidence: "low",
      reasoning: "Input preparation",
    });
  }
  if (
    ctx.db &&
    !ctx.ownAsk &&
    !spec.privatePayload &&
    !insideProduce() &&
    ports === productionStructuredRunPorts
  ) {
    const media = await identifyMedia(request, ctx.db);
    const stored = await withDirectAnswer(
      ctx.db,
      {
        ...modelAskSpecFor(spec),
        // The tier ladder validates and repairs, so only an accepted answer is stored.
        async produce() {
          let model = spec.model;
          let details: { raw: string; tier: string } | undefined;
          const value = await runStructuredFeature(
            spec,
            media.sent,
            {
              ...ctx,
              applicationCache: false,
              onProduced: (response) => {
                details = response;
                ctx.onProduced?.(response);
              },
              onAnswered: (answered) => {
                model = answered;
              },
            },
            ports,
          );
          return {
            output: { value: z.json().parse(value), model },
            model,
            tier: spec.tier,
            ...details,
          };
        },
      },
      await retainModelMedia(
        structuredModelInput(spec, media.sent, ctx.answerRevision),
      ),
      {
        runId: ctx.runId,
        record: ctx.entity
          ? { entity: ctx.entity.entityKind, id: ctx.entity.entityId }
          : undefined,
        force: ctx.force,
        // The caller's rules can change under a stored answer's unchanged question.
        accepts: ({ value }) => {
          const parsed = spec.schema.safeParse(value);
          return parsed.success && (ctx.validate?.(parsed.data).ok ?? true);
        },
      },
    );
    const model = supportedChatModelSchema.safeParse(stored.model);
    if (model.success) ctx.onAnswered?.(model.data);
    return spec.schema.parse(stored.value);
  }
  const placeCall = async (
    callRequest: AiChatRequest,
    plan: StructuredRunPlan,
    callCtx: UsageCallContext & {
      applicationCacheStatus?: ApplicationCacheStatus;
    },
    recordUsage: (usage: AiAvoidedUsage) => void,
  ): Promise<Answered<T>> => {
    signal?.throwIfAborted();
    let responseFailure: GatewayResponseFailure | undefined;
    const recoveredFailures: GatewayResponseFailure[] = [];
    // Unknown until the transport selects itself before the request leaves.
    let transport: AiUsageTransport = "unknown";
    let response: AssistantMessage | undefined;
    // pi-ai may retry inside one call; the last response is the answer's.
    let gateway: GatewayResponseInfo | undefined;
    let responseWire: GatewayResponseWire | undefined;
    const call: GatewayCallOptions = {
      ...plan.call,
      onErrorResponse: (failure) => {
        responseFailure = failure;
      },
      onResponse: (info, wire) => {
        gateway = info;
        responseWire = wire;
        if (wire && wire.status >= 200 && wire.status < 300)
          responseFailure = undefined;
      },
      onTransport: (selected) => {
        transport = selected;
        responseWire = undefined;
        responseFailure = undefined;
      },
    };
    let startedAt = performance.now();
    // The funding ladder may answer with another model than the tier's.
    const answeredBy = (message: AssistantMessage | undefined) => {
      const answered = supportedChatModelSchema.safeParse(message?.model);
      return answered.success ? answered.data : plan.model;
    };
    const onRefusedAttempt: ChatRefusedAttemptHandler | undefined =
      plan.policy.mode === "direct"
        ? undefined
        : async (refused, attemptOutcome) => {
            const failure = spec.privatePayload
              ? undefined
              : responseFailure
                ? describeResponseFailure(responseFailure)
                : refused.errorMessage;
            if (responseFailure) recoveredFailures.push(responseFailure);
            responseFailure = undefined;
            responseWire = undefined;
            // Local pre-send refusals are suppressed inside `recordFeatureUsage`.
            if (callCtx.db)
              await recordFeatureUsage(
                { ...spec, tier: plan.tier, model: attemptOutcome.model },
                callCtx,
                {
                  ...messageUsage(refused, gateway),
                  funding: attemptOutcome.funding,
                  httpStatus: attemptOutcome.status,
                  refusal: attemptOutcome.refusal,
                  transport,
                  durationMs: Math.round(performance.now() - startedAt),
                  status: "failed",
                  failure,
                  applicationCacheStatus: callCtx.applicationCacheStatus,
                },
              );
            // The next attempt selects its own transport; a refusal before it
            // does (paid admission) must not inherit this one's.
            gateway = undefined;
            transport = "unknown";
            startedAt = performance.now();
          };
    try {
      const { value, message } = await placeStructuredCall({
        ports,
        model: plan.model,
        call,
        policy: plan.policy,
        onRefusedAttempt,
        request: callRequest,
        db: ctx.db,
        schema: spec.schema,
        maxTokens: spec.maxTokens,
        effort: spec.effort,
        signal,
        onResponse: (message) => {
          response = message;
        },
      });
      const attemptOutcome = chatAttemptOutcome(message);
      const answeredModel = attemptOutcome?.model ?? answeredBy(message);
      const usage = messageUsage(message, gateway);
      recordUsage(usage);
      if (callCtx.db) {
        await recordFeatureUsage(
          { ...spec, tier: plan.tier, model: answeredModel },
          callCtx,
          {
            ...usage,
            funding: attemptOutcome?.funding,
            httpStatus: attemptOutcome?.status,
            refusal: attemptOutcome?.refusal,
            transport,
            durationMs: Math.round(performance.now() - startedAt),
            applicationCacheStatus: callCtx.applicationCacheStatus,
          },
        );
      }
      if (!spec.privatePayload)
        ctx.onProduced?.({ raw: JSON.stringify(message), tier: plan.tier });
      return { value, model: answeredModel };
    } catch (error) {
      const attemptOutcome = response
        ? chatAttemptOutcome(response)
        : undefined;
      // A failed call is still a call on its transport — a connected ChatGPT
      // plan's failure stays `chatgpt` even when no response ever arrived —
      // and a response the forced tool call or schema rejected was still
      // billed, so its usage stays on the row.
      if (!isGatewayAdmissionWait(error) || response || gateway)
        await recordFeatureUsage(
          {
            ...spec,
            tier: plan.tier,
            model: attemptOutcome?.model ?? answeredBy(response),
          },
          callCtx,
          {
            transport,
            funding: attemptOutcome?.funding,
            httpStatus: attemptOutcome?.status ?? responseFailure?.status,
            refusal: attemptOutcome?.refusal,
            durationMs: Math.round(performance.now() - startedAt),
            status: "failed",
            failure: spec.privatePayload
              ? undefined
              : responseFailure
                ? describeResponseFailure(responseFailure)
                : getErrorMessage(error),
            ...(response
              ? messageUsage(response, gateway)
              : {
                  gatewayLogId: gateway?.gatewayLogId,
                  gatewayCacheStatus: gateway?.gatewayCacheStatus,
                }),
            applicationCacheStatus: callCtx.applicationCacheStatus,
          },
        );
      const answered = attemptOutcome?.model ?? answeredBy(response);
      const model = getChatModelConfig(answered);
      const configurationStop = terminalConfigurationStop(responseFailure);
      const failure = wrapAiGatewayError(
        configurationStop ?? error,
        {
          model: answered,
          provider: model.provider,
          route: attemptOutcome?.route ?? model.gatewayProvider,
          feature: spec.feature,
          operation: ctx.operation,
          gatewayLogId: gateway?.gatewayLogId,
          recoveredFailures,
          responseWire,
        },
        responseFailure,
      );
      // ADR 0045: when every eligible funding source refuses, pause background
      // work for the next window. Authoritative attempt/wire verdicts prevent
      // 500/401 quota prose or recovered earlier rungs from pausing the Run.
      const terminalFundingRefusal = terminalFundingRefusalFor({
        funding: ctx.funding,
        attemptOutcome,
        responseFailure,
        responseWire,
        error,
      });
      // Only pause the household Run/work when the full eligible ladder was
      // exhausted — a caller pinned to one specific source (such as cloud
      // image description retrying across sources) handles its own fallback.
      const ladderExhausted =
        ctx.funding === undefined || ctx.funding === "included";
      if (
        ctx.db &&
        ladderExhausted &&
        terminalFundingRefusal &&
        !ctx.softFundingFailure
      )
        throw await stopForFunding(
          ctx.db,
          ctx.runId,
          spec.privatePayload ? PRIVATE_REQUEST_FAILURE : failure.message,
        );
      if (
        error instanceof z.ZodError ||
        error instanceof MissingForcedToolCallError
      )
        unusableAnswers.add(failure);
      throw failure;
    }
  };

  const validate = (value: unknown): T => {
    const parsed = spec.schema.parse(value);
    const checked = ctx.validate?.(parsed);
    if (checked && !checked.ok)
      throw new Error(
        `Structured output for "${spec.feature}" is invalid: ${checked.issues.join("; ")}`,
      );
    return parsed;
  };
  const cached =
    spec.cache &&
    !spec.privatePayload &&
    ports === productionStructuredRunPorts &&
    ctx.applicationCache !== false;
  const media = cached
    ? await identifyMedia(request, ctx.db)
    : { sent: request, keyed: request };
  let hitModel: SupportedChatModel | undefined;
  let reportedUsage: AiAvoidedUsage | undefined;
  const answer = await withAiResponseCache<Answered<T>>({
    enabled: cached,
    force: ctx.force,
    keyInput: structuredCacheKeyInput(spec, media.keyed),
    // Entries carry their answering model; an older bare value fails this
    // parse and is recomputed once.
    validate: (cached) => {
      const entry = answeredEntry.parse(cached);
      hitModel = entry.model;
      return { value: validate(entry.value), model: entry.model };
    },
    // A replayed answer is booked under the model that originally produced it.
    onHit: (durationMs, avoidedUsage) => {
      if (avoidedUsage) reportedUsage = avoidedUsage;
      return recordApplicationCacheHit(
        { ...spec, model: hitModel ?? spec.model },
        ctx,
        durationMs,
        avoidedUsage,
      );
    },
    compute: async (applicationCacheStatus, recordUsage) => {
      const callContext = { ...ctx, applicationCacheStatus };
      // Fast first (or `ctx.minTier` when a caller explicitly escalates); each
      // stronger tier up to the declared one answers once, only after an
      // unusable or invalid answer (ADR 0027).
      const ladder = escalationLadder(spec, Boolean(ctx.validate), ctx.minTier);
      let issues: { list: string[]; value: unknown } | undefined;
      // The cache prices replayed usage at the answering model's rates, so
      // it keeps only the answering attempt's tokens: earlier tiers' tokens
      // priced at a stronger tier would overstate the avoided cost.
      let answering: AiAvoidedUsage | undefined;
      const keep = (usage: AiAvoidedUsage) => {
        answering = {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          ...(usage.cacheReadTokens !== undefined
            ? { cacheReadTokens: usage.cacheReadTokens }
            : {}),
          ...(usage.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: usage.cacheWriteTokens }
            : {}),
        };
      };
      const answered = (result: Answered<T>) => {
        if (answering) {
          recordUsage(answering);
          reportedUsage = answering;
        }
        return result;
      };
      for (const [index, tier] of ladder.entries()) {
        signal?.throwIfAborted();
        const last = index === ladder.length - 1;
        const attempt =
          tier === spec.tier
            ? spec
            : { ...spec, tier, model: MODEL_FOR_TIER[tier] };
        const attemptContext =
          index === 0 ? callContext : { ...callContext, force: true };
        let result: Answered<T>;
        try {
          result = await traceStructured(
            spec,
            "ai.call",
            { model: attempt.model, tier },
            () =>
              placeCall(
                issues
                  ? {
                      systemPrompts: media.sent.systemPrompts,
                      messages: [
                        ...media.sent.messages,
                        buildRepairTurn(issues.list, issues.value),
                      ],
                    }
                  : media.sent,
                planStructuredRun(attempt, attemptContext),
                attemptContext,
                keep,
              ),
          );
        } catch (error) {
          if (last || !(error instanceof Error) || !unusableAnswers.has(error))
            throw error;
          continue;
        }
        if (!ctx.validate) return answered(result);
        const validation = ctx.validate(result.value);
        if (validation.ok) return answered(result);
        if (last)
          throw new Error(
            `Structured output for "${spec.feature}" is invalid after ${ladder.length} attempts: ${validation.issues.join("; ")}`,
          );
        issues = { list: validation.issues, value: result.value };
      }
      throw new Error(`No model tier answered "${spec.feature}"`);
    },
  });
  signal?.throwIfAborted();
  ctx.onAnswered?.(answer.model);
  if (reportedUsage) ctx.onUsage?.(reportedUsage);
  return answer.value;
}

/** Failed answers a stronger tier may repair: no forced call, or schema-invalid. */
const unusableAnswers = new WeakSet<object>();

const ESCALATION_TIERS = ["fast", "standard", "quality"] as const;

/**
 * The tiers one structured call may use, cheapest first (or starting at
 * `minTier`), up to its declared tier. A pinned model (an evaluation comparing
 * models) and a declared model of a single tier keep one attempt, plus their own
 * repair when `repairable`.
 */
function escalationLadder(
  spec: Pick<AiChatFeature, "tier" | "model">,
  repairable: boolean,
  minTier?: ChatTier,
): AiChatFeature["tier"][] {
  const top = ESCALATION_TIERS.indexOf(spec.tier);
  const single = repairable ? [spec.tier, spec.tier] : [spec.tier];
  if (top < 1 || spec.model !== MODEL_FOR_TIER[spec.tier]) return single;
  const start = minTier ? Math.max(0, ESCALATION_TIERS.indexOf(minTier)) : 0;
  if (start >= top) return single;
  return ESCALATION_TIERS.slice(start, top + 1);
}

/** What an embedding call reports while its request is in flight. */
export type EmbeddingObservers = Required<
  Pick<GatewayCallOptions, "onTransport" | "onResponse">
>;

/** One provider request's vectors, in input order, and its prompt tokens. */
type PlacedEmbeddings = { vectors: number[][]; inputTokens: number | null };

/**
 * Embed `texts` through the application cache, one entry per distinct text.
 * The misses share one provider request with one usage row; each hit
 * records its own cache-hit row. The feature is a plain `{feature, model}`
 * because embedding callers name their own label (search queries and entity
 * refresh share the runner, not the label); entries are shared across labels.
 */
export async function runEmbeddingFeature(
  spec: { feature: string; model: SupportedEmbeddingModel },
  args: {
    texts: readonly string[];
    /** Requested vector length; part of every entry's identity. */
    dimensions: number;
    cache: boolean;
    /** Places one request for `texts`; the runner restores input order. */
    embed: (
      texts: string[],
      observers: EmbeddingObservers,
    ) => Promise<{
      embeddings: { index: number; vector: number[] }[];
      usage?: { promptTokens?: number | null; totalTokens?: number | null };
      costEvidence?: AiCostEvidence;
    }>;
  },
  ctx: AiRunContext,
): Promise<number[][]> {
  const usageCtx = ctx.db ? ctx : null;
  const preparedTexts = await Promise.all(
    args.texts.map((text) => prepareEmbeddingText(text, spec.model)),
  );
  const texts = [...new Set(preparedTexts)];
  const vector = z
    .array(z.number().finite())
    .length(
      args.dimensions,
      `Embedding dimension mismatch: expected ${args.dimensions} values`,
    );
  const cache = new AiResponseCacheBatch(texts.length);
  // The claimed misses share one request, in text order. Each keeps its even
  // share of the tokens: what a later hit on it avoids.
  const misses = new Wave<
    { index: number },
    { vector: number[]; inputTokens: number | null }
  >("ai.embedding.wave", texts.length, (asked) =>
    call(async () => {
      const ordered = [...asked].sort(
        (left, right) => left.index - right.index,
      );
      const { vectors, inputTokens } = await placeEmbeddings(
        spec,
        args,
        ctx,
        usageCtx,
        ordered.map(({ index }) => texts[index]!),
      );
      for (const placedVector of vectors) vector.parse(placedVector);
      const share =
        inputTokens === null ? null : Math.round(inputTokens / asked.length);
      const vectorByIndex = new Map(
        ordered.map(({ index }, position) => [index, vectors[position]!]),
      );
      return asked.map(({ index }) => ({
        vector: vectorByIndex.get(index)!,
        inputTokens: share,
      }));
    }),
  );
  // Settle every text before throwing: a sibling miss's paid vectors must be
  // stored before a Job defers on a busy key and its Worker ends.
  const settled = await Promise.allSettled(
    texts.map((text, index) =>
      withAiResponseCache({
        enabled: args.cache,
        batch: { batch: cache, index },
        force: ctx.force,
        keyInput: {
          feature: "embedding",
          model: spec.model,
          promptVersion: "1",
          embedding: { text, dimensions: args.dimensions },
        },
        validate: (value) => vector.parse(value),
        onWait: () => misses.pass(index),
        onHit: async (durationMs, avoided) => {
          misses.pass(index);
          if (usageCtx)
            await recordApplicationCacheHit(
              spec,
              usageCtx,
              durationMs,
              avoided,
            );
        },
        compute: async (_status, recordUsage) => {
          const miss = await misses.ask(index, { index });
          recordUsage({ inputTokens: miss.inputTokens, outputTokens: null });
          return miss.vector;
        },
      }).finally(() => {
        cache.ready(index);
        misses.pass(index);
      }),
    ),
  );
  const failures: UnparsedError[] = settled.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length) {
    const deferred = failures.find(
      (error): error is WorkDeferredError => error instanceof WorkDeferredError,
    );
    if (deferred && deferred.cause == null)
      deferred.cause = failures.find(
        (error) => !(error instanceof WorkDeferredError),
      );
    throw deferred ?? failures[0];
  }
  const vectors = settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const byText = new Map(texts.map((text, index) => [text, vectors[index]!]));
  return preparedTexts.map((text) => byText.get(text)!);
}

/** Place one embedding request and record its usage row. */
async function placeEmbeddings(
  spec: { feature: string; model: SupportedEmbeddingModel },
  args: Parameters<typeof runEmbeddingFeature>[1],
  ctx: Parameters<typeof runEmbeddingFeature>[2],
  usageCtx: UsageCallContext | null,
  texts: string[],
): Promise<PlacedEmbeddings> {
  const startedAt = performance.now();
  let transport: AiUsageTransport = "unknown";
  let gateway: GatewayResponseInfo | undefined;
  let responseWire: GatewayResponseWire | undefined;
  const applicationCacheStatus = args.cache ? "miss" : "none";
  const result = await args
    .embed(texts, {
      onTransport: (selected) => {
        transport = selected;
        responseWire = undefined;
      },
      onResponse: (info, wire) => {
        gateway = info;
        responseWire = wire;
      },
    })
    .catch(async (error: UnparsedError) => {
      if (usageCtx && (!isGatewayAdmissionWait(error) || gateway))
        await recordFeatureUsage(spec, usageCtx, {
          transport,
          durationMs: Math.round(performance.now() - startedAt),
          status: "failed",
          cacheStatus: "none",
          gatewayLogId: gateway?.gatewayLogId,
          gatewayCacheStatus: gateway?.gatewayCacheStatus,
          applicationCacheStatus,
        });
      throw wrapAiGatewayError(error, {
        model: spec.model,
        provider: providerFor(spec.model),
        route: "workers-ai",
        feature: spec.feature,
        operation: ctx.operation,
        gatewayLogId: gateway?.gatewayLogId,
        responseWire,
      });
    });
  const inputTokens =
    result.usage?.promptTokens ?? result.usage?.totalTokens ?? null;
  if (usageCtx) {
    await recordFeatureUsage(spec, usageCtx, {
      transport,
      inputTokens,
      costEvidence: result.costEvidence,
      durationMs: Math.round(performance.now() - startedAt),
      cacheStatus: "none",
      gatewayLogId: gateway?.gatewayLogId,
      gatewayCacheStatus: gateway?.gatewayCacheStatus,
      applicationCacheStatus,
    });
  }
  return {
    vectors: orderEmbeddingVectors(result.embeddings, texts.length),
    inputTokens,
  };
}

/** Validate the provider's mapping before publishing any vector. */
export function orderEmbeddingVectors(
  embeddings: readonly { index: number; vector: number[] }[],
  inputCount: number,
): number[][] {
  // Ordered by the reported input position, not by arrival. A batch caller
  // zips these against its own refs, so a reordered response would write
  // every vector onto the wrong entity — silently, and only detectably as
  // bad search results months later.
  if (embeddings.length !== inputCount)
    throw new Error(
      `Embedding response returned ${embeddings.length} vectors for ${inputCount} inputs`,
    );
  const vectors: number[][] = [];
  for (const { index, vector } of embeddings) {
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= inputCount ||
      vectors[index] !== undefined
    )
      throw new Error(
        `Embedding response contains an invalid or repeated input position: ${index}`,
      );
    vectors[index] = vector;
  }
  return vectors;
}
