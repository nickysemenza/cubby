import { mailResolveInput } from "@cubby/schemas/mailbox-research";
import { testUserId } from "@cubby/schemas/testing";
import { fromAny } from "@total-typescript/shoehorn";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { OperationIdOfKind } from "~/lib/generated/operation-registry.gen";
import { createDatabase } from "~/server/db/database-runtime";
import { createAppError } from "~/server/errors/app-error";
import { type Principal, systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import type { ObservedResult } from "~/server/observability/observed-request";
import type { AppSpan } from "~/server/observability/tracing";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  createOperationExecutor,
  normalizeOperationError,
  type OperationExecutorRuntime,
} from "./operation.server";

const database = createDatabase(() => {
  throw new Error("The operation unit test must not resolve a database");
});
const context = {
  ...requireActor(
    createTestRequestContext(database, {
      auth: { userId: testUserId("operation-user") },
    }),
  ),
  readConsistency: {
    consistency: "bounded-stale" as const,
    reason: "cached-policy" as const,
  },
};

const setAttribute = vi.fn<AppSpan["setAttribute"]>();
const setAttributes = vi.fn<AppSpan["setAttributes"]>();
const span: AppSpan = {
  isRecording: true,
  setAttribute,
  setAttributes,
  setError: () => undefined,
  recordException: () => undefined,
};
const markCalendarDirty =
  vi.fn<OperationExecutorRuntime["markCalendarDirty"]>();
const recordDatabaseWrite = vi.fn(async () => undefined);
const observedOperations: string[] = [];
const inspections: ObservedResult[] = [];
const runtime: OperationExecutorRuntime = {
  markCalendarDirty,
  recordDatabaseWrite,
  observe: async (definition, observation, run) => {
    observedOperations.push(definition.id);
    const result = await run(span);
    const inspection = observation.inspectResult?.(result);
    if (inspection) inspections.push(inspection);
    return result;
  },
};
const executeOperation = createOperationExecutor(runtime);

const browserPrincipal = (overrides: Partial<Principal> = {}): Principal => ({
  ...systemPrincipal(context),
  channel: "browser",
  credential: "cookie",
  ...overrides,
});

const request = (
  signal = new AbortController().signal,
  principal = browserPrincipal(),
) => ({
  principal,
  headers: new Headers(),
  signal,
});

