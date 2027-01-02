import type { R2Bucket } from "@cloudflare/workers-types";
import {
  runEntityId,
  sha256HexSchema,
  type RunId,
} from "@cubby/schemas/identifiers";
import { z } from "zod";

import { PURCHASE_AGENT_TURN_FEATURE } from "~/domains/run/server/repo/run-work-retirement";
import { nextMailCheck } from "~/lib/household-schedule";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import {
  isGatewayEventStream,
  streamOutcome,
} from "~/server/ai/gateway-request";
import {
  declaredRefusal,
  refusedBeforeSending,
  runProduce,
} from "~/server/ai/produce-ledger";
import {
  answerInputHashOf,
  buildAnswerEnvelope,
  readNewestAnswer,
} from "~/server/ai/repo/model-answer";
import type { Database } from "~/server/db/database";
import { withInvocationDbReleased } from "~/server/db/request-scope";
import { reportServerError } from "~/server/errors/report-error";
import { WorkDeferredError } from "~/server/errors/work-errors";
import {
  archiveBlobKey,
  publishArchiveJsonOnce,
  readArchiveJsonBlob,
  resolveArchiveBucket,
} from "~/server/generic/blob-storage/repo/archive-offload";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";
import { deferredWorkDelaySeconds } from "~/server/machinery/cron-gate/policy";
import {
  memoryCheckpoint,
  withModelActivity,
} from "~/server/observability/isolate-activity";
import { createLogger } from "~/server/observability/log";

const log = createLogger("agent-turn-cache");

export const AGENT_TURN_R2_PREFIX = "agent-turns";

const agentTurnResponse = z.object({
  status: z.number().int(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});

type AgentTurnResponse = z.infer<typeof agentTurnResponse>;

/** The host supplies the producer while its durable Pi task is executing. */
const agentTurnAsk = {
  type: "ask" as const,
  feature: PURCHASE_AGENT_TURN_FEATURE,
  label: PURCHASE_AGENT_TURN_FEATURE,
  producer: "model" as const,
  hosted: true,
  promptVersion: "2",
  input: z.object({
    runId: z.uuid(),
    generation: z.string(),
    requestHash: sha256HexSchema,
  }),
  output: agentTurnResponse,
  policy: {},
  maxAttempts: 4,
};

/** Build and validate the private R2 replay cache key (`agent-turns/<runId>/<inputHash>.json.gz`). */
export function agentTurnCacheKey(runId: string, inputHash: string): string {
  const parsedRunId = runEntityId.safeParse(runId);
  if (!parsedRunId.success) {
    throw new Error("Invalid runId for agent turn cache key");
  }
  const parsedHash = sha256HexSchema.safeParse(inputHash);
  if (!parsedHash.success) {
    throw new Error("Invalid inputHash for agent turn cache key");
  }
  return archiveBlobKey(AGENT_TURN_R2_PREFIX, [
    parsedRunId.data,
    parsedHash.data,
  ]);
}

async function inputHashForRequestHash(input: {
  runId: RunId;
  generation: string;
  requestHash: string;
}): Promise<string> {
  const envelope = buildAnswerEnvelope(agentTurnAsk, input);
  return answerInputHashOf(envelope);
}

/** Canonical `Answer.inputHash` for an agent turn, shared by R2 and legacy Neon fallback. */
export async function agentTurnInputHash(input: {
  runId: string;
  generation: string;
  request: z.JSONType;
}): Promise<string> {
  const requestHash = await sha256CanonicalJson(input.request);
  return inputHashForRequestHash({
    runId: runEntityId.parse(input.runId),
    generation: input.generation,
    requestHash,
  });
}

/**
 * Validate that a cached turn payload can construct a complete, non-empty 2xx
 * `Response` before replaying it. Preserves `agentTurnResponse`'s schema shape
 * for legacy `Answer` hash parity while rejecting corrupt entries (e.g. invalid
 * status codes, null-body statuses, malformed header names, empty or truncated
 * SSE bodies, or cached error statuses).
 */
function isUsableCachedTurnResponse(candidate: AgentTurnResponse): boolean {
  if (
    candidate.status < 200 ||
    candidate.status >= 300 ||
    candidate.status === 204 ||
    candidate.status === 205 ||
    !candidate.body.trim()
  ) {
    return false;
  }
  let response: Response;
  try {
    response = new Response(candidate.body, {
      status: candidate.status,
      headers: candidate.headers,
    });
  } catch {
    return false;
  }
  if (
    isGatewayEventStream(response, false) ||
    SSE_FRAMING.test(candidate.body)
  ) {
    return streamOutcome(candidate.body) === "complete";
  }
  return true;
}

/**
 * A failed model response reaches Pi as it arrived and is never an Answer:
 * `withDirectAnswer` rethrows `outcome.error`, so non-ok provider/refusal
 * responses return unstored to the coordinator's funding ladder while
 * declared capacity and rate-limit waits defer the turn.
 */
class ModelTurnResponseError extends Error {
  override name = "ModelTurnResponseError";
  constructor(readonly response: z.infer<typeof agentTurnResponse>) {
    super(`The model answered HTTP ${response.status}: ${response.body}`);
  }
}

/** The final refusal of paid admission, which Pi does not try again. */
export const turnRefused = (message: string) =>
  new ModelTurnResponseError({
    status: 403,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      error: { type: "cubby_admission_refused", message },
    }),
  });

