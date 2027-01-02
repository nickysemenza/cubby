import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";

import * as Sentry from "@sentry/cloudflare";
import { z } from "zod";

import { createLogger } from "~/server/observability/log";
import { annotateActiveSpan } from "~/server/observability/tracing";
import { resolveWorkerName } from "~/server/worker/worker-name";

const forwardLog = createLogger("placed-forward");
const MAX_CORRELATION_MESSAGE_IDS = 50;

// Guards against same-Worker self-fetch recursion: once an invocation enters
// `/__internal/background`, nested calls to `forwardToPlaced` or queue
// forwarding stay in-process instead of re-entering `BACKGROUND_WORKER`.
const placedInvocationContext = new AsyncLocalStorage<boolean>();

export function isInPlacedInvocation(): boolean {
  return placedInvocationContext.getStore() === true;
}

export function withPlacedInvocation<T>(run: () => Promise<T>): Promise<T> {
  return placedInvocationContext.run(true, run);
}

/**
 * Placement applies to the default fetch handler, not queue or scheduled events:
 * https://developers.cloudflare.com/workers/configuration/placement/#placement-behavior
 * Queue batches re-enter `cubby` through the same-Worker `BACKGROUND_WORKER`
 * binding, so they run placed next to Postgres in the shared warm isolate pool.
 */
export const PLACED_PATH = "/__internal/background";
// A separate path lets an older Worker refuse it with 404.
export const PLACED_RUN_SERVICE_PATH = `${PLACED_PATH}/run-service`;
// Sentry collects request headers; it always filters names containing "key".
const KEY_HEADER = "x-cubby-background-key";
// Cloudflare documents `cf-placement` on the callee's request; the callee echoes it.
const PLACEMENT_HEADER = "x-cubby-placement";
// Joins the caller's forwarding span/error with the placed callee invocation.
export const FORWARD_ID_HEADER = "x-cubby-forward-id";
const WORKER_HEADER = "x-cubby-worker";

// Service binding requests carry no caller identity a public request cannot
// forge, and the binding drops `props`, so the caller proves itself with a key
// derived from a secret both sides already hold.
const forwardKey = (env: Env) =>
  createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update("cubby.background-forward.3")
    .digest("hex");

function placedHeaders(env: Env, forwardId: string) {
  return {
    "content-type": "application/json",
    [KEY_HEADER]: forwardKey(env),
    [FORWARD_ID_HEADER]: forwardId,
  };
}

