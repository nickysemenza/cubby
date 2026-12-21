/**
 * The extraction-tier runner: typed slot extraction placed with Cloudflare
 * Workers AI Clairic (`@cf/cloudflare/clairic-flash` / `@cf/cloudflare/clairic`)
 * through shared AI Gateway egress, with application response caching, strict
 * response validation, `p_null` thresholding, and flash -> 27B escalation.
 */
import type { AiUsageTransport } from "@cubby/schemas/telemetry";
import {
  EXTRACTION_ESCALATION_MODEL,
  EXTRACTION_MODEL,
  getExtractionModelConfig,
  providerFor,
  type SupportedExtractionModel,
} from "@cubby/schemas/values/ai/models";
import { Effect } from "effect";
import { z } from "zod";

import type { UnparsedError } from "~/lib/error-utils";
import { retryAfterMs } from "~/lib/retry";
import {
  cachedCall,
  gatewayFetch,
  type GatewayMetadata,
} from "~/server/ai/gateway";
import { wrapAiGatewayError } from "~/server/ai/gateway-error";
import {
  gatewayBaseURL,
  type GatewayResponseInfo,
} from "~/server/ai/gateway-request";
import {
  type DecisionImage,
  MIB,
  validateEmbeddedImages,
} from "~/server/ai/policy/decision-choice";
import type { AiExtractionFeature } from "~/server/ai/policy/features";
import {
  type ApplicationCacheStatus,
  withAiResponseCache,
} from "~/server/ai/response-cache";
import {
  type AiRunContext,
  recordApplicationCacheHit,
  recordFeatureUsage,
} from "~/server/ai/usage";
import { call, runEffect, Thrown } from "~/server/lib/effect-runtime";

import { aiWorkDeferral } from "./cooperative-work";
import {
  gatewayProviderStop,
  nativeInferenceFunding,
  isGatewayAdmissionWait,
} from "./gateway-egress-client";
import { DECISION_DEADLINE_MS } from "./policy/decision-deadline";

const CLAIRIC_MAX_ATTEMPTS = 3;
const CLAIRIC_MAX_BODY_BYTES = 13 * MIB;
const DEFAULT_NULL_THRESHOLD = 0.5;
const DEFAULT_ESCALATION_MIN_CONFIDENCE = 0.7;
const PG_INT32_MAX = 2_147_483_647;

interface ClairicFieldBase {
  instructions?: string;
  source_only?: boolean;
  knowledge?: boolean;
  nullable?: boolean;
}

interface ClairicTextField extends ClairicFieldBase {
  type: "text";
}

interface ClairicNumberField extends ClairicFieldBase {
  type: "number";
  decimals?: number;
  unit?: string;
}

interface ClairicDateField extends ClairicFieldBase {
  type: "date";
}

interface ClairicTimeField extends ClairicFieldBase {
  type: "time";
}

interface ClairicDateTimeField extends ClairicFieldBase {
  type: "datetime";
}

interface ClairicDurationField extends ClairicFieldBase {
  type: "duration";
  unit?:
    | "seconds"
    | "minutes"
    | "hours"
    | "days"
    | "weeks"
    | "months"
    | "years";
}

type ClairicListItemType = "text" | "number" | "date";

interface ClairicListField<
  Item extends ClairicListItemType = ClairicListItemType,
> extends ClairicFieldBase {
  type: "list";
  items: Item;
}

interface ClairicEnumField<
  Choice extends string = string,
> extends ClairicFieldBase {
  type: "enum";
  enum: readonly Choice[];
}

type ClairicFieldSpec =
  | ClairicTextField
  | ClairicNumberField
  | ClairicDateField
  | ClairicTimeField
  | ClairicDateTimeField
  | ClairicDurationField
  | ClairicListField
  | ClairicEnumField;

export type ClairicFieldsSchema = Record<string, ClairicFieldSpec>;

type ClairicFieldValue<F extends ClairicFieldSpec> =
  F extends ClairicNumberField
    ? number
    : F extends ClairicDurationField
      ? number | string
      : F extends ClairicEnumField<infer Choice>
        ? Choice
        : F extends ClairicListField<"number">
          ? number[]
          : F extends ClairicListField<"text" | "date">
            ? string[]
            : F extends ClairicListField
              ? (string | number)[]
              : string;

interface ClairicAnswer<T> {
  value: T | null;
  confidence: number;
  pNull: number;
  raw?: string;
  unit?: string;
  valid?: boolean;
  complete?: boolean;
}

