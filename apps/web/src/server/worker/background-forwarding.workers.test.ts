import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import { getExecutionCtx } from "~/server/cf-env";
import {
  inHttpRequest,
  recordDatabaseWrite,
  registerFreshnessMember,
} from "~/server/db/freshness/member-marker";
import { getRequestDbScope } from "~/server/db/request-scope";

import { handleHttpRequest } from "./http";
import { FORWARD_ID_HEADER, forwardToPlaced } from "./placed";

const SECRET = "synthetic-worker-forwarding-secret";
const HYPERDRIVE = {
  connectionString: "postgres://synthetic:synthetic@127.0.0.1:1/synthetic",
};
const WEB_VERSION = {
  id: "web-version-1",
  tag: "web",
  timestamp: "2026-04-01T00:00:00Z",
};
const BG_VERSION = {
  id: "bg-version-1",
  tag: "bg",
  timestamp: "2026-04-01T00:00:00Z",
};

function createTrackedCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    },
    drain: () => Promise.allSettled(pending),
  };
}

function makeEnv(
  overrides: Partial<Env> & { MAINTENANCE_MODE?: string } = {},
): Env {
  return fromPartial<Env>({
    NODE_ENV: "production",
    BETTER_AUTH_SECRET: SECRET,
    APP_ORIGIN: "https://cubby.nickysemenza.com",
    CUBBY_WORKER_NAME: "cubby",
    FORWARD_MCP_TO_BACKGROUND: "true",
    HYPERDRIVE,
    HYPERDRIVE_CACHED: HYPERDRIVE,
    HYPERDRIVE_STRONG_STATEMENT_TIMEOUT_MS: "30000",
    HYPERDRIVE_CACHED_STATEMENT_TIMEOUT_MS: "30000",
    CF_VERSION_METADATA: WEB_VERSION,
    ...overrides,
  });
}