/** A Run call may originate in an unplaced coordinator even during a placed step. */
export async function fetchPlacedRunService(
  env: Env,
  payload: unknown,
  signal?: AbortSignal,
): Promise<Response | null> {
  if (!env.BACKGROUND_WORKER) return null;
  const response = await env.BACKGROUND_WORKER.fetch(
    `https://internal${PLACED_RUN_SERVICE_PATH}`,
    {
      method: "POST",
      headers: placedHeaders(env, crypto.randomUUID()),
      body: JSON.stringify(payload),
      signal,
    },
  );
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Placed Run service failed: ${response.status}`);
  }
  return response;
}

const placedQueueMessageSchema = z.object({
  id: z.string().optional(),
  attempts: z.number().int().nonnegative().optional(),
  body: z.unknown(),
});
export type PlacedQueueMessage = z.infer<typeof placedQueueMessageSchema>;

export const placedEventSchema = z.object({
  event: z.literal("queue"),
  queue: z.string(),
  messages: z.array(placedQueueMessageSchema),
});
export type PlacedEvent = z.infer<typeof placedEventSchema>;

const placedQueueOutcomeSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("ack"),
    id: z.string().optional(),
    settled: z.enum(["explicit", "implicit"]),
  }),
  z.object({
    action: z.literal("retry"),
    id: z.string().optional(),
    delaySeconds: z.number().optional(),
    settled: z.enum(["explicit", "implicit"]),
  }),
]);
export type PlacedQueueOutcome = z.infer<typeof placedQueueOutcomeSchema>;

export const placedQueueReceiptSchema = z.object({
  forwardId: z.string().nullable(),
  outcomes: z.array(placedQueueOutcomeSchema),
});

/** Payload-free correlation fields for joining caller and placed callee logs/errors. */
export function placedEventCorrelation(event: PlacedEvent) {
  const messageIds = event.messages
    .flatMap((message) => (message.id ? [message.id] : []))
    .slice(0, MAX_CORRELATION_MESSAGE_IDS);
  return {
    queue: event.queue,
    message_count: event.messages.length,
    ...(messageIds.length > 0 ? { message_ids: messageIds } : {}),
  };
}

export function isPlacedRequest(request: Request, env: Env) {
  const key = request.headers.get(KEY_HEADER);
  if (request.method !== "POST" || !key || !env.BETTER_AUTH_SECRET)
    return false;
  const actual = new TextEncoder().encode(key);
  const expected = new TextEncoder().encode(forwardKey(env));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Records an authoritative caller-side unknown outcome without resending or
 * attaching message payloads or upstream response bodies.
 */
export function captureForwardUnknownOutcome(
  error: unknown,
  input: {
    event: PlacedEvent;
    forwardId: string;
    phase: "fetch" | "response" | "receipt";
    startedAt: number;
    response?: Response;
  },
) {
  const correlation = placedEventCorrelation(input.event);
  const durationMs = Math.round(performance.now() - input.startedAt);
  const placement =
    input.response?.headers.get(PLACEMENT_HEADER) ??
    input.response?.headers.get("cf-placement");
  const cfRay = input.response?.headers.get("cf-ray");
  forwardLog.warn("placed_background_forward_failed", {
    event: input.event.event,
    forwardId: input.forwardId,
    phase: input.phase,
    status: input.response?.status,
    durationMs,
    placement,
    cfRay,
    executionOutcome: "unknown",
    ...correlation,
  });
  // Capture on this invocation's event, not a sampled span. Never record the
  // envelope or upstream body: an HTTP failure does not prove work was unsent.
  Sentry.captureException(error, {
    mechanism: {
      handled: false,
      type: `auto.faas.cloudflare.${input.event.event}`,
    },
    captureContext: {
      contexts: {
        background_forward: {
          event: input.event.event,
          forward_id: input.forwardId,
          phase: input.phase,
          status: input.response?.status,
          duration_ms: durationMs,
          placement,
          cf_ray: cfRay,
          execution_outcome: "unknown",
          ...correlation,
        },
      },
    },
  });
}

/**
 * Runs the event in the placed fetch handler. Returns null when the event must
 * run in this invocation instead: no binding (local dev, the workerd harness),
 * already executing inside a placed invocation (recursion guard), or a callee
 * that refused the route (an old version, a key mismatch), so a bad binding
 * never stops background work. Any other failure throws, which is what an
 * in-place failure of the same event does.
 */
export async function forwardToPlaced(env: Env, event: PlacedEvent) {
  if (!env.BACKGROUND_WORKER || isInPlacedInvocation()) return null;
  const startedAt = performance.now();
  const forwardId = crypto.randomUUID();
  annotateActiveSpan({
    "cubby.forward.id": forwardId,
    "cubby.forward.target": resolveWorkerName(env),
  });
  let response: Response | undefined;
  try {
    const forwarded: Response = await env.BACKGROUND_WORKER.fetch(
      `https://internal${PLACED_PATH}`,
      {
        method: "POST",
        headers: placedHeaders(env, forwardId),
        body: JSON.stringify(event),
      },
    );
    response = forwarded;
    const placement =
      response.headers.get(PLACEMENT_HEADER) ??
      response.headers.get("cf-placement") ??
      undefined;
    if (response.status === 404) {
      await response.body?.cancel();
      annotateActiveSpan({
        "cubby.forward": "fallback",
        "cubby.forward.id": forwardId,
        "cloudflare.forwarded_placement": placement,
      });
      Sentry.captureException(
        new Error("Background forwarding refused; running in place"),
      );
      return null;
    }
    annotateActiveSpan({
      "cubby.forward": "placed",
      "cubby.forward.id": forwardId,
      "cloudflare.forwarded_placement": placement,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Background forwarding failed: ${response.status}`);
    }
    return { response, forwardId, startedAt };
  } catch (error) {
    captureForwardUnknownOutcome(error, {
      event,
      forwardId,
      phase: response ? "response" : "fetch",
      startedAt,
      response,
    });
    throw error;
  }
}

/** Reports where the placed callee ran and its forward correlation ID back to its caller. */
export function withPlacement(
  request: Request,
  response: Response,
  env?: Pick<Partial<Env>, "CUBBY_WORKER_NAME">,
) {
  const placement = request.headers.get("cf-placement");
  if (placement) response.headers.set(PLACEMENT_HEADER, placement);
  const forwardId = request.headers.get(FORWARD_ID_HEADER);
  if (forwardId) response.headers.set(FORWARD_ID_HEADER, forwardId);
  if (env) response.headers.set(WORKER_HEADER, resolveWorkerName(env));
  return response;
}