type ClairicAnswers<Fields extends ClairicFieldsSchema> = {
  [K in keyof Fields]: ClairicAnswer<ClairicFieldValue<Fields[K]>>;
};

interface ClairicRequest {
  state: string;
  fields: ClairicFieldsSchema;
  images?: readonly (string | { content_type: string; base64: string })[];
}

export interface ClairicExtractionResult<Fields extends ClairicFieldsSchema> {
  model: SupportedExtractionModel;
  answers: ClairicAnswers<Fields>;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
  };
}

/**
 * The transport seam tests fake: receives the validated request and model id,
 * returning the raw provider payload (which still undergoes strict Zod
 * validation, `p_null` thresholding, and usage accounting).
 */
export type ClairicPort = (args: {
  model: SupportedExtractionModel;
  request: ClairicRequest;
  signal?: AbortSignal;
}) => Promise<{
  body: unknown;
  transport?: AiUsageTransport;
  gateway?: GatewayResponseInfo;
}>;

export interface ClairicExtractionArgs<Fields extends ClairicFieldsSchema> {
  feature: AiExtractionFeature;
  state: string;
  fields: Fields;
  images?: readonly DecisionImage[];
  usage: AiRunContext;
  /** Override the feature's model (e.g. `@cf/cloudflare/clairic` for 27B). */
  model?: SupportedExtractionModel;
  /**
   * Answers with `p_null > nullThreshold` are coerced to `value: null`.
   * Default: `0.5`.
   */
  nullThreshold?: number;
  onTokenUsage?: (usage: {
    inputTokens: number | null;
    outputTokens: number | null;
  }) => void;
  port?: ClairicPort;
}

export interface ClairicEscalationArgs<
  Fields extends ClairicFieldsSchema,
> extends Omit<ClairicExtractionArgs<Fields>, "model"> {
  /**
   * Required slots checked after the initial `clairic-flash` pass. Defaults to
   * every declared field when omitted.
   */
  requiredFields?: readonly (keyof Fields & string)[];
  /**
   * Minimum confidence required on each required slot to accept the fast pass.
   * Default: `0.7`.
   */
  minConfidence?: number;
  /**
   * Whether a `null` value (including `pNull > nullThreshold`) on a required
   * slot also triggers escalation. Default: `true`.
   */
  escalateOnNull?: boolean;
  /** Fast initial model. Default: `@cf/cloudflare/clairic-flash`. */
  initialModel?: SupportedExtractionModel;
  /** Escalation model. Default: `@cf/cloudflare/clairic`. */
  escalationModel?: SupportedExtractionModel;
}

export interface ClairicEscalationResult<
  Fields extends ClairicFieldsSchema,
> extends ClairicExtractionResult<Fields> {
  escalated: boolean;
  escalatedFields: (keyof Fields & string)[];
}

const unitIntervalSchema = z.number().finite().min(0).max(1);
const pgNonNegativeIntSchema = z.number().int().min(0).max(PG_INT32_MAX);

const clairicWireAnswerValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.array(z.union([z.string(), z.number().finite()])),
  z.null(),
]);

const clairicWireAnswerSchema = z.object({
  type: z.enum([
    "text",
    "number",
    "date",
    "time",
    "datetime",
    "duration",
    "list",
    "enum",
  ]),
  value: clairicWireAnswerValueSchema,
  p_null: unitIntervalSchema,
  confidence: unitIntervalSchema,
  unit: z.string().optional(),
  guess: clairicWireAnswerValueSchema.optional(),
  raw: z.string().optional(),
  valid: z.boolean().optional(),
  complete: z.boolean().optional(),
});

const clairicWireResponseSchema = z.object({
  answers: z.record(z.string(), clairicWireAnswerSchema),
  usage: z
    .object({
      input_tokens: pgNonNegativeIntSchema.optional(),
      output_tokens: pgNonNegativeIntSchema.optional(),
    })
    .optional(),
});

type ClairicWireResponse = z.infer<typeof clairicWireResponseSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapWorkersAiPayload(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  let payload: Record<string, unknown> = raw;
  if ("result" in payload && isRecord(payload.result)) {
    payload = payload.result;
  }
  if (
    payload.state === "Completed" &&
    "result" in payload &&
    isRecord(payload.result)
  ) {
    payload = payload.result;
  }
  return payload;
}

