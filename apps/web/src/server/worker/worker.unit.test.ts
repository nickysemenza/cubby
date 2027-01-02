import { BACKGROUND_TASK_MESSAGE_VERSION } from "@cubby/schemas/queue-messages";
import * as Sentry from "@sentry/tanstackstart-react";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { RunServices } from "~/domains/purchase-agent/server/service/environment";
import * as agentServices from "~/domains/purchase-import/server/operations/agent-services";
import {
  callPlacedRunService,
  withRemoteRunServices,
} from "~/domains/purchase-import/server/operations/run-service-client";
import { getAppOrigin, getAuthBindings, withCfEnv } from "~/server/cf-env";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";
import { sessionTokenHash } from "~/server/http/doorbell-session-cache";
import { handlers as appleAssociation } from "~/server/http/routes/well-known/apple-app-site-association";
import { handlers as oauthResource } from "~/server/http/routes/well-known/oauth-protected-resource";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";

import { dispatchDirectRoute, handleHttpRequest } from "./http";
import {
  FORWARD_ID_HEADER,
  forwardToPlaced,
  isInPlacedInvocation,
  PLACED_RUN_SERVICE_PATH,
  withPlacedInvocation,
} from "./placed";
import { handleQueueInvocation } from "./queue";
import { handleScheduledInvocation } from "./scheduled";

const sent: Sentry.ErrorEvent[] = [];
let sentryClient: Sentry.NodeClient | undefined;

function recordSentryEvents() {
  sent.length = 0;
  sentryClient = new Sentry.NodeClient({
    dsn: "https://public@o0.ingest.sentry.io/0",
    stackParser: Sentry.defaultStackParser,
    integrations: [],
    transport: () => ({
      send: async () => ({ statusCode: 200 }),
      flush: async () => true,
    }),
    beforeSend(event) {
      sent.push(event);
      return null;
    },
  });
  Sentry.setCurrentClient(sentryClient);
  sentryClient.init();
}

afterEach(async () => {
  vi.useRealTimers();
  await sentryClient?.close();
  sentryClient = undefined;
  Sentry.getCurrentScope().setClient(undefined);
});

const version = {
  id: "fixture-version",
  tag: "fixture",
  timestamp: "2026-01-01T00:00:00Z",
};
const context = { waitUntil: (_task: Promise<unknown>) => {} };

describe("Worker direct routes", () => {
  it("refuses an unsigned placed Run service call before reading its body", async () => {
    const request = new Request(
      `https://fixture.example${PLACED_RUN_SERVICE_PATH}`,
      { method: "POST", body: "not JSON" },
    );
    const response = await handleHttpRequest(
      request,
      fromPartial({ BETTER_AUTH_SECRET: "fixture-background-secret" }),
      context,
    );
    expect(response.status).toBe(404);
    expect(request.bodyUsed).toBe(false);
  });

  it.each([
    ["/.well-known/apple-app-site-association", appleAssociation.GET],
    ["/.well-known/oauth-protected-resource", oauthResource.GET],
  ] as const)("serves the existing GET handler for %s", async (path, get) => {
    const hyperdrive = {
      connectionString: "postgres://synthetic:synthetic@127.0.0.1:1/synthetic",
    };
    const request = new Request(`https://fixture.example${path}?source=test`, {
      headers: {
        "cf-ray": "1234567890abcdef-SJC",
        origin: "https://client.example",
      },
    });
    const expected = await get({ request, params: {} });
    const response = await handleHttpRequest(
      request,
      fromPartial<Env>({
        CF_VERSION_METADATA: version,
        HYPERDRIVE: hyperdrive,
      }),
      context,
    );

    expect(response.status).toBe(expected.status);
    expect(await response.text()).toBe(await expected.text());
    expect(Object.fromEntries(response.headers)).toMatchObject(
      Object.fromEntries(expected.headers),
    );
    expect(response.headers.get("x-request-id")).toBe("1234567890abcdef-SJC");
    expect(response.headers.get("x-cubby-worker-version")).toBe(version.id);
    expect(response.headers.get("server-timing")).toContain("db-query;dur=0");
  });

  it.each([
    ["HEAD", "/.well-known/apple-app-site-association"],
    ["POST", "/.well-known/apple-app-site-association"],
    ["OPTIONS", "/.well-known/oauth-protected-resource"],
    ["GET", "/.well-known/oauth-protected-resource/"],
    ["GET", "/.well-known/oauth-protected-resource/api/mcp"],
    ["GET", "/.well-known/oauth-protected-resource", "cubby-apple/0.0.1"],
    ["DELETE", "/api/mcp"],
    ["HEAD", "/api/mcp"],
    ["OPTIONS", "/api/mcp"],
    ["POST", "/api/mcp/"],
    ["POST", "/api/mcp", "cubby-apple/0.0.1"],
  ])("leaves %s %s to the router", (method, path, userAgent?: string) => {
    const url = new URL(path, "https://fixture.example");
    const request = new Request(url, {
      method,
      headers: userAgent ? { "user-agent": userAgent } : undefined,
    });
    expect(dispatchDirectRoute(request, url)).toBeUndefined();
  });
});