describe("two-Worker MCP & background forwarding in workerd", () => {
  it("never recurses even if BACKGROUND_WORKER points back to cubby or cubby-background", async () => {
    const backgroundFetches = vi.fn();
    const localExecutions = vi.fn();

    // Case 1: misconfigured self-binding on `cubby` — HMAC hop key stops after 1 hop.
    const selfWebCtx = createTrackedCtx();
    const selfEnv = makeEnv({
      CUBBY_WORKER_NAME: "cubby",
      FORWARD_MCP_TO_BACKGROUND: "true",
      BACKGROUND_WORKER: fromPartial({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req =
            input instanceof Request ? input : new Request(input, init);
          backgroundFetches(req.headers.get(FORWARD_ID_HEADER));
          return handleHttpRequest(req, selfEnv, selfWebCtx.ctx, {
            invokeApp: async (served) => {
              localExecutions(served.url);
              return Response.json({
                ok: true,
                hops: backgroundFetches.mock.calls.length,
              });
            },
          });
        },
      }),
    });

    const selfResponse = await handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      selfEnv,
      selfWebCtx.ctx,
    );
    expect(selfResponse.status).toBe(200);
    expect(await selfResponse.json()).toEqual({ ok: true, hops: 1 });
    expect(backgroundFetches).toHaveBeenCalledTimes(1);
    expect(localExecutions).toHaveBeenCalledTimes(1);
    await selfWebCtx.drain();

    // Case 2: request on `cubby-background` ends there even if FORWARD_MCP_TO_BACKGROUND
    // and BACKGROUND_WORKER were misconfigured on it.
    const forbiddenFetch = vi.fn();
    const bgCtx = createTrackedCtx();
    const bgEnv = makeEnv({
      CUBBY_WORKER_NAME: "cubby-background",
      FORWARD_MCP_TO_BACKGROUND: "true",
      CF_VERSION_METADATA: BG_VERSION,
      BACKGROUND_WORKER: fromPartial({ fetch: forbiddenFetch }),
    });
    const bgResponse = await handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      }),
      bgEnv,
      bgCtx.ctx,
      {
        invokeApp: async () => Response.json({ handledBy: "background" }),
      },
    );
    expect(bgResponse.status).toBe(200);
    expect(bgResponse.headers.get("x-cubby-worker")).toBe("cubby-background");
    expect(await bgResponse.json()).toEqual({ handledBy: "background" });
    expect(forbiddenFetch).not.toHaveBeenCalled();

    // Placed background event forwarding also refuses to forward from cubby-background.
    const placedAttempt = await forwardToPlaced(bgEnv, {
      event: "queue",
      queue: "cubby-background",
      messages: [],
    });
    expect(placedAttempt).toBeNull();
    expect(forbiddenFetch).not.toHaveBeenCalled();
    await bgCtx.drain();
  });

  it("streams forwarded MCP responses incrementally, preserves origin/headers/freshness/DB scope, and propagates client cancellation", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const bgCtx = createTrackedCtx();
    const webCtx = createTrackedCtx();

    let observedRequest: {
      url: string;
      origin: string | undefined;
      auth: string | null;
      clientIp: string | null;
      ray: string | null;
      hasInternalKey: boolean;
      inHttp: boolean;
      mcpDb: boolean | undefined;
    } | null = null;
    let streamController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    const streamCancelled = Promise.withResolvers<unknown>();
    let dbClosed = false;

    const bgEnv = makeEnv({
      CUBBY_WORKER_NAME: "cubby-background",
      FORWARD_MCP_TO_BACKGROUND: "false",
      CF_VERSION_METADATA: BG_VERSION,
      BACKGROUND_WORKER: undefined,
    });
    const webEnv = makeEnv({
      CUBBY_WORKER_NAME: "cubby",
      FORWARD_MCP_TO_BACKGROUND: "true",
      CF_VERSION_METADATA: WEB_VERSION,
      BACKGROUND_WORKER: fromPartial({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req =
            input instanceof Request ? input : new Request(input, init);
          return handleHttpRequest(req, bgEnv, bgCtx.ctx, {
            invokeApp: async (served) => {
              const scope = getRequestDbScope();
              if (scope) {
                scope.runtimes.strong = {
                  close: async () => {
                    dbClosed = true;
                  },
                } as never;
              }
              observedRequest = {
                url: served.url,
                origin: getExecutionCtx()?.origin,
                auth: served.headers.get("authorization"),
                clientIp: served.headers.get("cf-connecting-ip"),
                ray: served.headers.get("cf-ray"),
                hasInternalKey: served.headers.has("x-cubby-mcp-forward-key"),
                inHttp: inHttpRequest(),
                mcpDb: scope?.connections.mcp,
              };
              registerFreshnessMember(
                {
                  userId: "00000000-0000-4000-8000-000000000001" as never,
                  sessionId: null,
                },
                "mcp",
              );
              await recordDatabaseWrite("synthetic.test");
              const body = new ReadableStream<Uint8Array>({
                start(controller) {
                  streamController = controller;
                  controller.enqueue(encoder.encode("event: one\n\n"));
                },
                cancel(reason) {
                  streamCancelled.resolve(reason);
                },
              });
              return new Response(body, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              });
            },
          });
        },
      }),
    });

    const response = await handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp?surface=apps", {
        method: "POST",
        headers: {
          authorization: "Bearer synthetic-oauth-token",
          "cf-connecting-ip": "203.0.113.42",
          "cf-ray": "1234567890abcdef-SJC",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
      }),
      webEnv,
      webCtx.ctx,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-cubby-worker")).toBe("cubby-background");
    expect(response.headers.get("x-cubby-worker-version")).toBe(BG_VERSION.id);
    expect(response.headers.get("x-request-id")).toBe("1234567890abcdef-SJC");
    expect(response.headers.get("set-cookie")).toContain("cubby.last_write=");
    expect(observedRequest).toEqual({
      url: "https://cubby.nickysemenza.com/api/mcp?surface=apps",
      origin: "https://cubby.nickysemenza.com",
      auth: "Bearer synthetic-oauth-token",
      clientIp: "203.0.113.42",
      ray: "1234567890abcdef-SJC",
      hasInternalKey: false,
      inHttp: true,
      mcpDb: true,
    });

    // Chunk 1 arrives while stream is still open (no buffering) and DB scope stays alive.
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toBe("event: one\n\n");
    expect(dbClosed).toBe(false);

    // Chunk 2 streams through incrementally.
    streamController!.enqueue(encoder.encode("event: two\n\n"));
    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(decoder.decode(second.value)).toBe("event: two\n\n");

    // Client cancellation propagates to the background stream and closes DB scope.
    await reader.cancel("client-disconnected");
    await expect(streamCancelled.promise).resolves.toBe("client-disconnected");
    await bgCtx.drain();
    await webCtx.drain();
    expect(dbClosed).toBe(true);
  });

  it("propagates pre-response client abort signal across the MCP forward", async () => {
    const abortObserved = Promise.withResolvers<boolean>();
    const webCtx = createTrackedCtx();
    const bgCtx = createTrackedCtx();
    const bgEnv = makeEnv({
      CUBBY_WORKER_NAME: "cubby-background",
      FORWARD_MCP_TO_BACKGROUND: "false",
      BACKGROUND_WORKER: undefined,
    });
    const webEnv = makeEnv({
      BACKGROUND_WORKER: fromPartial({
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          const req =
            input instanceof Request ? input : new Request(input, init);
          return handleHttpRequest(req, bgEnv, bgCtx.ctx, {
            invokeApp: (served) =>
              new Promise<Response>((_resolve, reject) => {
                served.signal.addEventListener(
                  "abort",
                  () => {
                    abortObserved.resolve(true);
                    reject(new DOMException("Aborted", "AbortError"));
                  },
                  { once: true },
                );
              }),
          });
        },
      }),
    });

    const controller = new AbortController();
    const pending = handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call" }),
        signal: controller.signal,
      }),
      webEnv,
      webCtx.ctx,
    );
    await Promise.resolve();
    controller.abort(new Error("client-aborted"));
    const response = await pending;
    expect(await abortObserved.promise).toBe(true);
    expect(response.status).toBe(499);
    await bgCtx.drain();
    await webCtx.drain();
  });

  it("never replays or falls back on binding failure and returns a non-503 JSON-RPC error", async () => {
    const bindingFetch = vi
      .fn()
      .mockRejectedValue(new Error("synthetic background isolate reset"));
    const fallbackInvoke = vi.fn();
    const webCtx = createTrackedCtx();
    const webEnv = makeEnv({
      CUBBY_WORKER_NAME: "cubby",
      FORWARD_MCP_TO_BACKGROUND: "true",
      BACKGROUND_WORKER: fromPartial({ fetch: bindingFetch }),
    });

    const response = await handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp", {
        method: "POST",
        headers: { "cf-ray": "1234567890abcdef-SJC" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
        }),
      }),
      webEnv,
      webCtx.ctx,
      { invokeApp: fallbackInvoke },
    );

    expect(bindingFetch).toHaveBeenCalledTimes(1);
    expect(fallbackInvoke).not.toHaveBeenCalled();
    expect(response.status).toBe(500);
    expect(response.headers.get("x-cubby-worker")).toBe("cubby");
    const payload = (await response.json()) as {
      jsonrpc: string;
      error: { code: number; message: string; data: { reason: string } };
    };
    expect(payload.jsonrpc).toBe("2.0");
    expect(payload.error.code).toBe(-32603);
    expect(payload.error.data.reason).toBe("MCP_FORWARD_FAILED");
    expect(payload.error.message).toContain("may have been dispatched");
    await webCtx.drain();
  });

  it("serves /api/mcp in place on cubby when FORWARD_MCP_TO_BACKGROUND is false", async () => {
    const bindingFetch = vi.fn();
    const inPlaceInvoke = vi
      .fn()
      .mockResolvedValue(Response.json({ servedInPlace: true }));
    const webCtx = createTrackedCtx();
    const webEnv = makeEnv({
      CUBBY_WORKER_NAME: "cubby",
      FORWARD_MCP_TO_BACKGROUND: "false",
      BACKGROUND_WORKER: fromPartial({ fetch: bindingFetch }),
    });

    const response = await handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp?surface=apps", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
      }),
      webEnv,
      webCtx.ctx,
      { invokeApp: inPlaceInvoke },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-cubby-worker")).toBe("cubby");
    expect(await response.json()).toEqual({ servedInPlace: true });
    expect(inPlaceInvoke).toHaveBeenCalledTimes(1);
    expect(bindingFetch).not.toHaveBeenCalled();
    await webCtx.drain();
  });

  it("runs maintenance mode and Apple client update gate on cubby before forwarding, and respects maintenance on cubby-background", async () => {
    const bindingFetch = vi.fn();
    const webCtx = createTrackedCtx();
    const maintenanceWebEnv = makeEnv({
      MAINTENANCE_MODE: "true",
      BACKGROUND_WORKER: fromPartial({ fetch: bindingFetch }),
    });
    const maintenanceRes = await handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp", { method: "POST" }),
      maintenanceWebEnv,
      webCtx.ctx,
    );
    expect(maintenanceRes.status).toBe(503);
    expect(bindingFetch).not.toHaveBeenCalled();

    const outdatedAppleRes = await handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp", {
        method: "POST",
        headers: { "user-agent": "cubby-apple/0.0.1 (iOS; TestFlight)" },
      }),
      makeEnv({ BACKGROUND_WORKER: fromPartial({ fetch: bindingFetch }) }),
      webCtx.ctx,
    );
    expect(outdatedAppleRes.status).toBe(426);
    expect(bindingFetch).not.toHaveBeenCalled();

    const bgCtx = createTrackedCtx();
    const maintenanceBgRes = await handleHttpRequest(
      new Request("https://cubby.nickysemenza.com/api/mcp", { method: "POST" }),
      makeEnv({
        CUBBY_WORKER_NAME: "cubby-background",
        FORWARD_MCP_TO_BACKGROUND: "false",
        MAINTENANCE_MODE: "true",
        BACKGROUND_WORKER: undefined,
      }),
      bgCtx.ctx,
    );
    expect(maintenanceBgRes.status).toBe(503);
    expect(maintenanceBgRes.headers.get("x-cubby-worker")).toBe(
      "cubby-background",
    );
    await webCtx.drain();
    await bgCtx.drain();
  });
});