function valueMatchesSpec(
  spec: ClairicFieldSpec,
  value: z.infer<typeof clairicWireAnswerValueSchema>,
): boolean {
  if (value === null) return true;
  switch (spec.type) {
    case "text":
    case "date":
    case "time":
    case "datetime":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "duration":
      return (
        typeof value === "string" ||
        (typeof value === "number" && Number.isFinite(value))
      );
    case "list":
      if (!Array.isArray(value)) return false;
      return spec.items === "number"
        ? value.every(
            (entry) => typeof entry === "number" && Number.isFinite(entry),
          )
        : value.every((entry) => typeof entry === "string");
    case "enum":
      return typeof value === "string" && spec.enum.includes(value);
  }
}

function validateClairicResponse(
  raw: unknown,
  fields: ClairicFieldsSchema,
): ClairicWireResponse {
  const unwrapped = unwrapWorkersAiPayload(raw);
  const parsed = clairicWireResponseSchema.safeParse(unwrapped);
  if (!parsed.success) {
    throw new Error(
      `Clairic returned an invalid extraction response: ${parsed.error.message}`,
    );
  }
  const requestedKeys = Object.keys(fields);
  const returnedKeys = Object.keys(parsed.data.answers);
  if (
    returnedKeys.length !== requestedKeys.length ||
    requestedKeys.some((key) => !Object.hasOwn(parsed.data.answers, key))
  ) {
    throw new Error(
      "Clairic returned an invalid extraction response: unexpected field key set.",
    );
  }
  for (const key of requestedKeys) {
    const spec = fields[key]!;
    const answer = parsed.data.answers[key]!;
    if (answer.type !== spec.type) {
      throw new Error(
        `Clairic returned type "${answer.type}" for field "${key}" (expected "${spec.type}").`,
      );
    }
    if (spec.type === "enum" && answer.valid === false) {
      throw new Error(
        `Clairic returned an invalid value for enum field "${key}".`,
      );
    }
    if (!valueMatchesSpec(spec, answer.value)) {
      throw new Error(
        `Clairic returned an incompatible value for ${spec.type} field "${key}".`,
      );
    }
  }
  return parsed.data;
}

function applyNullThreshold<Fields extends ClairicFieldsSchema>(
  wire: ClairicWireResponse,
  fields: Fields,
  nullThreshold: number,
): ClairicAnswers<Fields> {
  const entries = Object.keys(fields).map((key) => {
    const answer = wire.answers[key]!;
    const value = answer.p_null > nullThreshold ? null : answer.value;
    const formatted: ClairicAnswer<unknown> = {
      value,
      confidence: answer.confidence,
      pNull: answer.p_null,
      ...(answer.raw !== undefined ? { raw: answer.raw } : {}),
      ...(answer.unit !== undefined ? { unit: answer.unit } : {}),
      ...(answer.valid !== undefined ? { valid: answer.valid } : {}),
      ...(answer.complete !== undefined ? { complete: answer.complete } : {}),
    };
    return [key, formatted] as const;
  });
  // SAFETY: every key in `fields` was verified by `validateClairicResponse` to
  // match `ClairicFieldValue<Fields[K]> | null`.
  return Object.fromEntries(entries) as ClairicAnswers<Fields>;
}

function retryDelay(
  response: Response,
  attempt: number,
  elapsedMs: number,
): number | null {
  if (response.status !== 429 || attempt >= CLAIRIC_MAX_ATTEMPTS) return null;
  const backoff = 500 * 2 ** (attempt - 1) * (1 + Math.random());
  const delayMs = Math.max(
    backoff,
    retryAfterMs(response.headers.get("retry-after")) ?? 0,
  );
  return elapsedMs + delayMs < DECISION_DEADLINE_MS ? delayMs : null;
}

export function buildClairicRequest(args: {
  state: string;
  fields: ClairicFieldsSchema;
  images?: readonly DecisionImage[];
}): ClairicRequest {
  if (Object.keys(args.fields).length === 0) {
    throw new Error(
      "Clairic extraction requires at least one field definition.",
    );
  }
  for (const [key, spec] of Object.entries(args.fields)) {
    if (spec.type !== "enum") continue;
    if (spec.enum.length === 0) {
      throw new Error(
        `Clairic enum field "${key}" requires at least one choice.`,
      );
    }
    if (new Set(spec.enum).size !== spec.enum.length) {
      throw new Error(`Clairic enum field "${key}" requires unique choices.`);
    }
  }
  const images = args.images?.length
    ? validateEmbeddedImages(args.images, "Clairic")
    : undefined;
  const request: ClairicRequest = {
    state: args.state,
    ...(images ? { images } : {}),
    fields: args.fields,
  };
  if (images) {
    const bytes = new TextEncoder().encode(JSON.stringify(request)).byteLength;
    if (bytes > CLAIRIC_MAX_BODY_BYTES) {
      throw new Error("Clairic request body exceeds 13 MiB.");
    }
  }
  return request;
}