export const AGENT_TURN_FIRST_BYTE_TIMEOUT_MS = 90_000;
export const AGENT_TURN_CHUNK_IDLE_TIMEOUT_MS = 60_000;
export const AGENT_TURN_ABSOLUTE_TIMEOUT_MS = 600_000;

/**
 * Returns the bounded deferral deadline when a coordinator model turn hits a
 * `provider_capacity` or `rate_limit` `WorkDeferredError` (clamped to >=15s
 * and deferred across ADR 0030 quiet hours), or `null` for all other errors.
 */
export function coordinatorModelTurnDeferralUntil(
  error: unknown,
  WorkDeferredErrorClass: typeof WorkDeferredError = WorkDeferredError,
  nowMs = Date.now(),
): Date | null {
  if (
    !(error instanceof WorkDeferredErrorClass) ||
    (error.reason !== "provider_capacity" && error.reason !== "rate_limit")
  ) {
    return null;
  }
  const delaySeconds = deferredWorkDelaySeconds(error, {
    nowMs,
    probeFallbackAtMs: nextMailCheck(new Date(nowMs)).getTime(),
  });
  return new Date(nowMs + delaySeconds * 1_000);
}

export type AgentTurnTimeoutOptions = {
  signal?: AbortSignal;
  firstByteTimeoutMs?: number;
  chunkIdleTimeoutMs?: number;
  absoluteTimeoutMs?: number;
};

type AgentTurnOptions = AgentTurnTimeoutOptions & {
  /**
   * Private R2 bucket for turn replay storage (`ARCHIVE_BUCKET` in production).
   * Omit to resolve `getArchiveBucket()`; pass `null` to force the legacy
   * `withDirectAnswer` fallback.
   */
  bucket?: R2Bucket | null;
};

export class AgentTurnStreamTimeoutError extends Error {
  override name = "AgentTurnStreamTimeoutError";
  constructor(
    readonly phase: "first_byte" | "chunk_idle" | "absolute",
    readonly timeoutMs: number,
  ) {
    super(
      phase === "first_byte"
        ? `Model stream produced no first byte within ${timeoutMs}ms`
        : phase === "chunk_idle"
          ? `Model stream stalled without bytes for ${timeoutMs}ms`
          : `Model stream exceeded absolute timeout of ${timeoutMs}ms`,
    );
  }
}

/** An HTTP 200 whose stream closed cleanly before the model finished its answer. */
export class AgentTurnStreamIncompleteError extends Error {
  override name = "AgentTurnStreamIncompleteError";
  constructor(readonly responseBytes: number) {
    super(
      `Model stream ended after ${responseBytes} bytes without its completion event`,
    );
  }
}

/** Providers sometimes stream under another MIME type, so framing counts too. */
const SSE_FRAMING = /^\s*(?:event|data|id|retry)?:/u;

function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(String(signal.reason ?? "Aborted"));
}

async function ignoreLateSettlement(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // SILENT: Late failure after abort/timeout is already superseded by the abort reason.
  }
}