describe("executeOperation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    observedOperations.length = 0;
    inspections.length = 0;
  });

  it("runs on the principal's context and fails closed without freshness", async () => {
    const result = await executeOperation({
      operation: "dashboard.counts",
      type: "query",
      input: undefined,
      inputSchema: z.undefined(),
      outputSchema: z.literal(true),
      request: request(
        undefined,
        browserPrincipal({
          channel: "cli",
          context: { ...context, requestOrigin: "api" },
        }),
      ),
      run: async (actor) => {
        expect(actor.auth.userId).toBe(context.auth.userId);
        expect(actor.db).toBe(database);
        return true as const;
      },
    });
    expect(result).toEqual({ ok: true, data: true });
    expect(inspections).toMatchObject([{ workload: "other" }]);
  });

  it("resolves server policy for HTTP list reads", async () => {
    const run = vi.fn(async () => true as const);
    await executeOperation({
      operation: "entity.list",
      type: "query",
      input: {},
      inputSchema: z.object({}),
      outputSchema: z.literal(true),
      request: request(
        undefined,
        browserPrincipal({
          channel: "cli",
          context: { ...context, requestOrigin: "api" },
        }),
      ),
      run,
    });

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ db: database }),
      {},
      expect.any(AbortSignal),
    );
  });

  it("propagates a request id only through the structured failure", () => {
    expect(
      normalizeOperationError(new Error("broken"), "run", "ray-operation-test")
        .publicError,
    ).toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      requestId: "ray-operation-test",
    });
  });

  it("parses both sides of the operation", async () => {
    const run = vi.fn(async (_context, input: { count: number }) => ({
      doubled: input.count * 2,
    }));

    await expect(
      executeOperation({
        operation: "entity.detail",
        type: "query",
        input: { count: "3" },
        inputSchema: z.object({ count: z.coerce.number().int() }),
        outputSchema: z.object({ doubled: z.number().int() }),
        request: request(),
        run,
      }),
    ).resolves.toEqual({ ok: true, data: { doubled: 6 } });

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ db: database }),
      { count: 3 },
      expect.any(AbortSignal),
    );
    expect(observedOperations).toEqual(["entity.detail"]);
    expect(inspections).toMatchObject([{ workload: "ui" }]);
  });

  it("hides the cached adapter from an explicitly strong query", async () => {
    const run = vi.fn(async () => ({ ok: true }));

    await executeOperation({
      operation: "entity.detail",
      type: "query",
      input: {},
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(),
      readPolicy: "strong",
      run,
    });

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ db: database }),
      {},
      expect.any(AbortSignal),
    );
  });

  it.each([
    "entity.mutate",
    "imageProcessing.complete",
    "imageProcessing.pull",
    "calendar.clearUncertainWrite",
  ] satisfies OperationIdOfKind<"mutation">[])(
    "keeps %s authoritative and refreshes calendar state",
    async (operation) => {
      const run = vi.fn(async () => ({ ok: true }));

      await executeOperation({
        operation,
        type: "mutation",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(),
        run,
      });

      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({ db: database }),
        {},
        expect.any(AbortSignal),
      );
      expect(markCalendarDirty).toHaveBeenCalledWith(
        `browser.${operation}`,
        expect.any(Headers),
      );
      expect(recordDatabaseWrite).toHaveBeenCalledWith(operation);
    },
  );

  it.each([
    "imageProcessing.renew",
    "imageProcessing.release",
    "devicePush.end",
  ] satisfies OperationIdOfKind<"mutation">[])(
    "keeps %s authoritative without rebuilding calendar state",
    async (operation) => {
      const run = vi.fn(async () => ({ ok: true }));
      await expect(
        executeOperation({
          operation,
          type: "mutation",
          input: {},
          inputSchema: z.object({}),
          outputSchema: z.object({ ok: z.boolean() }),
          request: request(undefined, browserPrincipal({ channel: "native" })),
          run,
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(run).toHaveBeenCalledWith(
        expect.objectContaining({ db: database }),
        {},
        expect.any(AbortSignal),
      );
      expect(recordDatabaseWrite).toHaveBeenCalledWith(operation);
      expect(markCalendarDirty).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["unrelated", { kind: "unrelated", reason: "Synthetic newsletter" }, 0],
    ["unresolved", { kind: "unresolved", reason: "Synthetic gap" }, 0],
    [
      "purchase link",
      {
        kind: "unresolved",
        question: "purchase_link",
        reason: "Synthetic link review",
      },
      1,
    ],
  ] as const)(
    "handles calendar invalidation for %s Mail resolve",
    async (_, disposition, marks) => {
      await expect(
        executeOperation({
          operation: "purchaseImport.mailResolve",
          type: "mutation",
          input: {
            mailboxId: "synthetic-mailbox",
            messageId: "synthetic-message",
            checksum: "a".repeat(64),
            disposition,
          },
          inputSchema: mailResolveInput,
          outputSchema: z.object({ ok: z.boolean() }),
          request: request(),
          run: async () => ({ ok: true }),
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(recordDatabaseWrite).toHaveBeenCalledWith(
        "purchaseImport.mailResolve",
      );
      expect(markCalendarDirty).toHaveBeenCalledTimes(marks);
    },
  );

  it("records freshness when a mutation handler fails after partial work", async () => {
    await expect(
      executeOperation({
        operation: "entity.mutate",
        type: "mutation",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(),
        run: async () => {
          throw new Error("write committed before follow-up failed");
        },
      }),
    ).resolves.toMatchObject({ ok: false });

    expect(recordDatabaseWrite).toHaveBeenCalledOnce();
    expect(recordDatabaseWrite).toHaveBeenCalledWith("entity.mutate");
  });

  it("records freshness when mutation output validation fails", async () => {
    await expect(
      executeOperation({
        operation: "entity.mutate",
        type: "mutation",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(),
        run: async () =>
          fromAny<{ ok: boolean }, { ok: string }>({ ok: "bad" }),
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { reason: "INVALID_OUTPUT" },
    });

    expect(recordDatabaseWrite).toHaveBeenCalledOnce();
  });

  it("does not record freshness for a pure read", async () => {
    await expect(
      executeOperation({
        operation: "entity.detail",
        type: "query",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(),
        run: async () => ({ ok: true }),
      }),
    ).resolves.toEqual({ ok: true, data: { ok: true } });

    expect(recordDatabaseWrite).not.toHaveBeenCalled();
  });

  it("keeps a default query strong when request context carries the fresh marker decision", async () => {
    const run = vi.fn(async () => ({ ok: true }));

    await executeOperation({
      operation: "entity.detail",
      type: "query",
      input: {},
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(
        undefined,
        browserPrincipal({
          context: {
            ...context,
            readConsistency: {
              consistency: "strong",
              reason: "fresh-after-write",
            },
          },
        }),
      ),
      run,
    });

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ db: database }),
      {},
      expect.any(AbortSignal),
    );
  });

  it("uses the parsed input entity rather than an inbound header on the inner span", async () => {
    const entityRequest = {
      ...request(),
      headers: new Headers({
        "x-cubby-operation": "entity.detail",
        "x-cubby-operation-kind": "query",
        "x-cubby-operation-entity": "location",
      }),
    };

    await executeOperation({
      operation: "entity.detail",
      type: "query",
      input: { entity: "product" },
      inputSchema: z.object({ entity: z.literal("product") }),
      outputSchema: z.object({ ok: z.boolean() }),
      request: entityRequest,
      run: async () => ({ ok: true }),
    });

    expect(setAttribute).toHaveBeenCalledWith("cubby.entity", "product");
  });

  it("returns normalized validation issues without running the operation", async () => {
    const run = vi.fn();
    const result = await executeOperation({
      operation: "entity.detail",
      type: "query",
      input: { count: "nope" },
      inputSchema: z.object({ count: z.number().int() }),
      outputSchema: z.object({ doubled: z.number().int() }),
      request: request(),
      run,
    });

    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: "BAD_REQUEST",
        reason: "INVALID_INPUT",
        validationIssues: [
          expect.objectContaining({ path: ["count"], code: "invalid_type" }),
        ],
      }),
    });
    expect(run).not.toHaveBeenCalled();
    expect(inspections).toMatchObject([
      {
        error: expect.objectContaining({
          code: "BAD_REQUEST",
          reason: "INVALID_INPUT",
        }),
        workload: "ui",
      },
    ]);
  });

  it("selects dependent output schemas only after input validation", async () => {
    const outputSchema = vi.fn((input: { kind: "count" }) => {
      expect(input).toEqual({ kind: "count" });
      return z.object({ count: z.number().int() });
    });

    await expect(
      executeOperation({
        operation: "entity.detail",
        type: "query",
        input: null,
        inputSchema: z.object({ kind: z.literal("count") }),
        outputSchema,
        request: request(),
        run: async () => ({ count: 1 }),
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "BAD_REQUEST", reason: "INVALID_INPUT" },
    });
    expect(outputSchema).not.toHaveBeenCalled();

    await expect(
      executeOperation({
        operation: "entity.detail",
        type: "query",
        input: { kind: "count" },
        inputSchema: z.object({ kind: z.literal("count") }),
        outputSchema,
        request: request(),
        run: async () => ({ count: 1 }),
      }),
    ).resolves.toEqual({ ok: true, data: { count: 1 } });
    expect(outputSchema).toHaveBeenCalledOnce();
  });

  it("normalizes application and database errors", async () => {
    const appResult = await executeOperation({
      operation: "entity.mutate",
      type: "mutation",
      input: {},
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(),
      run: async () => {
        const refusal = createAppError(
          "PRODUCT_NOT_FOUND",
          "Product not found",
        );
        throw new Error("Product lookup failed", {
          cause: {
            originalError: new Error("Repository lookup", { cause: refusal }),
          },
        });
      },
    });
    expect(appResult).toMatchObject({
      ok: false,
      error: {
        code: "NOT_FOUND",
        reason: "PRODUCT_NOT_FOUND",
        message: "Product not found",
      },
    });

    const databaseResult = await executeOperation({
      operation: "entity.mutate",
      type: "mutation",
      input: {},
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(),
      run: async () => {
        throw new Error("Failed query", {
          cause: {
            code: "23505",
            table: "Product",
            detail: "Key (name)=(duplicate) already exists.",
          },
        });
      },
    });
    expect(databaseResult).toMatchObject({
      ok: false,
      error: {
        code: "CONFLICT",
        reason: "DUPLICATE_RECORD",
        message: "A product with that name already exists.",
      },
    });
    expect(inspections).toHaveLength(2);
    expect(inspections.every(({ error }) => error instanceof Error)).toBe(true);
    expect(markCalendarDirty).not.toHaveBeenCalled();
  });

  it("exposes full authenticated messages and scrubbed server stacks", async () => {
    const message = `${"SQL detail ".repeat(300)}Connection reset by upstream`;
    const codedInfrastructureError = Object.assign(new Error(message), {
      code: "ECONNRESET",
    });
    codedInfrastructureError.stack = `${" at fixture\n".repeat(300)}password=synthetic-secret`;
    const unknown = await executeOperation({
      operation: "entity.detail",
      type: "query",
      input: {},
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(),
      run: async () => {
        throw codedInfrastructureError;
      },
    });
    expect(unknown).toMatchObject({
      ok: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        reason: "UNKNOWN_ERROR",
        message,
        diagnostics: {
          stage: "run",
          causes: [{ code: "ECONNRESET", message }],
        },
      },
    });

    const invalidOutput = await executeOperation({
      operation: "entity.detail",
      type: "query",
      input: {},
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(),
      run: async () =>
        fromAny<{ ok: boolean }, { ok: string }>({ ok: "not-a-boolean" }),
    });
    expect(invalidOutput).toMatchObject({
      ok: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        reason: "INVALID_OUTPUT",
        message:
          "Output does not match its schema: ok: Invalid input: expected boolean, received string",
        validationIssues: [{ path: ["ok"] }],
      },
    });
    expect(inspections).toHaveLength(2);
    expect(inspections.every(({ error }) => error instanceof Error)).toBe(true);
    expect(JSON.stringify(unknown)).toContain("[REDACTED]");
    expect(JSON.stringify(unknown)).not.toContain("synthetic-secret");
    expect(unknown).toMatchObject({
      error: {
        diagnostics: {
          causes: [
            {
              stack: codedInfrastructureError.stack.replace(
                "synthetic-secret",
                "[REDACTED]",
              ),
            },
          ],
        },
      },
    });
  });

  it("keeps an outdated Apple build's reads and refuses its writes", async () => {
    const outdated = browserPrincipal({
      channel: "native",
      client: {
        product: "cubby-apple",
        version: "0.1",
        updateRequired: { current: "0.1", minimum: "9.9" },
      },
    });
    const run = vi.fn(async () => ({ ok: true }));

    await expect(
      executeOperation({
        operation: "entity.detail",
        type: "query",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(undefined, outdated),
        run,
      }),
    ).resolves.toEqual({ ok: true, data: { ok: true } });
    await expect(
      executeOperation({
        operation: "entity.mutate",
        type: "mutation",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(undefined, outdated),
        run,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "UPGRADE_REQUIRED",
        reason: "CLIENT_UPDATE_REQUIRED",
        message: expect.stringContaining("Cubby 0.1 is too old"),
      },
    });

    expect(run).toHaveBeenCalledOnce();
    expect(recordDatabaseWrite).not.toHaveBeenCalled();
  });

  it("throws cancellation before and after execution", async () => {
    const before = new AbortController();
    before.abort(new DOMException("cancelled", "AbortError"));
    await expect(
      executeOperation({
        operation: "entity.detail",
        type: "query",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(before.signal),
        run: async () => ({ ok: true }),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const after = new AbortController();
    await expect(
      executeOperation({
        operation: "entity.detail",
        type: "query",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(after.signal),
        run: async () => {
          after.abort(new DOMException("cancelled", "AbortError"));
          return { ok: true };
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