async function sendClairicRequest(
  request: ClairicRequest,
  ctx: AiRunContext,
  feature: AiExtractionFeature,
  applicationCacheStatus: ApplicationCacheStatus,
  port?: ClairicPort,
): Promise<ClairicWireResponse> {
  const startedAt = performance.now();
  const config = getExtractionModelConfig(feature.model);
  const metadata: GatewayMetadata = {
    feature: feature.feature,
    operation: ctx.operation,
  };
  if (ctx.entity) metadata.entityKind = ctx.entity.entityKind;
  let transport: AiUsageTransport = "unknown";
  let gateway: GatewayResponseInfo | undefined;
  let attempt = 0;

  const routedFetch = port
    ? undefined
    : gatewayFetch(config.gatewayProvider, {
        funding: nativeInferenceFunding(config.gatewayProvider, ctx.funding),
        beforePaidRequest: ctx.beforePaidRequest,
        collectPayload: feature.collectPayload,
        ...(feature.cache
          ? cachedCall({ metadata, force: ctx.force })
          : { metadata, skipCache: true }),
        onTransport: (selected) => {
          transport = selected;
        },
        onResponse: (info) => {
          gateway = info;
        },
      });

  const recordUsage = (parsed?: ClairicWireResponse, waited = false) =>
    call(async () => {
      if (!waited || gateway) {
        await recordFeatureUsage(feature, ctx, {
          transport,
          inputTokens: parsed?.usage?.input_tokens ?? null,
          outputTokens: parsed?.usage?.output_tokens ?? null,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          applicationCacheStatus,
          attempt,
          status: parsed ? "succeeded" : "failed",
          gatewayLogId: gateway?.gatewayLogId,
          gatewayCacheStatus: gateway?.gatewayCacheStatus,
        });
      }
    }).pipe(Effect.andThen(Effect.annotateCurrentSpan({ attempt, transport })));

  const refused = (error: UnparsedError) => Effect.fail(new Thrown(error));
  const targetUrl = `${gatewayBaseURL(config.gatewayProvider)}/run/${feature.model}`;
  const serializedBody = JSON.stringify(request);

  return runEffect(
    Effect.gen(function* () {
      if (port) {
        attempt = 1;
        const result = yield* Effect.tryPromise({
          try: (signal) => port({ model: feature.model, request, signal }),
          catch: (error) => new Thrown(error),
        });
        transport = result.transport ?? "gateway";
        gateway = result.gateway;
        return yield* call(() =>
          validateClairicResponse(result.body, request.fields),
        );
      }

      for (;;) {
        attempt += 1;
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            routedFetch!(targetUrl, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: serializedBody,
              signal,
            }),
          catch: (error) => new Thrown(error),
        });
        const rawBody = yield* Effect.promise(() =>
          response.text().catch(() => ""),
        );
        if (!response.ok) {
          const stopped = gatewayProviderStop(response.status, rawBody);
          if (stopped) return yield* refused(stopped);
          const elapsedMs = performance.now() - startedAt;
          const delayMs = retryDelay(response, attempt, elapsedMs);
          if (delayMs === null) {
            return yield* refused(
              Object.assign(
                new Error(
                  `Clairic request failed (${response.status}): ${rawBody}`,
                ),
                { status: response.status },
              ),
            );
          }
          yield* Effect.sleep(delayMs);
          continue;
        }
        return yield* call(() => {
          let decoded: unknown;
          try {
            decoded = JSON.parse(rawBody);
          } catch {
            throw new Error(
              `Clairic returned non-JSON response body: ${rawBody}`,
            );
          }
          return validateClairicResponse(decoded, request.fields);
        });
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: DECISION_DEADLINE_MS,
        orElse: () =>
          refused(
            new Error("Clairic request exceeded its 30-second deadline."),
          ),
      }),
      Effect.catch(({ thrown }) => {
        const failure = wrapAiGatewayError(thrown, {
          model: feature.model,
          provider: providerFor(feature.model),
          route: config.gatewayProvider,
          feature: feature.feature,
          operation: ctx.operation,
          gatewayLogId: gateway?.gatewayLogId,
        });
        return recordUsage(
          undefined,
          isGatewayAdmissionWait(thrown) || aiWorkDeferral(thrown) !== null,
        ).pipe(Effect.andThen(refused(failure)));
      }),
      Effect.tap((parsed) => recordUsage(parsed)),
      Effect.withSpan("ai.clairic.request", {
        attributes: {
          feature: feature.feature,
          model: feature.model,
          fields: Object.keys(request.fields).length,
        },
      }),
    ),
  );
}

