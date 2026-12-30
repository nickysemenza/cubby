import { createHmac, timingSafeEqual } from "node:crypto";

import * as Sentry from "@sentry/cloudflare";
import { z } from "zod";

import { createLogger } from "~/server/observability/log";
import {
  annotateActiveSpan,
  getRequestId,
} from "~/server/observability/tracing";
import {
  CUBBY_BACKGROUND_WORKER_NAME,
  isBackgroundWorker,
  resolveWorkerName,
} from "~/server/worker/worker-name";

const forwardLog = createLogger("placed-forward");
const MAX_CORRELATION_MESSAGE_IDS = 50;

/**
 * Placement applies to the default fetch handler, not queue or scheduled events:
 * https://developers.cloudflare.com/workers/configuration/placement/#placement-behavior
 * Background events and (when enabled) MCP requests enter `cubby-background`
 * through the `BACKGROUND_WORKER` binding so heavy work stays isolated from
 * `cubby`'s web/API isolates while still running next to Postgres.
 */
export const PLACED_PATH = "/__internal/background";
export const MCP_PATH = "/api/mcp";
// Sentry collects request headers; it always filters names containing "key".
const KEY_HEADER = "x-cubby-background-key";
const MCP_FORWARD_KEY_HEADER = "x-cubby-mcp-forward-key";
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

const mcpForwardKey = (env: Env) =>
  createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update("cubby.mcp-forward.1")
    .digest("hex");

const placedQueueMessageSchema = z.object({
  id: z.string().optional(),
  attempts: z.number().int().nonnegative().optional(),
  body: z.unknown(),
});
export type PlacedQueueMessage = z.infer<typeof placedQueueMessageSchema>;

