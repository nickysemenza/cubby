import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";

import * as ssrDispatch from "#web/browser-operation-dispatch";
import { browserOperationPath } from "~/lib/browser-operation-path";
import { runWithExecutionCtx } from "~/server/cf-env";
import {
  API_AUTH,
  BROWSER_AUTH,
  type Channel,
  type Principal,
} from "~/server/http/authenticate";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import * as workerDispatch from "./browser-operation-dispatch";
import { createOperationDispatch } from "./operation-dispatch.server";

const principal = (channel: Channel, responseHeaders = new Headers()) =>
  fromPartial<Principal>({
    channel,
    credential: channel === "browser" ? "cookie" : "api-key",
    context: fromPartial<AuthenticatedOperationContext>({}),
    client: null,
    delegation: null,
    budget: null,
    session: null,
    responseHeaders,
  });

const post = (operation: string, headers: HeadersInit = {}) =>
  new Request(`https://cubby.example${browserOperationPath(operation)}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ operation, input: {} }),
  });

describe("operation endpoint", () => {
  it("resolves the SSR dispatch contract to the Worker implementation", () => {
    expectTypeOf(ssrDispatch).toEqualTypeOf<typeof workerDispatch>();
    expect(ssrDispatch.handleBrowserOperationDispatch).toBe(
      workerDispatch.handleBrowserOperationDispatch,
    );
  });

  it("reads a gzipped body", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: null }));
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () => principal("native"),
      loadOperationHandler: async () => handler,
    });
    const plain = post("entity.detail");
    const response = await handleOperationRequest(
      new Request(plain.url, {
        method: "POST",
        headers: { "content-encoding": "gzip" },
        body: await new Response(
          plain.body?.pipeThrough(new CompressionStream("gzip")),
        ).arrayBuffer(),
      }),
    );

    expect(response.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("answers plain JSON and refuses internal operations to API clients", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: null }));
    const loadOperationHandler = vi.fn(async () => handler);
    const authenticate = vi.fn(async () => principal("cli"));
    const { handleOperationRequest } = createOperationDispatch({
      authenticate,
      loadOperationHandler,
    });
    const request = post("entity.detail", { "x-api-key": "synthetic-key" });
    const response = await handleOperationRequest(request);

    expect(response.status).toBe(200);
    expect(authenticate).toHaveBeenCalledWith(request, API_AUTH);
    expect(loadOperationHandler).toHaveBeenCalledWith("entity.detail");
    expect(await response.json()).toEqual({ ok: true, data: null });

    // Apple, the CLI and API keys see only capability and view operations.
    const internal = await handleOperationRequest(
      post("calendar.getCredential"),
    );
    expect(internal.status).toBe(404);
    expect(await internal.json()).toMatchObject({
      code: "NOT_FOUND",
      reason: "OPERATION_NOT_FOUND",
    });
    expect(loadOperationHandler).toHaveBeenCalledOnce();
  });

  it("uses one correlation ID for the handler and its failure", async () => {
    let handledRequestId: string | undefined;
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () => principal("native"),
      loadOperationHandler:
        async () =>
        async ({ request }) => {
          handledRequestId = request.requestId;
          throw new Error("synthetic handler error");
        },
    });

    for (const ray of [undefined, "0123456789abcdef-SEA"]) {
      const headers = new Headers();
      if (ray) headers.set("cf-ray", ray);
      const response = await handleOperationRequest(
        post("entity.detail", headers),
      );
      expect(response.status).toBe(500);
      const uuidPattern = expect.stringMatching(/^[\da-f-]{36}$/u);
      expect(handledRequestId).toEqual(ray ?? uuidPattern);
      expect(await response.json()).toMatchObject({
        requestId: handledRequestId,
      });
    }
  });

  it("selects browser auth from the surface header and forwards auth headers", async () => {
    const authenticate = vi.fn(async () =>
      principal("browser", new Headers({ "set-auth-token": "rotated-token" })),
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate,
      loadOperationHandler: async () => async () => ({
        ok: false,
        error: { code: "CONFLICT", message: "Synthetic conflict" },
      }),
    });
    const request = post("calendar.getCredential", {
      "x-cubby-surface": "browser",
    });
    const response = await handleOperationRequest(request);

    // The browser's writes audit as `web`, and it reaches internal plumbing.
    expect(authenticate).toHaveBeenCalledWith(request, BROWSER_AUTH);
    expect(response.status).toBe(409);
    expect(response.headers.get("set-auth-token")).toBe("rotated-token");
    expect(await response.json()).toEqual({
      code: "CONFLICT",
      message: "Synthetic conflict",
    });
  });

  it("keeps authentication refusals and failures separate from input errors", async () => {
    const loadOperationHandler = vi.fn();
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () => ({
        status: 403,
        code: "FORBIDDEN",
        message: "Same-origin request required",
      }),
      loadOperationHandler,
    });
    const response = await handleOperationRequest(post("entity.mutate"));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "FORBIDDEN",
      diagnostics: { operation: "dispatch", stage: "context" },
    });
    expect(loadOperationHandler).not.toHaveBeenCalled();

    const { handleOperationRequest: failingAuthentication } =
      createOperationDispatch({
        authenticate: async () => {
          throw new Error("Failed to get session", {
            cause: new Error("Synthetic database acquisition failure"),
          });
        },
        loadOperationHandler,
      });
    const renewal = post("imageProcessing.renew");
    const failure = await failingAuthentication(renewal);
    expect(failure.status).toBe(500);
    expect(await failure.json()).toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "The operation could not be completed",
      diagnostics: { operation: "dispatch", stage: "context", causes: [] },
    });
    expect(renewal.bodyUsed).toBe(false);
    expect(loadOperationHandler).not.toHaveBeenCalled();

    const { handleOperationRequest: authenticatedRequest } =
      createOperationDispatch({
        authenticate: async () => principal("cli"),
        loadOperationHandler,
      });
    const malformed = await authenticatedRequest(
      new Request("https://cubby.example/api/operations/entity.detail", {
        method: "POST",
        body: JSON.stringify({ unexpected: true }),
      }),
    );
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({
      code: "BAD_REQUEST",
      reason: "INVALID_INPUT",
      diagnostics: { stage: "input" },
    });
    expect(loadOperationHandler).not.toHaveBeenCalled();
  });

  it("streams a workflow subscription as NDJSON result envelopes", async () => {
    const loadWorkflowStreamHandler = vi.fn(
      async () => async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue({
              ok: true as const,
              data: { at: new Date("2026-01-02T03:04:05.000Z") },
            });
            controller.enqueue({
              ok: false as const,
              error: { code: "INTERNAL_SERVER_ERROR", message: "Stopped" },
              readMarker: "synthetic-marker",
            });
            controller.close();
          },
        }),
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () => principal("browser"),
      loadWorkflowStreamHandler,
    });
    const response = await handleOperationRequest(
      post("product.backfillUPCImages", { "x-cubby-surface": "browser" }),
    );

    expect(response.headers.get("content-type")).toContain(
      "application/x-ndjson",
    );
    expect(
      (await response.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { ok: true, data: { at: "2026-01-02T03:04:05.000Z" } },
      {
        ok: false,
        error: { code: "INTERNAL_SERVER_ERROR", message: "Stopped" },
        readMarker: "synthetic-marker",
      },
    ]);
    expect(loadWorkflowStreamHandler).toHaveBeenCalledWith(
      "product.backfillUPCImages",
    );
  });

  it("holds the request open for batch items and stops queued ones when the body is cancelled", async () => {
    const release = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const handler = vi.fn(
      async ({ request }: { request: { signal: AbortSignal } }) => {
        signals.push(request.signal);
        await release.promise;
        return { ok: true as const, data: null };
      },
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () => principal("browser"),
      loadOperationHandler: async () => handler,
    });
    const operations = Array.from({ length: 6 }, () => "entity.detail");
    const waitUntil: Promise<unknown>[] = [];
    const response = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        handleOperationRequest(
          new Request(
            `https://cubby.example${browserOperationPath(operations)}`,
            {
              method: "POST",
              headers: { "x-cubby-surface": "browser" },
              body: JSON.stringify({
                batch: operations.map((operation) => ({
                  operation,
                  input: {},
                })),
              }),
            },
          ),
        ),
    );

    // The request's database scope closes only after this work settles.
    expect(waitUntil).toHaveLength(1);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(4));
    await response.body?.cancel();
    await vi.waitFor(() =>
      expect(signals.every((signal) => signal.aborted)).toBe(true),
    );
    release.resolve();
    await Promise.all(waitUntil);
    // The two items queued behind the concurrency limit never ran.
    expect(handler).toHaveBeenCalledTimes(4);
  });
});