async function cancelLateResponse(
  sendPromise: Promise<Response>,
  reason: unknown,
): Promise<void> {
  try {
    const late = await sendPromise;
    await late.body?.cancel(reason);
  } catch {
    // SILENT: Best-effort cleanup of an unread body if upstream settled after abort/timeout.
  }
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    void ignoreLateSettlement(promise);
    throw abortReasonError(signal);
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReasonError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } catch (error) {
    void ignoreLateSettlement(promise);
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function sendAndStreamResponse(
  send: (signal: AbortSignal) => Promise<Response>,
  options?: AgentTurnTimeoutOptions,
): Promise<{
  ok: boolean;
  output: z.infer<typeof agentTurnResponse>;
}> {
  const firstByteTimeoutMs =
    options?.firstByteTimeoutMs ?? AGENT_TURN_FIRST_BYTE_TIMEOUT_MS;
  const chunkIdleTimeoutMs =
    options?.chunkIdleTimeoutMs ?? AGENT_TURN_CHUNK_IDLE_TIMEOUT_MS;
  const absoluteTimeoutMs =
    options?.absoluteTimeoutMs ?? AGENT_TURN_ABSOLUTE_TIMEOUT_MS;

  const controller = new AbortController();
  const externalSignal = options?.signal;
  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal?.reason);
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let firstByteTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let absoluteTimer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const abortWithTimeout = (
    phase: "first_byte" | "chunk_idle" | "absolute",
    ms: number,
  ) => {
    if (!controller.signal.aborted) {
      controller.abort(new AgentTurnStreamTimeoutError(phase, ms));
    }
  };

  try {
    absoluteTimer = setTimeout(
      () => abortWithTimeout("absolute", absoluteTimeoutMs),
      absoluteTimeoutMs,
    );
    firstByteTimer = setTimeout(
      () => abortWithTimeout("first_byte", firstByteTimeoutMs),
      firstByteTimeoutMs,
    );

    memoryCheckpoint("model.send");
    const sendPromise = send(controller.signal);
    let response: Response;
    try {
      response = await raceWithAbort(sendPromise, controller.signal);
    } catch (error) {
      void cancelLateResponse(sendPromise, error);
      throw error;
    }
    memoryCheckpoint("model.headers", { status: response.status });

    let body: string;
    if (response.body === null) {
      body = "";
    } else {
      reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      const parts: string[] = [];
      let gotFirstByte = false;
      for (;;) {
        const { done, value } = await raceWithAbort(
          reader.read(),
          controller.signal,
        );
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (!gotFirstByte) {
          gotFirstByte = true;
          if (firstByteTimer !== undefined) {
            clearTimeout(firstByteTimer);
            firstByteTimer = undefined;
          }
        }
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(
          () => abortWithTimeout("chunk_idle", chunkIdleTimeoutMs),
          chunkIdleTimeoutMs,
        );
        parts.push(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail) parts.push(tail);
      body = parts.join("");
    }

    const responseBytes = Buffer.byteLength(body);
    memoryCheckpoint("model.buffered", { responseBytes });
    let { ok } = response;
    // A turn always answers with something, so an empty 200 is cut off too.
    if (
      ok &&
      (isGatewayEventStream(response, false) ||
        SSE_FRAMING.test(body) ||
        !body.trim())
    ) {
      const outcome = streamOutcome(body);
      // Thrown rather than returned: pi would read the partial 200 as an answer.
      if (outcome === "truncated")
        throw new AgentTurnStreamIncompleteError(responseBytes);
      ok = outcome === "complete";
    }
    return {
      ok,
      output: {
        status: response.status,
        headers: Object.fromEntries(
          [...response.headers].filter(([key]) => key !== "set-cookie"),
        ),
        body,
      },
    };
  } catch (error) {
    if (!controller.signal.aborted) {
      controller.abort(error);
    }
    // Not awaited: a source whose cancel never settles would hold the turn, and
    // the isolate, past every timeout above. The abort already told upstream.
    if (reader) void ignoreLateSettlement(reader.cancel(error));
    throw error;
  } finally {
    if (firstByteTimer !== undefined) clearTimeout(firstByteTimer);
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (absoluteTimer !== undefined) clearTimeout(absoluteTimer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
    if (reader) {
      try {
        reader.releaseLock();
      } catch {
        // SILENT: Reader lock is already released when the stream closed or errored.
      }
    }
  }
}

/** One model turn through its replay cache: the committed answer (private R2 when bound, legacy Neon fallback), or the failed response unstored. */
export async function runAgentTurn(
  db: Database,
  input: {
    runId: string;
    generation: string;
    request: z.JSONType;
    recovery?: "unknown";
  },
  send: (signal: AbortSignal) => Promise<Response>,
  fence: () => Promise<void>,
  options?: AgentTurnOptions,
): Promise<Response> {
  const { runId, generation } = input;
  const produce = async () => {
    // A lost dispatch claim stops the turn before any transport runs.
    await fence().catch((error: unknown) => {
      throw refusedBeforeSending(error);
    });
    // The send and its streamed body can take minutes: hold no pool
    // across them. Any ledger or fallback DB write reopens one afterward.
    let ok: boolean;
    let output: AgentTurnResponse;
    try {
      ({ ok, output } = await withInvocationDbReleased(() =>
        sendAndStreamResponse(send, options),
      ));
    } catch (error) {
      const recorded = declaredRefusal();
      if (recorded instanceof WorkDeferredError) throw recorded;
      throw error;
    }
    if (ok) return { output };
    const recorded = declaredRefusal();
    // Preserve a transport's declared capacity or rate-limit wait (cause and
    // time) so the coordinator parks instead of burning its retry ladder.
    if (
      recorded instanceof WorkDeferredError &&
      (recorded.reason === "provider_capacity" ||
        recorded.reason === "rate_limit")
    ) {
      throw recorded;
    }
    throw new ModelTurnResponseError(output);
  };
  try {
    const bytes =
      input.request &&
      typeof input.request === "object" &&
      "body" in input.request &&
      typeof input.request.body === "string"
        ? Buffer.byteLength(input.request.body)
        : 0;
    // Hash before building the envelope so jsonSnapshot never clones or
    // retains the multi-MB request body across the model fetch.
    const requestHash = await sha256CanonicalJson(input.request);
    const parsedRunId = runEntityId.parse(runId);
    const bucket = resolveArchiveBucket(options?.bucket);
    const answer = await withModelActivity(bytes, async () => {
      if (!bucket) {
        return withDirectAnswer(
          db,
          { ...agentTurnAsk, produce },
          { runId: parsedRunId, generation, requestHash },
          { runId: parsedRunId, accepts: isUsableCachedTurnResponse },
        );
      }

      const inputHash = await inputHashForRequestHash({
        runId: parsedRunId,
        generation,
        requestHash,
      });
      const cacheKey = agentTurnCacheKey(parsedRunId, inputHash);

      const readResult = await readArchiveJsonBlob(bucket, {
        key: cacheKey,
        schema: agentTurnResponse,
        validate: isUsableCachedTurnResponse,
      });
      if (readResult.status === "hit") return readResult.value;
      if (readResult.status === "error") {
        log.warn("agent turn R2 cache read failed; treating as miss", {
          runId: parsedRunId,
          generation,
          error: readResult.error,
        });
        reportServerError(readResult.error, {
          operation: "purchase-agent-turn-r2-cache",
          stage: "get",
        });
      } else if (readResult.status === "corrupt") {
        log.warn(
          "agent turn R2 cache payload corrupt or invalid; treating as miss",
          {
            runId: parsedRunId,
            generation,
            reason: readResult.reason,
          },
        );
      }

      // Rollout compatibility: serve pre-migration Neon Answer rows on R2 miss.
      const legacy = await readNewestAnswer(db, inputHash);
      if (legacy) {
        const parsedLegacy = agentTurnResponse.safeParse(legacy.output);
        if (
          parsedLegacy.success &&
          isUsableCachedTurnResponse(parsedLegacy.data)
        ) {
          return parsedLegacy.data;
        }
      }

      const outcome = await runProduce(produce);
      if (outcome.status === "failed") {
        throw outcome.error;
      }
      const parsedOutput = agentTurnResponse.parse(outcome.value.output);
      const published = await publishArchiveJsonOnce(bucket, {
        key: cacheKey,
        schema: agentTurnResponse,
        value: parsedOutput,
        validate: isUsableCachedTurnResponse,
        replaceEtag:
          readResult.status === "corrupt" ? readResult.etag : undefined,
        customMetadata: {
          feature: PURCHASE_AGENT_TURN_FEATURE,
          runId: parsedRunId,
          generation,
        },
        onWriteError: (error) => {
          log.warn(
            "agent turn R2 cache write failed; returning model response uncached",
            {
              runId: parsedRunId,
              generation,
              error,
            },
          );
          reportServerError(error, {
            operation: "purchase-agent-turn-r2-cache",
            stage: "put",
          });
        },
        onReadError: (error) => {
          log.warn("agent turn R2 cache read failed; treating as miss", {
            runId: parsedRunId,
            generation,
            error,
          });
          reportServerError(error, {
            operation: "purchase-agent-turn-r2-cache",
            stage: "get",
          });
        },
      });
      return published.value;
    });
    memoryCheckpoint("model.answer", {
      answerBytes: Buffer.byteLength(answer.body),
    });
    return new Response(answer.body, {
      status: answer.status,
      headers: answer.headers,
    });
  } catch (error) {
    const failure =
      error instanceof WorkDeferredError && error.reason === "ai_funding_window"
        ? turnRefused(error.message)
        : error;
    // A provider replied. Keep its status and funding fallback without storing
    // a failed response as a durable Answer.
    if (failure instanceof ModelTurnResponseError)
      return new Response(failure.response.body, {
        status: failure.response.status,
        headers: failure.response.headers,
      });
    throw failure;
  }
}
