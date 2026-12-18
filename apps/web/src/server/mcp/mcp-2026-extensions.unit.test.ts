import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import {
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  McpServer,
  ProtocolError,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { EventsError } from "@modelcontextprotocol/server/ext/events";
import {
  declaresTasksExtension,
  InMemoryTaskStore,
  TasksExtension,
} from "@modelcontextprotocol/server/ext/tasks";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { ENTITY_PREVIEW_RESOURCE } from "~/contracts/mcp.contract";
import type { Principal } from "~/server/http/authenticate";

import {
  buildUrlElicitation,
  checkDestructiveConfirmation,
  clientSupportsFormElicitation,
  clientSupportsUrlElicitation,
  deriveRequestStateKey,
  getCubbyRequestStateCodec,
  verifyCubbyRequestState,
} from "./elicitation";
import {
  createCubbyEventsExtension,
  decodeEventCursor,
  encodeEventCursor,
} from "./events";
import { withMcpPrincipal } from "./principal-context";
import {
  ENTITY_RESOURCE_TEMPLATE_URI,
  IMAGE_RESOURCE_TEMPLATE_URI,
  RUN_RESOURCE_TEMPLATE_URI,
} from "./resources";
import { handleMcpRequest, listMcpResourceCatalog } from "./server";
import {
  AI_CATALOG_MEDIA_TYPE,
  MCP_SERVER_CARD_MEDIA_TYPE,
  MCP_SERVER_CARD_SCHEMA,
  buildAiCatalog,
  buildMcpServerCard,
  discoveryPreflightResponse,
  handleAiCatalogRequest,
  handleMcpServerCardRequest,
} from "./server-card";
import { createCubbyTasksExtension, RunTaskStore } from "./tasks";
import { parseMcpTraceContext } from "./trace-context";
import { createMcpClientValidator } from "./validation";

const TEST_SECRET = "synthetic-secret";

function modernHttpClient(
  fetcher: (request: Request) => Promise<Response>,
  options?: {
    extensions?: ConstructorParameters<typeof Client>[1] extends infer O
      ? O extends { extensions?: infer E }
        ? E
        : never
      : never;
  },
) {
  const client = new Client(
    { name: "synthetic-client", version: "1.0.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      jsonSchemaValidator: createMcpClientValidator(),
      ...(options?.extensions ? { extensions: options.extensions } : {}),
    },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL("https://cubby.test/api/mcp"),
    {
      fetch: async (input, init) =>
        fetcher(input instanceof Request ? input : new Request(input, init)),
    },
  );
  return { client, transport };
}

function syntheticServerContext(options: {
  method?: string;
  userId?: string;
  elicitation?: { form?: object; url?: object } | Record<string, never>;
  requestState?: unknown;
  inputResponses?: Record<string, unknown>;
  delegated?: boolean;
}): ServerContext {
  const principal = options.userId
    ? ({
        channel: "mcp",
        ...(options.delegated
          ? { delegation: { runId: "RUN-1111", scope: "purchase_repair" } }
          : {}),
        context: {
          db: {},
          actorContext: { userId: options.userId },
        },
      } as unknown as Principal)
    : undefined;

  return {
    mcpReq: {
      method: options.method ?? "tools/call",
      signal: new AbortController().signal,
      ...(options.elicitation !== undefined
        ? {
            envelope: {
              [CLIENT_CAPABILITIES_META_KEY]: {
                elicitation: options.elicitation,
              },
            },
          }
        : {}),
      ...(options.inputResponses
        ? { inputResponses: options.inputResponses }
        : {}),
      requestState: <T>() => options.requestState as T,
    },
    http: principal
      ? {
          authInfo: {
            token: "",
            clientId: "synthetic-client",
            scopes: [],
            extra: { principal },
          },
        }
      : undefined,
  } as unknown as ServerContext;
}

describe("Bundle 1: SEP-2127 Server Card, SEP-973 metadata, SEP-2549 caching, SEP-414 trace context", () => {
  it("builds SEP-2127 Server Card and AI catalog with CORS, ETag, and 304 support", async () => {
    const card = buildMcpServerCard(
      "https://synthetic.example.com",
      "https://synthetic.example.com/api/mcp",
    );
    expect(card.$schema).toBe(MCP_SERVER_CARD_SCHEMA);
    expect(card.description.length).toBeLessThanOrEqual(100);
    expect(card.remotes[0]).toMatchObject({
      type: "streamable-http",
      url: "https://synthetic.example.com/api/mcp",
      supportedProtocolVersions: ["2026-07-28"],
    });

    const catalog = buildAiCatalog("https://synthetic.example.com/api/mcp");
    expect(catalog.specVersion).toBe("1.0");
    expect(catalog.entries[0]).toEqual({
      identifier: "urn:air:synthetic.example.com:mcp:cubby",
      type: MCP_SERVER_CARD_MEDIA_TYPE,
      url: "https://synthetic.example.com/api/mcp/server-card",
    });

    const first = await handleMcpServerCardRequest(
      new Request("https://synthetic.example.com/api/mcp/server-card"),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain(
      MCP_SERVER_CARD_MEDIA_TYPE,
    );
    expect(first.headers.get("access-control-allow-origin")).toBe("*");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/u);

    const notModified = await handleMcpServerCardRequest(
      new Request("https://synthetic.example.com/api/mcp/server-card", {
        headers: { "If-None-Match": etag! },
      }),
    );
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");

    const headRes = await handleAiCatalogRequest(
      new Request("https://synthetic.example.com/.well-known/ai-catalog.json", {
        method: "HEAD",
      }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toContain(
      AI_CATALOG_MEDIA_TYPE,
    );
    expect(await headRes.text()).toBe("");

    const preflight = discoveryPreflightResponse();
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("parses and validates SEP-414 W3C traceparent/tracestate/baggage", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";
    const parsed = parseMcpTraceContext({
      traceparent: `00-${traceId}-${spanId}-01`,
      tracestate: "vendor=value\r\n",
      baggage: "env=test\u0000",
    });
    expect(parsed).toEqual({
      traceparent: `00-${traceId}-${spanId}-01`,
      traceId,
      spanId,
      traceFlags: 1,
      sampled: true,
      sentryTrace: `${traceId}-${spanId}-1`,
      tracestate: "vendor=value",
      baggage: "env=test",
    });

    expect(
      parseMcpTraceContext({
        traceparent: "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
      }),
    ).toBeUndefined();
    expect(
      parseMcpTraceContext({
        traceparent: `00-${traceId}-0000000000000000-01`,
      }),
    ).toBeUndefined();
    expect(parseMcpTraceContext({ traceparent: "invalid" })).toBeUndefined();
    expect(parseMcpTraceContext(undefined)).toBeUndefined();
  });

  it("advertises SEP-973 server metadata, SEP-2549 cacheHints, tool titles, extensions, and resource templates over modern 2026-07-28 HTTP", async () => {
    const { client, transport } = modernHttpClient((request) =>
      handleMcpRequest(request, undefined, {
        token: "",
        clientId: "synthetic-client",
        scopes: [],
      }),
    );
    await client.connect(transport);
    try {
      const serverVersion = client.getServerVersion();
      expect(serverVersion).toMatchObject({
        name: "cubby",
        title: "Cubby",
        websiteUrl: expect.any(String),
      });
      expect(serverVersion?.description?.length).toBeLessThanOrEqual(100);
      expect(serverVersion?.icons?.[0]?.mimeType).toBe("image/svg+xml");

      const caps = client.getServerCapabilities();
      expect(caps?.completions).toBeDefined();
      expect(caps?.extensions).toMatchObject({
        "io.modelcontextprotocol/ui": {},
        "io.modelcontextprotocol/skills": {},
        "io.modelcontextprotocol/events": {},
        "io.modelcontextprotocol/tasks": {},
      });

      const toolsResult = await client.listTools();
      expect(toolsResult.ttlMs).toBe(300_000);
      expect(toolsResult.cacheScope).toBe("public");
      const entityReadTool = toolsResult.tools.find(
        (tool) => tool.name === "entity_read",
      );
      expect(entityReadTool?.title).toBe("Entity Read");

      const templates = await client.listResourceTemplates();
      expect(templates.ttlMs).toBe(300_000);
      expect(templates.cacheScope).toBe("public");
      const uris = templates.resourceTemplates.map((t) => t.uriTemplate);
      expect(uris).toEqual(
        expect.arrayContaining([
          ENTITY_RESOURCE_TEMPLATE_URI,
          RUN_RESOURCE_TEMPLATE_URI,
          IMAGE_RESOURCE_TEMPLATE_URI,
        ]),
      );

      const previewRes = await client.readResource({
        uri: ENTITY_PREVIEW_RESOURCE,
      });
      expect(previewRes.ttlMs).toBe(300_000);
      expect(previewRes.cacheScope).toBe("public");

      // DB-less introspection still succeeds with resource templates registered.
      const catalog = await listMcpResourceCatalog();
      expect(catalog.resources.length).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });
});

describe("Bundle 2: SEP-3415 MCP Events", () => {
  it("encodes/decodes shortcode-based cursors and refuses cross-stream or malformed cursors", () => {
    const ts = new Date("2026-12-17T12:00:00.000Z");
    const encoded = encodeEventCursor("cubby.run.finished", ts, "RUN-2222");
    expect(decodeEventCursor(encoded, "cubby.run.finished")).toEqual({
      timestamp: ts,
      key: "RUN-2222",
    });

    expect(() => decodeEventCursor(encoded, "cubby.run.blocked")).toThrow(
      EventsError,
    );
    expect(() =>
      decodeEventCursor("not-valid-base64-json", "cubby.run.finished"),
    ).toThrow(EventsError);
  });

  it("lists all 5 poll-only household events and refuses push streaming and unauthenticated polling over modern 2026-07-28 HTTP", async () => {
    const eventsExt = createCubbyEventsExtension();
    const handler = createMcpHandler(
      () =>
        new McpServer(
          { name: "cubby-events-test", version: "1.0.0" },
          { extensions: [eventsExt] },
        ),
      { legacy: "reject", responseMode: "json" },
    );
    const { client, transport } = modernHttpClient((request) =>
      handler.fetch(request),
    );
    await client.connect(transport);
    try {
      const listed = await client.request(
        { method: "events/list", params: {} },
        z.looseObject({
          events: z.array(
            z.looseObject({
              name: z.string(),
              deliveryModes: z.array(z.string()).optional(),
            }),
          ),
        }),
      );
      const names = listed.events.map((event) => event.name).toSorted();
      expect(names).toEqual([
        "cubby.needs_you.opened",
        "cubby.purchase.gap_detected",
        "cubby.run.blocked",
        "cubby.run.finished",
        "cubby.shipment.updated",
      ]);
      for (const event of listed.events) {
        expect(event.deliveryModes ?? []).not.toContain("push");
        expect(event.deliveryModes ?? []).not.toContain("webhook");
      }

      // Unauthenticated poll must be refused with forbidden error before lease allocation.
      await expect(
        client.request(
          {
            method: "events/poll",
            params: { name: "cubby.needs_you.opened" },
          },
          z.looseObject({}),
        ),
      ).rejects.toThrow(/member session|forbidden/iu);

      // Push streaming must be refused for an authenticated direct member (poll-only on Workers).
      const directPrincipal = {
        channel: "mcp",
        context: { db: {}, actorContext: { userId: "user_synthetic" } },
      } as unknown as Principal;
      await expect(
        withMcpPrincipal(directPrincipal, () =>
          client.request(
            {
              method: "events/stream",
              params: { name: "cubby.needs_you.opened" },
            },
            z.looseObject({}),
          ),
        ),
      ).rejects.toThrow(/push|unsupported|not/iu);

      // Delegated run tokens must also be refused before lease allocation.
      const delegatedPrincipal = {
        channel: "mcp",
        delegation: { runId: "RUN-1111" },
        context: { db: {}, actorContext: { userId: "user_synthetic" } },
      } as unknown as Principal;
      await expect(
        withMcpPrincipal(delegatedPrincipal, () =>
          client.request(
            {
              method: "events/poll",
              params: { name: "cubby.needs_you.opened" },
            },
            z.looseObject({}),
          ),
        ),
      ).rejects.toThrow(/member session|forbidden/iu);
    } finally {
      await client.close();
    }
  });
});

describe("Bundle 4: SEP-2663 Tasks, SEP-2322 MRTR Elicitation, Completions", () => {
  it("supports TasksClientExtension end-to-end with SDK 2.6.0 task-handle normalization", async () => {
    const store = new InMemoryTaskStore({ createTaskId: () => "RUN-9001" });
    const tasksExt = new TasksExtension(store, {
      defaultPollIntervalMs: 50,
    });
    const handler = createMcpHandler(
      () => {
        const server = new McpServer(
          { name: "cubby-tasks-test", version: "1.0.0" },
          { extensions: [tasksExt] },
        );
        server.registerTool(
          "synthetic_async",
          { inputSchema: z.object({ label: z.string() }) },
          async ({ label }, ctx) => {
            if (!declaresTasksExtension(ctx)) {
              return { content: [{ type: "text", text: `sync:${label}` }] };
            }
            const created = await tasksExt.create(ctx, { pollIntervalMs: 50 });
            const handle = store.handle(created.taskId);
            await handle.complete({
              structuredContent: { runId: created.taskId, label },
              content: [
                { type: "text", text: `done:${label}` },
                {
                  type: "resource_link",
                  uri: `cubby://run/${created.taskId}`,
                  name: `Run ${created.taskId}`,
                  mimeType: "application/json",
                },
              ],
            });
            return created;
          },
        );
        return server;
      },
      { legacy: "reject", responseMode: "json" },
    );

    const tasksClient = new TasksClientExtension();
    const { client, transport } = modernHttpClient(
      (request) => handler.fetch(request),
      { extensions: [tasksClient] },
    );
    await client.connect(transport);
    try {
      const outcome = await tasksClient.callTool({
        name: "synthetic_async",
        arguments: { label: "sample" },
      });
      expect(outcome.kind).toBe("task");
      const taskId = outcome.kind === "task" ? outcome.task.taskId : "";
      expect(taskId).toBe("RUN-9001");

      const detail = await tasksClient.get(taskId);
      expect(detail.status).toBe("completed");
      const completedContent =
        detail.status === "completed" ? detail.result.content : [];
      expect(completedContent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "resource_link",
            uri: "cubby://run/RUN-9001",
          }),
        ]),
      );
    } finally {
      store.close();
      await client.close();
    }
  });

  it("RunTaskStore fails closed without a direct member principal", async () => {
    const store = new RunTaskStore();
    const ext = createCubbyTasksExtension(store);
    expect(ext.id).toBe("io.modelcontextprotocol/tasks");
    expect(await store.get("RUN-9001")).toBeUndefined();
    expect(await store.cancel("RUN-9001")).toBe(false);
    expect(await store.update("RUN-9001", {})).toBe(false);
    await expect(
      store.create({ ttlMs: 1000, context: { runId: "RUN-9001" } }),
    ).rejects.toThrow(ProtocolError);

    // Delegated run token must also fail closed.
    const delegatedPrincipal = {
      channel: "mcp",
      delegation: { runId: "RUN-9001", scope: "purchase_repair" },
      context: { db: {}, actorContext: { userId: "user_synthetic" } },
    } as unknown as Principal;
    await expect(
      withMcpPrincipal(delegatedPrincipal, () => store.get("RUN-9001")),
    ).resolves.toBeUndefined();
  });

  it("mints, verifies, and enforces user/method binding on SEP-2322 MRTR requestState and elicitation helpers", async () => {
    const key = deriveRequestStateKey(TEST_SECRET);
    expect(key.byteLength).toBe(32);

    const codec = getCubbyRequestStateCodec(TEST_SECRET);
    const aliceCtx = syntheticServerContext({
      method: "tools/call",
      userId: "user_alice",
      elicitation: { form: {}, url: {} },
    });
    const bobCtx = syntheticServerContext({
      method: "tools/call",
      userId: "user_bob",
      elicitation: { form: {} },
    });
    const wrongMethodCtx = syntheticServerContext({
      method: "resources/read",
      userId: "user_alice",
    });

    const token = await codec.mint(
      {
        v: 1,
        kind: "confirm_destructive",
        operation: "entity.delete",
        target: "product:PRD-1111",
      },
      aliceCtx,
    );
    const verified = await codec.verify(token, aliceCtx);
    expect(verified).toEqual({
      v: 1,
      kind: "confirm_destructive",
      operation: "entity.delete",
      target: "product:PRD-1111",
    });

    const delegatedCtx = syntheticServerContext({
      method: "tools/call",
      userId: "user_alice",
      delegated: true,
      elicitation: { form: {}, url: {} },
    });
    const unauthCtx = syntheticServerContext({
      method: "tools/call",
      elicitation: { form: {}, url: {} },
    });

    // Tampered token, cross-user replay, cross-method replay, delegated, and
    // unauthenticated contexts must all reject.
    await expect(codec.verify(`${token}tampered`, aliceCtx)).rejects.toThrow(
      /mac|malformed/iu,
    );
    await expect(codec.verify(token, bobCtx)).rejects.toThrow("bind");
    await expect(codec.verify(token, wrongMethodCtx)).rejects.toThrow("bind");
    await expect(codec.verify(token, delegatedCtx)).rejects.toThrow("bind");
    await expect(codec.verify(token, unauthCtx)).rejects.toThrow("bind");
    await expect(verifyCubbyRequestState("invalid", aliceCtx)).rejects.toThrow(
      "malformed",
    );
    expect(
      await checkDestructiveConfirmation(delegatedCtx, {
        operation: "entity.delete",
        target: "product:PRD-1111",
        message: "Confirm delete?",
      }),
    ).toEqual({ status: "unsupported" });
    expect(
      await buildUrlElicitation(delegatedCtx, {
        operation: "mailbox.connect",
        target: "mailbox",
        message: "Connect mailbox",
        url: "https://synthetic.example.com/settings/mail",
      }),
    ).toBeUndefined();

    // Capability detection
    expect(clientSupportsFormElicitation(aliceCtx)).toBe(true);
    expect(clientSupportsUrlElicitation(aliceCtx)).toBe(true);
    expect(clientSupportsUrlElicitation(bobCtx)).toBe(false);
    const noCapsCtx = syntheticServerContext({ userId: "user_alice" });
    expect(clientSupportsFormElicitation(noCapsCtx)).toBe(false);
    expect(clientSupportsUrlElicitation(noCapsCtx)).toBe(false);

    // Non-eliciting client gets graceful unsupported fallback.
    expect(
      await checkDestructiveConfirmation(noCapsCtx, {
        operation: "entity.delete",
        target: "product:PRD-1111",
        message: "Confirm delete?",
      }),
    ).toEqual({ status: "unsupported" });

    // Round 1 elicits confirmation; Round 2 accepts or cancels.
    const round1 = await checkDestructiveConfirmation(aliceCtx, {
      operation: "entity.delete",
      target: "product:PRD-1111",
      message: "Confirm delete?",
    });
    expect(round1.status).toBe("elicit");
    const elicited = round1.status === "elicit" ? round1.result : undefined;
    expect(elicited?.resultType).toBe("input_required");
    expect(elicited?.requestState).toBeTruthy();

    const confirmedCtx = syntheticServerContext({
      method: "tools/call",
      userId: "user_alice",
      elicitation: { form: {} },
      requestState: verified,
      inputResponses: {
        confirm: { action: "accept", content: { confirm: true } },
      },
    });
    expect(
      await checkDestructiveConfirmation(confirmedCtx, {
        operation: "entity.delete",
        target: "product:PRD-1111",
        message: "Confirm delete?",
      }),
    ).toEqual({ status: "confirmed" });

    const declinedCtx = syntheticServerContext({
      method: "tools/call",
      userId: "user_alice",
      elicitation: { form: {} },
      requestState: verified,
      inputResponses: {
        confirm: { action: "decline" },
      },
    });
    expect(
      await checkDestructiveConfirmation(declinedCtx, {
        operation: "entity.delete",
        target: "product:PRD-1111",
        message: "Confirm delete?",
      }),
    ).toEqual({ status: "cancelled" });

    // URL-mode elicitation is gated on elicitation.url capability.
    expect(
      await buildUrlElicitation(bobCtx, {
        operation: "mailbox.connect",
        target: "mailbox",
        message: "Connect mailbox",
        url: "https://synthetic.example.com/settings/mail",
      }),
    ).toBeUndefined();
    const urlResult = await buildUrlElicitation(aliceCtx, {
      operation: "mailbox.connect",
      target: "mailbox",
      message: "Connect mailbox",
      url: "https://synthetic.example.com/settings/mail",
    });
    expect(urlResult?.resultType).toBe("input_required");
    expect(urlResult?.requestState).toBeTruthy();
  });

  it("refuses completions cleanly over modern HTTP when unauthenticated", async () => {
    const { client, transport } = modernHttpClient((request) =>
      handleMcpRequest(request, undefined, {
        token: "",
        clientId: "synthetic-client",
        scopes: [],
      }),
    );
    await client.connect(transport);
    try {
      const completed = await client.complete({
        ref: { type: "ref/resource", uri: ENTITY_RESOURCE_TEMPLATE_URI },
        argument: { name: "shortcode", value: "PRD-" },
      });
      expect(completed.completion.values).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