describe("placed Run services", () => {
  it("executes the wire call in the fetch invocation under the coordinator and database fences", async () => {
    const db = fromPartial<
      Parameters<typeof agentServices.fenceDispatchOnDb>[0]
    >({});
    const turn = {
      runId: crypto.randomUUID(),
      token: "synthetic-token",
      generation: crypto.randomUUID(),
    };
    const agentId = `purchase-repair:${turn.runId}`;
    const holdsClaim = vi.fn().mockResolvedValue(true);
    const getByName = vi.fn(() => ({ holdsClaim }));
    const dbFence = vi
      .spyOn(agentServices, "fenceDispatchOnDb")
      .mockResolvedValue(undefined);
    const wrote = vi.fn(() => ({ operationId: "synthetic-operation" }));
    const waiting = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<unknown>();
    const executor = vi
      .spyOn(agentServices, "runServicesFor")
      .mockImplementation((_env, ctx, _runId, options) => {
        expect(ctx).toBe(context);
        expect(isInPlacedInvocation()).toBe(true);
        const fence = () => options?.fence?.(db);
        return fromPartial<RunServices>({
          writeRepair: async (args, _model, signal) => {
            await fence();
            if ((args as { requestKey: string }).requestKey === "cancel") {
              waiting.resolve();
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                }),
              );
              canceled.resolve(signal.reason);
              signal.throwIfAborted();
            }
            return wrote();
          },
          productResearch: {
            reserve: async () => {
              await fence();
              return {
                kind: "reserved",
                revision: "synthetic",
                gtin: "00012345600012",
              };
            },
            verify: async ({ fundingRefused }) => {
              await fence();
              return {
                status: "unverified",
                reason: fundingRefused ? "funding_unavailable" : "stale_target",
              };
            },
          },
          mcpFetch: async (incoming, model) => {
            await fence();
            expect(model).toBe("synthetic");
            expect(incoming.headers.get("x-synthetic")).toBe("request");
            return new Response(await incoming.arrayBuffer(), {
              status: 201,
              statusText: "Synthetic",
              headers: { "x-synthetic": "response" },
            });
          },
        } satisfies Partial<RunServices>);
      });
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const response = await handleHttpRequest(
        new Request(url, init),
        env,
        context,
      );
      expect(response.headers.get(FORWARD_ID_HEADER)).toBeTruthy();
      return response;
    });
    const env = fromPartial<Env>({
      BETTER_AUTH_SECRET: "fixture-background-secret",
      PURCHASE_IMPORT_RUN: { getByName },
      BACKGROUND_WORKER: { fetch },
    });
    const services = withRemoteRunServices(
      fromPartial({ productResearch: {} }),
      async ([sent, method, args], signal) => {
        const answer = await callPlacedRunService(
          env,
          agentId,
          sent,
          method,
          args,
          signal,
        );
        if (!answer) throw new Error("The fixture Worker refused the route");
        return answer;
      },
      turn.runId,
      () => turn,
      () => true,
    );
    try {
      const write = (
        requestKey: string,
        signal = new AbortController().signal,
      ) => services.writeRepair({ requestKey }, "synthetic", signal);
      await expect(write("held")).resolves.toEqual({
        operationId: "synthetic-operation",
      });
      const research = {
        callId: "synthetic",
        generation: turn.generation,
        focus: "listing" as const,
      };
      await expect(
        services.productResearch?.reserve(research),
      ).resolves.toEqual({
        kind: "reserved",
        revision: "synthetic",
        gtin: "00012345600012",
      });
      await expect(
        services.productResearch?.verify({
          ...research,
          revision: "synthetic",
          sources: [],
          fundingRefused: true,
        }),
      ).resolves.toEqual({
        status: "unverified",
        reason: "funding_unavailable",
      });
      const bytes = Uint8Array.of(0, 128, 255);
      const response = await services.mcpFetch(
        new Request("https://fixture.example/api/mcp", {
          method: "POST",
          body: bytes,
          headers: { "x-synthetic": "request" },
        }),
        "synthetic",
      );
      expect(response.status).toBe(201);
      expect(response.statusText).toBe("Synthetic");
      expect(response.headers.get("x-synthetic")).toBe("response");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);

      holdsClaim.mockResolvedValueOnce(false);
      await expect(write("lost")).rejects.toThrow(
        "Coordinator has no Pass claim",
      );
      expect(wrote).toHaveBeenCalledOnce();
      expect(dbFence).toHaveBeenCalledTimes(4);
      expect(dbFence).toHaveBeenCalledWith(
        db,
        turn.runId,
        turn.token,
        turn.generation,
      );
      expect(getByName).toHaveBeenCalledWith(agentId);
      expect(holdsClaim).toHaveBeenCalledWith(turn.token, turn.generation);

      const abort = new AbortController();
      const pending = write("cancel", abort.signal).catch(
        (error: unknown) => error,
      );
      const started = await Promise.race([
        waiting.promise.then(() => true),
        pending.then((answer) => {
          throw new Error("The write ended before cancellation", {
            cause: answer,
          });
        }),
      ]);
      expect(started).toBe(true);
      const fetchSignal = fetch.mock.calls.at(-1)?.[1].signal;
      expect(fetchSignal?.aborted).toBe(false);
      abort.abort(new DOMException("Synthetic stop", "AbortError"));
      expect(fetchSignal?.aborted).toBe(true);
      expect(await pending).toMatchObject({
        name: "AbortError",
        message: "Synthetic stop",
      });
      await expect(canceled.promise).resolves.toMatchObject({
        name: "AbortError",
        message: "Synthetic stop",
      });
      expect(wrote).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledTimes(6);
    } finally {
      executor.mockRestore();
      dbFence.mockRestore();
    }
  });
});