/**
 * Run typed slot extraction against Workers AI Clairic (`clairic-flash` or
 * `clairic`), applying application response caching, strict response
 * validation, `p_null > nullThreshold` coercion, and usage accounting.
 */
export async function runClairicExtraction<Fields extends ClairicFieldsSchema>(
  args: ClairicExtractionArgs<Fields>,
): Promise<ClairicExtractionResult<Fields>> {
  const nullThreshold = args.nullThreshold ?? DEFAULT_NULL_THRESHOLD;
  if (
    !Number.isFinite(nullThreshold) ||
    nullThreshold < 0 ||
    nullThreshold > 1
  ) {
    throw new Error(
      `Clairic nullThreshold must be between 0 and 1, got ${nullThreshold}.`,
    );
  }

  const request = buildClairicRequest({
    state: args.state,
    fields: args.fields,
    images: args.images,
  });
  const model = args.model ?? args.feature.model;
  const feature: AiExtractionFeature = { ...args.feature, model };

  const wire = await withAiResponseCache<ClairicWireResponse>({
    enabled: feature.cache && (args.usage.applicationCache ?? !args.port),
    force: args.usage.force,
    keyInput: {
      feature: feature.feature,
      model: feature.model,
      promptVersion: feature.promptVersion,
      extraction: {
        state: request.state,
        fields: request.fields,
        ...(request.images ? { images: request.images } : {}),
      },
    },
    validate: (value) => validateClairicResponse(value, args.fields),
    onHit: (durationMs, avoidedUsage) =>
      recordApplicationCacheHit(feature, args.usage, durationMs, avoidedUsage),
    compute: async (applicationCacheStatus, recordUsage) => {
      const response = await sendClairicRequest(
        request,
        args.usage,
        feature,
        applicationCacheStatus,
        args.port,
      );
      args.onTokenUsage?.({
        inputTokens: response.usage?.input_tokens ?? null,
        outputTokens: response.usage?.output_tokens ?? null,
      });
      if (response.usage) {
        recordUsage({
          inputTokens: response.usage.input_tokens ?? null,
          outputTokens: response.usage.output_tokens ?? null,
        });
      }
      return response;
    },
  });

  return {
    model: feature.model,
    answers: applyNullThreshold(wire, args.fields, nullThreshold),
    usage: {
      inputTokens: wire.usage?.input_tokens ?? null,
      outputTokens: wire.usage?.output_tokens ?? null,
    },
  };
}

/**
 * Run typed slot extraction on `@cf/cloudflare/clairic-flash` first, escalating
 * to `@cf/cloudflare/clairic` (27B) if any required slot returns low confidence
 * (or `null` when `escalateOnNull` is enabled).
 */
export async function runClairicWithEscalation<
  Fields extends ClairicFieldsSchema,
>(
  args: ClairicEscalationArgs<Fields>,
): Promise<ClairicEscalationResult<Fields>> {
  const initialModel = args.initialModel ?? EXTRACTION_MODEL;
  const escalationModel = args.escalationModel ?? EXTRACTION_ESCALATION_MODEL;
  const minConfidence = args.minConfidence ?? DEFAULT_ESCALATION_MIN_CONFIDENCE;
  if (
    !Number.isFinite(minConfidence) ||
    minConfidence < 0 ||
    minConfidence > 1
  ) {
    throw new Error(
      `Clairic minConfidence must be between 0 and 1, got ${minConfidence}.`,
    );
  }
  const escalateOnNull = args.escalateOnNull ?? true;
  const requiredFields = args.requiredFields ?? Object.keys(args.fields);

  const initial = await runClairicExtraction({
    ...args,
    model: initialModel,
  });

  const escalatedFields = requiredFields.filter((key) => {
    const answer = initial.answers[key];
    if (!answer) return false;
    return (
      answer.confidence < minConfidence ||
      (escalateOnNull && answer.value === null)
    );
  });

  if (escalatedFields.length === 0 || initialModel === escalationModel) {
    return {
      ...initial,
      escalated: false,
      escalatedFields: [],
    };
  }

  const escalated = await runClairicExtraction({
    ...args,
    model: escalationModel,
  });
  return {
    ...escalated,
    escalated: true,
    escalatedFields,
  };
}
