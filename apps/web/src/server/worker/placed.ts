import { createHmac, timingSafeEqual } from "node:crypto";

import * as Sentry from "@sentry/cloudflare";
import { z } from "zod";

import { annotateActiveSpan } from "~/server/observability/tracing";

/**
 * Placement applies to the default fetch handler, not queue or scheduled events:
 * https://developers.cloudflare.com/workers/configuration/placement/#placement-behavior
 * Background events re-enter that handler through the `BACKGROUND_WORKER` self
 * binding so their database round trips start next to Postgres.
 */
export const PLACED_PATH = "/__internal/background";
// Sentry collects request headers; it always filters names containing "key".
const KEY_HEADER = "x-cubby-background-key";
// Cloudflare documents `cf-placement` on the callee's request; the callee echoes it.
const PLACEMENT_HEADER = "x-cubby-placement";
// Joins the caller's forwarding span/error with the placed callee invocation.
export const FORWARD_ID_HEADER = "x-cubby-forward-id";

// Service binding requests carry no caller identity a public request cannot
// forge, and the binding drops `props`, so the caller proves itself with a key
// derived from a secret both sides already hold.
const forwardKey = (env: Env) =>
  createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update("cubby.background-forward.2")
    .digest("hex");

export const placedEventSchema = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("queue"),
    queue: z.string(),
    bodies: z.array(z.unknown()),
  }),
  z.object({
    event: z.literal("scheduled"),
    cron: z.string(),
    scheduledTime: z.number(),
  }),
]);
export type PlacedEvent = z.infer<typeof placedEventSchema>;

export function isPlacedRequest(request: Request, env: Env) {
  const key = request.headers.get(KEY_HEADER);
  if (request.method !== "POST" || !key || !env.BETTER_AUTH_SECRET)
    return false;
  const actual = new TextEncoder().encode(key);
  const expected = new TextEncoder().encode(forwardKey(env));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Runs the event in the placed fetch handler. Returns null when the event must
 * run in this invocation instead: no binding (local dev, the workerd harness) or
 * a callee that refused the route (an old version, a key mismatch), so a bad
 * binding never stops background work. Any other failure throws, which is what
 * an in-place failure of the same event does.
 */
export async function forwardToPlaced(env: Env, event: PlacedEvent) {
  if (!env.BACKGROUND_WORKER) return null;
  const startedAt = performance.now();
  const forwardId = crypto.randomUUID();
  annotateActiveSpan({ "cubby.forward.id": forwardId });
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
    return response;
  } catch (error) {
    // Capture on this invocation's event, not a sampled span. Never record the
    // envelope or upstream body: an HTTP failure does not prove work was unsent.
    Sentry.captureException(error, {
      mechanism: {
        handled: false,
        type: `auto.faas.cloudflare.${event.event}`,
      },
      captureContext: {
        contexts: {
          background_forward: {
            event: event.event,
            forward_id: forwardId,
            phase: response ? "response" : "fetch",
            status: response?.status,
            duration_ms: Math.round(performance.now() - startedAt),
            placement:
              response?.headers.get(PLACEMENT_HEADER) ??
              response?.headers.get("cf-placement"),
            cf_ray: response?.headers.get("cf-ray"),
            execution_outcome: "unknown",
          },
        },
      },
    });
    throw error;
  }
}

/** Reports where the placed callee ran back to its caller. */
export function withPlacement(request: Request, response: Response) {
  const placement = request.headers.get("cf-placement");
  if (placement) response.headers.set(PLACEMENT_HEADER, placement);
  return response;
}