describe("Worker event composition", () => {
  it("keeps concurrent binding scopes isolated and restores the caller", async () => {
    const outer = getAuthBindings();
    let release = () => {};
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withCfEnv(
      fromPartial<Env>({ APP_ORIGIN: "https://first.example" }),
      async () => {
        await ready;
        return getAppOrigin();
      },
    );
    const second = withCfEnv(
      fromPartial<Env>({ APP_ORIGIN: "https://second.example" }),
      async () => {
        release();
        await Promise.resolve();
        return getAppOrigin();
      },
    );
    expect(await Promise.all([first, second])).toEqual([
      "https://first.example",
      "https://second.example",
    ]);
    expect(getAuthBindings()).toBe(outer);
  });

  it("serves correlated maintenance without database or gateway bindings", async () => {
    const env = fromPartial<Env & { MAINTENANCE_MODE: string }>({
      MAINTENANCE_MODE: "true",
      CF_VERSION_METADATA: version,
    });
    const response = await handleHttpRequest(
      new Request("https://fixture.example/api/operations/entity.list", {
        headers: { "cf-ray": "1234567890abcdef-SJC" },
      }),
      env,
      context,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("x-request-id")).toBe("1234567890abcdef-SJC");
    expect(response.headers.get("retry-after")).toBe("300");
    expect(await response.json()).toMatchObject({
      error: { code: "MAINTENANCE" },
    });
  });

  it("returns correlated diagnostics for dispatch setup failures", async () => {
    const env = fromPartial<Env>({
      CF_VERSION_METADATA: version,
      E2E_AUTH_TEST_MODE: "true",
    });
    Object.defineProperty(env, "HYPERDRIVE", {
      get() {
        throw new Error("SQLSTATE 08006");
      },
    });
    const response = await handleHttpRequest(
      new Request("https://fixture.example/", {
        headers: { "cf-ray": "1234567890abcdef-SJC" },
      }),
      env,
      context,
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("x-request-id")).toBe("1234567890abcdef-SJC");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.text();
    expect(body).toContain("SQLSTATE 08006");
  });

  it("rejects unknown queues without acknowledging their payloads or resolving a DB", async () => {
    let acknowledgements = 0;
    const batch = fromPartial<Parameters<typeof handleQueueInvocation>[0]>({
      queue: "future-queue",
      messages: [
        {
          body: {},
          ack() {
            acknowledgements++;
          },
          retry() {},
        },
      ],
    });
    await expect(
      handleQueueInvocation(
        batch,
        fromPartial<Env>({ CF_VERSION_METADATA: version }),
        context,
      ),
    ).rejects.toThrow("Unexpected queue: future-queue");
    expect(acknowledgements).toBe(0);
  });

  it("acks retired legacy versions (v1-v3) without retrying", async () => {
    recordSentryEvents();
    const messages = [
      { id: "legacy-v1", body: { version: 1, kind: "legacy" } },
      { id: "legacy-v2", body: { version: 2, queueType: "background" } },
      {
        id: "legacy-v3",
        body: {
          version: BACKGROUND_TASK_MESSAGE_VERSION,
          queueType: "background",
          routine: true,
        },
      },
    ].map((entry) => ({
      ...entry,
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    }));
    await handleQueueInvocation(
      { queue: "cubby-background", messages },
      fromPartial<Env>({ CF_VERSION_METADATA: version }),
      context,
    );
    await sentryClient?.flush(1000);
    for (const message of messages) {
      expect(message.ack).toHaveBeenCalledTimes(1);
      expect(message.retry).not.toHaveBeenCalled();
    }
    expect(sent).toHaveLength(0);
  });

  it("retries unparseable current, future, or corrupt messages with backoff instead of acking during quiet hours", async () => {
    // 08:00 UTC is midnight Pacific (quiet hours).
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T08:00:00Z"),
    });
    recordSentryEvents();
    const messages = [
      {
        id: "skew-unknown-kind",
        attempts: 1,
        body: { version: 4, kind: "future_unknown_kind", payload: "synthetic" },
        expectedDelay: 30,
      },
      {
        id: "skew-extra-field",
        attempts: 2,
        body: {
          version: 4,
          kind: "field_fill",
          entity: "expense",
          recordId: "r1",
          extraFieldFromNewDeploy: true,
        },
        expectedDelay: 60,
      },
      {
        id: "skew-future-version",
        attempts: 3,
        body: { version: 5, kind: "next_gen_job" },
        expectedDelay: 120,
      },
      {
        id: "corrupt-version-zero",
        attempts: 4,
        body: { version: 0, kind: "bad" },
        expectedDelay: 240,
      },
      {
        id: "corrupt-string",
        attempts: 5,
        body: "not-an-object",
        expectedDelay: 300,
      },
    ].map(({ expectedDelay, ...entry }) => ({
      expectedDelay,
      message: {
        ...entry,
        ack: vi.fn(),
        retry: vi.fn(),
      },
    }));
    await handleQueueInvocation(
      {
        queue: "cubby-background",
        messages: messages.map((entry) => entry.message),
      },
      fromPartial<Env>({ CF_VERSION_METADATA: version }),
      context,
    );
    await sentryClient?.flush(1000);
    for (const { expectedDelay, message } of messages) {
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).toHaveBeenCalledWith({
        delaySeconds: expectedDelay,
      });
    }
    expect(sent).toHaveLength(0);
  });

  it("alerts Sentry with non-PII metadata and acks cubby-background-dlq messages even during quiet hours", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T08:00:00Z"),
    });
    recordSentryEvents();
    const messages = [
      {
        id: "dlq-1",
        attempts: 4,
        body: {
          version: 4,
          kind: "future_unknown_kind",
          runId: "private-run-id-123",
          note: "synthetic-household-note",
        },
      },
      {
        id: "dlq-2",
        attempts: 4,
        body: {
          account: "private-acct",
          action: "PutObject",
          bucket: "cubby-media",
          object: { key: "cubby/images/private-photo.jpg", size: 64 },
        },
      },
      {
        id: "dlq-3",
        attempts: 4,
        body: {
          version: 4,
          kind: "bad kind with spaces / pii",
        },
      },
    ].map((entry) => ({
      ...entry,
      ack: vi.fn(),
      retry: vi.fn(),
    }));
    await handleQueueInvocation(
      { queue: "cubby-background-dlq", messages },
      fromPartial<Env>({ CF_VERSION_METADATA: version }),
      context,
    );
    await sentryClient?.flush(1000);
    for (const message of messages) {
      expect(message.ack).toHaveBeenCalledTimes(1);
      expect(message.retry).not.toHaveBeenCalled();
    }
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({
      level: "error",
      message: "Background queue message dead-lettered",
      tags: {
        queue: "cubby-background-dlq",
        job_kind: "future_unknown_kind",
        message_version: "4",
      },
      extra: {
        queue: "cubby-background-dlq",
        bodyType: "object",
        version: 4,
        kind: "future_unknown_kind",
        messageId: "dlq-1",
        attempts: 4,
      },
    });
    expect(sent[1]).toMatchObject({
      level: "error",
      tags: { queue: "cubby-background-dlq" },
      extra: {
        queue: "cubby-background-dlq",
        bodyType: "object",
        action: "PutObject",
        messageId: "dlq-2",
        attempts: 4,
      },
    });
    expect(sent[2]?.tags?.job_kind).toBeUndefined();
    const serialized = JSON.stringify(sent);
    for (const leak of [
      "private-run-id-123",
      "synthetic-household-note",
      "private-acct",
      "private-photo.jpg",
      "bad kind with spaces / pii",
    ]) {
      expect(serialized).not.toContain(leak);
    }
  });

  it("rejects background requests without the derived key", async () => {
    const attempts: HeadersInit[] = [
      {},
      { "x-cubby-background-key": "forged" },
    ];
    for (const headers of attempts) {
      const response = await handleHttpRequest(
        new Request("https://fixture.example/__internal/background", {
          method: "POST",
          headers,
          body: "{}",
        }),
        fromPartial<Env>({ BETTER_AUTH_SECRET: "synthetic-secret" }),
        context,
      );
      expect(response.status).toBe(404);
    }
    recordSentryEvents();
    const env = fromPartial<Env>({
      BETTER_AUTH_SECRET: "synthetic-secret",
      CF_VERSION_METADATA: version,
      BACKGROUND_WORKER: {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          handleHttpRequest(new Request(input, init), env, context),
      },
    });
    await expect(
      forwardToPlaced(env, {
        event: "queue",
        queue: "future-queue",
        messages: [],
      }),
    ).rejects.toThrow("Unexpected queue: future-queue");
    await sentryClient?.flush(1000);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.contexts?.background_execution).toEqual({
      event: "queue",
      forward_id: expect.any(String),
      duration_ms: expect.any(Number),
      execution_outcome: "unknown",
      queue: "future-queue",
      message_count: 0,
    });
    expect(sent[0]?.exception?.values?.[0]).toMatchObject({
      value: "Unexpected queue: future-queue",
      mechanism: { handled: false, type: "auto.http.cloudflare" },
    });
  });

  it("applies correlated placed receipts and preserves unknown transport or receipt failures without resending", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T20:00:00Z"),
    });
    recordSentryEvents();
    const ack = vi.fn();
    const retry = vi.fn();
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        (_input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          const forwardId = headers.get(FORWARD_ID_HEADER);
          const payload = JSON.parse(String(init?.body)) as {
            messages: Array<{ id?: string; attempts?: number }>;
          };
          expect(payload.messages[0]).toMatchObject({
            id: "msg-synthetic-1",
            attempts: 2,
          });
          return Promise.resolve(
            Response.json(
              {
                forwardId,
                outcomes: [
                  {
                    action: "retry",
                    id: "msg-synthetic-1",
                    delaySeconds: 30,
                    settled: "explicit",
                  },
                ],
              },
              {
                headers: forwardId ? { [FORWARD_ID_HEADER]: forwardId } : {},
              },
            ),
          );
        },
      )
      .mockResolvedValueOnce(
        new Response("synthetic private upstream body", {
          status: 503,
          headers: {
            "x-cubby-placement": "remote",
            "cf-ray": "1234567890abcdef-SJC",
          },
        }),
      )
      .mockRejectedValueOnce(new Error("synthetic transport failure"))
      .mockResolvedValueOnce(
        Response.json(
          {
            forwardId: "mismatched-forward-id",
            outcomes: [
              {
                action: "ack",
                id: "msg-synthetic-1",
                settled: "explicit",
              },
            ],
          },
          {
            headers: { "x-cubby-placement": "remote" },
          },
        ),
      )
      .mockImplementationOnce(
        (_input: RequestInfo | URL, init?: RequestInit) => {
          const forwardId = new Headers(init?.headers).get(FORWARD_ID_HEADER);
          return Promise.resolve(
            Response.json(
              {
                forwardId,
                outcomes: [
                  {
                    action: "ack",
                    id: "msg-wrong-id",
                    settled: "explicit",
                  },
                ],
              },
              {
                headers: forwardId ? { [FORWARD_ID_HEADER]: forwardId } : {},
              },
            ),
          );
        },
      );
    const env = fromPartial<Env>({
      CF_VERSION_METADATA: version,
      BETTER_AUTH_SECRET: "synthetic-secret",
      BACKGROUND_WORKER: { fetch },
    });
    const batch = {
      queue: "cubby-background",
      messages: [
        {
          id: "msg-synthetic-1",
          attempts: 2,
          body: {
            version: 4,
            kind: "run_step",
            runId: "00000000-0000-4000-8000-000000000001",
            purpose: "mail_import",
          },
          ack,
          retry,
        },
      ],
    };
    await handleQueueInvocation(batch, env, context);
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    await expect(handleQueueInvocation(batch, env, context)).rejects.toThrow(
      "Background forwarding failed: 503",
    );
    await sentryClient?.flush(1000);
    expect(sent[0]?.contexts?.background_forward).toEqual({
      event: "queue",
      forward_id: expect.any(String),
      phase: "response",
      status: 503,
      duration_ms: expect.any(Number),
      placement: "remote",
      cf_ray: "1234567890abcdef-SJC",
      execution_outcome: "unknown",
      queue: "cubby-background",
      message_count: 1,
      message_ids: ["msg-synthetic-1"],
    });
    expect(sent[0]?.exception?.values?.[0]?.mechanism).toMatchObject({
      handled: false,
      type: "auto.faas.cloudflare.queue",
    });
    expect(JSON.stringify(sent)).not.toContain(
      "synthetic private upstream body",
    );
    await expect(handleQueueInvocation(batch, env, context)).rejects.toThrow(
      "synthetic transport failure",
    );
    await sentryClient?.flush(1000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.contexts?.background_forward).toEqual({
      event: "queue",
      forward_id: expect.any(String),
      phase: "fetch",
      duration_ms: expect.any(Number),
      execution_outcome: "unknown",
      queue: "cubby-background",
      message_count: 1,
      message_ids: ["msg-synthetic-1"],
    });
    await expect(handleQueueInvocation(batch, env, context)).rejects.toThrow(
      "Background forwarding returned a mismatched receipt forwardId",
    );
    await expect(handleQueueInvocation(batch, env, context)).rejects.toThrow(
      "Background forwarding returned a mismatched message receipt id",
    );
    await sentryClient?.flush(1000);
    expect(sent).toHaveLength(4);
    expect(sent[2]?.contexts?.background_forward).toMatchObject({
      phase: "receipt",
      execution_outcome: "unknown",
      queue: "cubby-background",
      message_count: 1,
      message_ids: ["msg-synthetic-1"],
    });
    expect(sent[3]?.contexts?.background_forward).toMatchObject({
      phase: "receipt",
      execution_outcome: "unknown",
      queue: "cubby-background",
      message_count: 1,
      message_ids: ["msg-synthetic-1"],
    });
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("forwards mixed R2 Event Notification and routine permit batches during quiet hours instead of dropping them", async () => {
    // 08:00 UTC is midnight Pacific (quiet hours).
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T08:00:00Z"),
    });
    const r2Ack = vi.fn();
    const r2Retry = vi.fn();
    const permitAck = vi.fn();
    const permitRetry = vi.fn();
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        (_input: RequestInfo | URL, init?: RequestInit) => {
          const forwardId = new Headers(init?.headers).get(FORWARD_ID_HEADER);
          return Promise.resolve(
            Response.json(
              {
                forwardId,
                outcomes: [
                  { action: "ack", id: "r2-1", settled: "explicit" },
                  { action: "ack", id: "permit-1", settled: "implicit" },
                ],
              },
              {
                headers: forwardId ? { [FORWARD_ID_HEADER]: forwardId } : {},
              },
            ),
          );
        },
      );
    const env = fromPartial<Env>({
      CF_VERSION_METADATA: version,
      BETTER_AUTH_SECRET: "synthetic-secret",
      BACKGROUND_WORKER: { fetch },
    });
    await handleQueueInvocation(
      {
        queue: "cubby-background",
        messages: [
          {
            id: "r2-1",
            body: {
              account: "synthetic-account",
              action: "PutObject",
              bucket: "cubby-media",
              object: { key: "cubby/images/sample.jpg", size: 128 },
              eventTime: "2026-01-01T08:00:00Z",
            },
            ack: r2Ack,
            retry: r2Retry,
          },
          {
            id: "permit-1",
            body: {
              version: BACKGROUND_TASK_MESSAGE_VERSION,
              queueType: "background",
              routine: true,
            },
            ack: permitAck,
            retry: permitRetry,
          },
        ],
      },
      env,
      context,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(r2Ack).toHaveBeenCalledTimes(1);
    expect(permitAck).toHaveBeenCalledTimes(1);
    expect(r2Retry).not.toHaveBeenCalled();
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it("forwards write-triggered jobs and manual rebuilds during quiet hours", async () => {
    // 08:00 UTC is midnight Pacific (quiet hours).
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T08:00:00Z"),
    });
    const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const forwardId = new Headers(init?.headers).get(FORWARD_ID_HEADER);
      const { messages } = JSON.parse(String(init?.body)) as {
        messages: { id: string }[];
      };
      return Promise.resolve(
        Response.json(
          {
            forwardId,
            outcomes: messages.map(({ id }) => ({
              action: "ack",
              id,
              settled: "explicit",
            })),
          },
          { headers: forwardId ? { [FORWARD_ID_HEADER]: forwardId } : {} },
        ),
      );
    });
    const env = fromPartial<Env>({
      CF_VERSION_METADATA: version,
      BETTER_AUTH_SECRET: "synthetic-secret",
      BACKGROUND_WORKER: { fetch },
    });
    const message = (id: string, body: unknown) => ({
      id,
      body,
      ack: vi.fn(),
      retry: vi.fn(),
    });

    for (const [id, body] of [
      [
        "sweep-1",
        {
          version: 4,
          kind: "derived_target_sweep",
          target: "shipment.eventSummary",
        },
      ],
      ["refresh-1", { version: 4, kind: "derived_drain" }],
      ["manual-1", { version: 4, kind: "derived_snapshot", reason: "manual" }],
      [
        "manual-2",
        {
          version: 4,
          kind: "derived_snapshot",
          reason: "manual",
          cursor: { pages: 1 },
        },
      ],
      [
        "fill",
        {
          version: 4,
          kind: "field_fill",
          entity: "expense",
          recordId: "line",
          fields: ["spendingCategoryId"],
        },
      ],
      [
        "analysis",
        {
          version: 4,
          kind: "record_analysis",
          entity: "location",
          recordId: "location",
        },
      ],
      ["routine", { version: 4, kind: "derived_snapshot" }],
      ["daily-progress", { version: 4, kind: "daily_goal_progress" }],
    ] as const) {
      const queued = message(id, body);
      await handleQueueInvocation(
        { queue: "cubby-background", messages: [queued] },
        env,
        context,
      );
      expect(queued.ack).toHaveBeenCalledTimes(1);
      expect(queued.retry).not.toHaveBeenCalled();
    }
    expect(
      fetch.mock.calls.map(
        ([, init]) => JSON.parse(String(init?.body)).messages[0].body.kind,
      ),
    ).toEqual([
      "derived_target_sweep",
      "derived_drain",
      "derived_snapshot",
      "derived_snapshot",
      "field_fill",
      "record_analysis",
    ]);
  });

  it.each([
    [1, 2],
    [2, 1],
  ])(
    "retains the retried drain when a batch arrives in attempts %i, %i order",
    async (first, second) => {
      const messages = [first, second].map((attempts) => ({
        attempts,
        body: { version: 4, kind: "derived_drain" },
        ack: vi.fn(),
        retry: vi.fn(),
      }));
      const env = fromPartial<Env>({ CF_VERSION_METADATA: version });
      Object.defineProperty(env, "HYPERDRIVE_BACKGROUND", {
        get() {
          throw new Error("Synthetic database setup failure");
        },
      });
      await expect(
        handleQueueInvocation(
          { queue: "cubby-background", messages },
          env,
          context,
        ),
      ).rejects.toThrow("Synthetic database setup failure");
      expect(
        messages.find(({ attempts }) => attempts === 1)?.ack,
      ).toHaveBeenCalledTimes(1);
      expect(
        messages.find(({ attempts }) => attempts === 2)?.ack,
      ).not.toHaveBeenCalled();
    },
  );

  it("correlates caller and placed callee receipts end-to-end with echoed forward ID and per-message IDs", async () => {
    // 08:00 UTC is midnight Pacific (quiet hours), so a routine permit settles cleanly without DB.
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T08:00:00Z"),
    });
    const observedHeaders: {
      requestId: string | null;
      responseId: string | null;
    } = {
      requestId: null,
      responseId: null,
    };
    const env = fromPartial<Env>({
      BETTER_AUTH_SECRET: "synthetic-secret",
      CF_VERSION_METADATA: version,
      BACKGROUND_WORKER: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          observedHeaders.requestId = request.headers.get(FORWARD_ID_HEADER);
          const response = await handleHttpRequest(request, env, context);
          observedHeaders.responseId = response.headers.get(FORWARD_ID_HEADER);
          return response;
        },
      },
    });
    const forwarded = await forwardToPlaced(env, {
      event: "queue",
      queue: "cubby-background",
      messages: [
        {
          id: "msg-roundtrip-1",
          attempts: 1,
          body: {
            version: BACKGROUND_TASK_MESSAGE_VERSION,
            queueType: "background",
            routine: true,
          },
        },
      ],
    });
    expect(forwarded).not.toBeNull();
    expect(observedHeaders.requestId).toBe(forwarded!.forwardId);
    expect(observedHeaders.responseId).toBe(forwarded!.forwardId);
    expect(await forwarded!.response.json()).toEqual({
      forwardId: forwarded!.forwardId,
      outcomes: [
        {
          action: "ack",
          id: "msg-roundtrip-1",
          settled: "explicit",
        },
      ],
    });
  });

  it("self-fetches placed queue batches on cubby exactly once without recursing", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T20:00:00Z"),
    });
    const observed: { worker: string | null; forwardId: string | null } = {
      worker: null,
      forwardId: null,
    };
    const selfFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const response = await handleHttpRequest(request, env, context);
        observed.worker = response.headers.get("x-cubby-worker");
        observed.forwardId = response.headers.get(FORWARD_ID_HEADER);
        return response;
      },
    );
    const env = fromPartial<Env>({
      CUBBY_WORKER_NAME: "cubby",
      BETTER_AUTH_SECRET: "synthetic-secret",
      CF_VERSION_METADATA: version,
      BACKGROUND_WORKER: { fetch: selfFetch },
    });
    const message = {
      id: "msg-self-placed-1",
      attempts: 1,
      // Future envelope bypasses staleRoutineBatch and settles via backoff without DB.
      body: { version: 5, kind: "future_job" },
      ack: vi.fn(),
      retry: vi.fn(),
    };
    await handleQueueInvocation(
      { queue: "cubby-background", messages: [message] },
      env,
      context,
    );
    expect(selfFetch).toHaveBeenCalledTimes(1);
    expect(observed.worker).toBe("cubby");
    expect(observed.forwardId).toEqual(expect.any(String));
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
  });

  it("blocks nested forwardToPlaced and queue forwarding inside a placed invocation", async () => {
    const selfFetch = vi.fn();
    const env = fromPartial<Env>({
      CUBBY_WORKER_NAME: "cubby",
      BETTER_AUTH_SECRET: "synthetic-secret",
      CF_VERSION_METADATA: version,
      BACKGROUND_WORKER: { fetch: selfFetch },
    });
    expect(isInPlacedInvocation()).toBe(false);
    await withPlacedInvocation(async () => {
      expect(isInPlacedInvocation()).toBe(true);
      const nestedForward = await forwardToPlaced(env, {
        event: "queue",
        queue: "cubby-background",
        messages: [
          { id: "nested-1", body: { version: 5, kind: "future_job" } },
        ],
      });
      expect(nestedForward).toBeNull();
      const nestedMessage = {
        id: "nested-2",
        attempts: 1,
        body: { version: 5, kind: "future_job" },
        ack: vi.fn(),
        retry: vi.fn(),
      };
      await handleQueueInvocation(
        { queue: "cubby-background", messages: [nestedMessage] },
        env,
        context,
      );
      expect(nestedMessage.ack).not.toHaveBeenCalled();
      expect(nestedMessage.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    });
    expect(isInPlacedInvocation()).toBe(false);
    expect(selfFetch).not.toHaveBeenCalled();
  });

  it("rejects unexpected schedules before resolving a database", async () => {
    await expect(
      handleScheduledInvocation(
        { scheduledTime: 0, cron: "unexpected" },
        fromPartial<Env>({ CF_VERSION_METADATA: version }),
      ),
    ).rejects.toThrow("Unexpected cron trigger");
  });

  it("routes POST and GET /api/doorbell?topic=capture.commands through the Worker HTTP entry", async () => {
    const RealResponse = globalThis.Response;
    class Fake101Response extends RealResponse {
      constructor(
        body?: BodyInit | null,
        init?: ResponseInit & { webSocket?: unknown },
      ) {
        if (init?.status === 101) {
          super(null, {
            status: 200,
            ...(init.headers ? { headers: init.headers } : {}),
          });
          Object.defineProperties(this, {
            status: { value: 101 },
            webSocket: { value: init.webSocket },
          });
          return;
        }
        super(body, init);
      }
    }
    vi.stubGlobal("Response", Fake101Response);
    try {
      const sessions = new DatabaseFreshnessFake();
      const capture = new DatabaseFreshnessFake();
      const fakeSocket = { id: "worker-capture-socket" };
      const captureFetch = vi
        .spyOn(capture, "fetch")
        .mockImplementation(
          async () =>
            new Fake101Response(null, { status: 101, webSocket: fakeSocket }),
        );
      await sessions.putCachedDoorbellSession({
        userId: "member-a",
        sessionId: "session-a",
        tokenHash: await sessionTokenHash("token.signature"),
        expiresAtMs: null,
        cachedUntilMs: Date.now() + 60_000,
      });
      const namespace = sessions.namespace;
      vi.spyOn(namespace, "getByName").mockImplementation((name: string) =>
        name === "capture:member-a" ? capture : sessions,
      );
      const env = fromPartial<Env>({
        CF_VERSION_METADATA: version,
        HYPERDRIVE: { connectionString: "postgres://unused" },
        DB_FRESHNESS: namespace,
      });

      const post = await handleHttpRequest(
        new Request(
          "https://fixture.example/api/doorbell?topic=capture.commands",
          {
            method: "POST",
            headers: {
              origin: PINNED_CHROME_EXTENSION_ORIGIN,
              cookie: "better-auth.session_token=token.signature",
            },
          },
        ),
        env,
        context,
      );
      expect(post.status).toBe(200);
      expect(post.headers.get("cache-control")).toBe("no-store");
      const { ticket } = (await post.json()) as { ticket: string };
      const protocol = `cubby.capture.${ticket}`;

      const upgrade = await handleHttpRequest(
        new Request(
          "https://fixture.example/api/doorbell?topic=capture.commands",
          {
            headers: {
              origin: PINNED_CHROME_EXTENSION_ORIGIN,
              upgrade: "websocket",
              "sec-websocket-protocol": protocol,
            },
          },
        ),
        env,
        context,
      );
      expect(upgrade.status).toBe(101);
      expect((upgrade as Response & { webSocket?: unknown }).webSocket).toBe(
        fakeSocket,
      );
      expect(upgrade.headers.get("sec-websocket-protocol")).toBe(protocol);
      expect(captureFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cancels response bodies when forwardToPlaced falls back on 404 or throws on non-OK", async () => {
    const makeResponse = (status: number) => {
      const cancel = vi.fn(async () => {});
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("synthetic-body"));
        },
        cancel,
      });
      return { response: new Response(stream, { status }), cancel };
    };

    const notFound = makeResponse(404);
    const env404 = fromPartial<Env>({
      CUBBY_WORKER_NAME: "cubby",
      BETTER_AUTH_SECRET: "synthetic-secret",
      CF_VERSION_METADATA: version,
      BACKGROUND_WORKER: { fetch: vi.fn(async () => notFound.response) },
    });
    await expect(
      forwardToPlaced(env404, {
        event: "queue",
        queue: "cubby-background",
        messages: [],
      }),
    ).resolves.toBeNull();
    expect(notFound.cancel).toHaveBeenCalledTimes(1);

    const serverError = makeResponse(502);
    const env502 = fromPartial<Env>({
      CUBBY_WORKER_NAME: "cubby",
      BETTER_AUTH_SECRET: "synthetic-secret",
      CF_VERSION_METADATA: version,
      BACKGROUND_WORKER: { fetch: vi.fn(async () => serverError.response) },
    });
    await expect(
      forwardToPlaced(env502, {
        event: "queue",
        queue: "cubby-background",
        messages: [],
      }),
    ).rejects.toThrow("Background forwarding failed: 502");
    expect(serverError.cancel).toHaveBeenCalledTimes(1);
  });
});