export const placedEventSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("queue"),
    queue: z.string(),
    messages: z.array(placedQueueMessageSchema),
  }),
  z.object({
    event: z.literal("scheduled"),
    cron: z.string(),
    scheduledTime: z.number(),
  }),
]);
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
  if (event.event === "queue") {
    const messageIds = event.messages
      .flatMap((message) => (message.id ? [message.id] : []))
      .slice(0, MAX_CORRELATION_MESSAGE_IDS);
    return {
      queue: event.queue,
      message_count: event.messages.length,
      ...(messageIds.length > 0 ? { message_ids: messageIds } : {}),
    };
  }
  return {
    cron: event.cron,
    scheduled_time: event.scheduledTime,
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

export function isForwardedMcpRequest(request: Request, env: Env) {
  const key = request.headers.get(MCP_FORWARD_KEY_HEADER);
  if (!key || !env.BETTER_AUTH_SECRET) return false;
  const actual = new TextEncoder().encode(key);
  const expected = new TextEncoder().encode(mcpForwardKey(env));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Strip the internal MCP hop key before handing the request to Start/MCP while
 * keeping URL, method, headers, body stream, and abort signal intact.
 */
export function stripInternalMcpHeaders(request: Request): Request {
  if (!request.headers.has(MCP_FORWARD_KEY_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(MCP_FORWARD_KEY_HEADER);
  return new Request(request, { headers });
}

/**
 * MCP forwarding has its own plain config switch (`FORWARD_MCP_TO_BACKGROUND`)
 * and never recurses: requests already on `cubby-background` or already
 * carrying a valid internal MCP hop key always serve in place.
 */
export function shouldForwardMcp(request: Request, env: Env): boolean {
  if (env.FORWARD_MCP_TO_BACKGROUND !== "true") return false;
  if (isBackgroundWorker(env)) return false;
  if (isForwardedMcpRequest(request, env)) return false;
  return true;
}

function mcpForwardErrorResponse(input: {
  reason: "MCP_FORWARD_UNAVAILABLE" | "MCP_FORWARD_FAILED";
  cause: string;
  forwardId: string;
  requestId?: string;
  sentryEventId?: string;
  elapsedMs: number;
  dispatched: boolean;
}): Response {
  const request = input.requestId ? `; Cubby request ${input.requestId}` : "";
  const sentry = input.sentryEventId ? `; Sentry ${input.sentryEventId}` : "";
  const next = input.dispatched
    ? " The request may have been dispatched; check affected records before retrying."
    : "";
  const headers = new Headers({
    "cache-control": "no-store",
    [FORWARD_ID_HEADER]: input.forwardId,
  });
  if (input.sentryEventId)
    headers.set("x-sentry-event-id", input.sentryEventId);
  // Always return 500 (never 503): 503 invites MCP clients or proxies to replay
  // a request that may already have been dispatched to `cubby-background`.
  return Response.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32603,
        message: `Cubby MCP forwarding failed: ${input.cause} (after ${input.elapsedMs} ms${request}${sentry}).${next}`,
        data: {
          code: "INTERNAL_SERVER_ERROR",
          reason: input.reason,
          forwardId: input.forwardId,
          elapsedMs: input.elapsedMs,
          ...(input.requestId ? { requestId: input.requestId } : {}),
        },
      },
    },
    { status: 500, headers },
  );
}

/**
 * Forward one `/api/mcp` request to `cubby-background` without buffering its
 * request or response streams, preserving public URL/origin, query params,
 * auth/client headers, and client cancellation. Never retries and never falls
 * back to serving in place on binding failure.
 */
export async function forwardMcpRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.signal.aborted) {
    return new Response(null, {
      status: 499,
      headers: { "cache-control": "no-store" },
    });
  }
  const startedAt = performance.now();
  const forwardId = crypto.randomUUID();
  const requestId = getRequestId(request.headers);
  const worker = resolveWorkerName(env);
  annotateActiveSpan({
    "cubby.forward.id": forwardId,
    "cubby.forward.target": CUBBY_BACKGROUND_WORKER_NAME,
  });
  if (!env.BACKGROUND_WORKER || !env.BETTER_AUTH_SECRET) {
    const cause = !env.BACKGROUND_WORKER
      ? "BACKGROUND_WORKER binding is unavailable"
      : "BETTER_AUTH_SECRET is unavailable";
    const error = new Error(`MCP forwarding misconfigured: ${cause}`);
    forwardLog.warn("mcp_forward_failed", {
      worker,
      forwardId,
      phase: "binding",
      executionOutcome: "not_sent",
      error,
    });
    const sentryEventId = Sentry.captureException(error, {
      mechanism: { handled: false, type: "auto.http.cloudflare" },
      captureContext: {
        tags: { worker, forward_id: forwardId },
        contexts: {
          mcp_forward: {
            forward_id: forwardId,
            target_worker: CUBBY_BACKGROUND_WORKER_NAME,
            phase: "binding",
            execution_outcome: "not_sent",
          },
        },
      },
    });
    return mcpForwardErrorResponse({
      reason: "MCP_FORWARD_UNAVAILABLE",
      cause,
      forwardId,
      requestId,
      sentryEventId,
      elapsedMs: Math.round(performance.now() - startedAt),
      dispatched: false,
    });
  }

  const headers = new Headers(request.headers);
  headers.set(MCP_FORWARD_KEY_HEADER, mcpForwardKey(env));
  headers.set(FORWARD_ID_HEADER, forwardId);
  const forwarded = new Request(request, { headers, redirect: "manual" });

  try {
    const response: Response = await env.BACKGROUND_WORKER.fetch(forwarded);
    const placement =
      response.headers.get(PLACEMENT_HEADER) ??
      response.headers.get("cf-placement") ??
      undefined;
    annotateActiveSpan({
      "cubby.forward": "mcp",
      "cubby.forward.id": forwardId,
      "cubby.forward.target": CUBBY_BACKGROUND_WORKER_NAME,
      "cloudflare.forwarded_placement": placement,
    });
    return response;
  } catch (error) {
    if (request.signal.aborted) {
      annotateActiveSpan({
        "cubby.forward": "mcp_cancelled",
        "cubby.forward.id": forwardId,
        "cubby.forward.target": CUBBY_BACKGROUND_WORKER_NAME,
      });
      return new Response(null, {
        status: 499,
        headers: {
          "cache-control": "no-store",
          [FORWARD_ID_HEADER]: forwardId,
        },
      });
    }
    const durationMs = Math.round(performance.now() - startedAt);
    forwardLog.warn("mcp_forward_failed", {
      worker,
      forwardId,
      phase: "fetch",
      durationMs,
      executionOutcome: "unknown",
      error,
    });
    const sentryEventId = Sentry.captureException(error, {
      mechanism: { handled: false, type: "auto.http.cloudflare" },
      captureContext: {
        tags: { worker, forward_id: forwardId },
        contexts: {
          mcp_forward: {
            forward_id: forwardId,
            target_worker: CUBBY_BACKGROUND_WORKER_NAME,
            phase: "fetch",
            duration_ms: durationMs,
            execution_outcome: "unknown",
          },
        },
      },
    });
    return mcpForwardErrorResponse({
      reason: "MCP_FORWARD_FAILED",
      cause: error instanceof Error ? error.message : String(error),
      forwardId,
      requestId,
      sentryEventId,
      elapsedMs: durationMs,
      dispatched: true,
    });
  }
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
 * run in this invocation instead: no binding (local dev, the workerd harness) or
 * a callee that refused the route (an old version, a key mismatch), so a bad
 * binding never stops background work. Any other failure throws, which is what
 * an in-place failure of the same event does.
 */
export async function forwardToPlaced(env: Env, event: PlacedEvent) {
  if (!env.BACKGROUND_WORKER || isBackgroundWorker(env)) return null;
  const startedAt = performance.now();
  const forwardId = crypto.randomUUID();
  annotateActiveSpan({
    "cubby.forward.id": forwardId,
    "cubby.forward.target": CUBBY_BACKGROUND_WORKER_NAME,
  });
  let response: Response | undefined;
  try {
    const forwarded: Response = await env.BACKGROUND_WORKER.fetch(
      `https://internal${PLACED_PATH}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [KEY_HEADER]: forwardKey(env),
          [FORWARD_ID_HEADER]: forwardId,
        },
        body: JSON.stringify(event),
      },
    );
    response = forwarded;
    const placement =
      response.headers.get(PLACEMENT_HEADER) ??
      response.headers.get("cf-placement") ??
      undefined;
    if (response.status === 404) {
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
    if (!response.ok)
      throw new Error(`Background forwarding failed: ${response.status}`);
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
