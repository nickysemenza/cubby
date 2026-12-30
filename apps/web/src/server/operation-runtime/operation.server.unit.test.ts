import { testUserId } from "@cubby/schemas/testing";
import { fromAny } from "@total-typescript/shoehorn";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { createDatabase } from "~/server/db/database-runtime";
import { parseSchema } from "~/server/entity-kernel/list-input";
import { createAppError } from "~/server/errors/app-error";
import { observeDatabaseWriteStatement } from "~/server/errors/db-errors";
import { type Principal, systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import type { ObservedResult } from "~/server/observability/observed-request";
import type { AppSpan } from "~/server/observability/tracing";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  createOperationExecutor,
  normalizeOperationError,
  operationStagesExternalMedia,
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
const sleep = vi.fn(async () => undefined);
const runtime: OperationExecutorRuntime = {
  markCalendarDirty,
  recordDatabaseWrite,
  sleep,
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

  it("keeps a styling prompt and image out of session receipts even with an idempotency header", async () => {
    const selectedRequest = request();
    selectedRequest.headers.set("idempotency-key", "synthetic-preview");
    const body = {
      request: "Synthetic request",
      inspirationImage: "Synthetic image",
    };
    const wire = z.object({
      request: z.string(),
      inspirationImage: z.string(),
    });
    const run = vi.fn(async () => ({ options: [] }));
    const result = await executeOperation({
      operation: "inventory.styleWardrobe",
      type: "mutation",
      input: body,
      inputSchema: wire,
      outputSchema: z.object({ options: z.array(z.string()) }),
      request: { ...selectedRequest, modelBacked: true },
      external: true,
      run,
    });
    expect(result).toMatchObject({ ok: true });
    expect(run).toHaveBeenCalledOnce();
  });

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

  it("refuses an invalid receipt key before starting a mutation", async () => {
    const attempt = request();
    attempt.headers.set("idempotency-key", "x".repeat(201));
    const run = vi.fn(async () => ({ ok: true }));

    await expect(
      executeOperation({
        operation: "entity.mutate",
        type: "mutation",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: attempt,
        run,
      }),
    ).resolves.toMatchObject({ ok: false, error: { reason: "INVALID_INPUT" } });
    expect(run).not.toHaveBeenCalled();
    expect(recordDatabaseWrite).not.toHaveBeenCalled();
    expect(attempt.principal.responseHeaders.has("cubby-operation-id")).toBe(
      false,
    );
  });

  it("records a member session receipt only for a keyed write", async () => {
    const session = () =>
      browserPrincipal({
        context: {
          ...context,
          actorContext: {
            ...context.actorContext,
            agentId: "member-session:synthetic",
          },
        },
      });
    const write = (principal: Principal, headers = new Headers()) =>
      executeOperation({
        operation: "entity.mutate",
        type: "mutation",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: { principal, headers, signal: new AbortController().signal },
        run: async () => ({ ok: true }),
      });

    const unkeyed = session();
    await expect(write(unkeyed)).resolves.toEqual({
      ok: true,
      data: { ok: true },
    });
    expect(unkeyed.responseHeaders.has("cubby-operation-id")).toBe(false);

    // The receipt ledger is this write's only database access, for both agent
    // and interactive bearer sessions when an explicit key is supplied.
    const keyed = session();
    await expect(
      write(keyed, new Headers({ "idempotency-key": "synthetic-key" })),
    ).resolves.toMatchObject({ ok: false });
    expect(keyed.responseHeaders.get("cubby-operation-id")).toBe(
      "synthetic-key",
    );

    const bearerKeyed = browserPrincipal({
      channel: "cli",
      credential: "bearer",
    });
    await expect(
      write(
        bearerKeyed,
        new Headers({ "idempotency-key": "synthetic-bearer" }),
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(bearerKeyed.responseHeaders.get("cubby-operation-id")).toBe(
      "synthetic-bearer",
    );
  });

  it("uses a parsed meal key for receipts and leaves attachment keys local", async () => {
    const run = vi.fn(async () => ({ ok: true }));
    const write = (principal: Principal, id: string, headers = new Headers()) =>
      executeOperation({
        operation: { id, kind: "mutation" },
        type: "mutation",
        input: { idempotencyKey: "draft-1" },
        inputSchema: z.object({ idempotencyKey: z.string() }),
        outputSchema: z.object({ ok: z.boolean() }),
        request: { principal, headers, signal: new AbortController().signal },
        run,
      });
    const conflicting = browserPrincipal();
    await expect(
      write(
        conflicting,
        "meal.testLog",
        new Headers({ "idempotency-key": "other" }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { reason: "RUN_OPERATION_REPLAY_CONFLICT" },
    });
    expect(conflicting.responseHeaders.has("cubby-operation-id")).toBe(false);

    // As above, only the receipt path tries to access the unavailable DB.
    const keyed = browserPrincipal();
    await expect(write(keyed, "meal.testLog")).resolves.toMatchObject({
      ok: false,
    });
    expect(keyed.responseHeaders.get("cubby-operation-id")).toBe("draft-1");
    expect(run).not.toHaveBeenCalled();

    const attachment = browserPrincipal();
    await expect(write(attachment, "image.testAttach")).resolves.toMatchObject({
      ok: true,
    });
    expect(attachment.responseHeaders.has("cubby-operation-id")).toBe(false);
    expect(run).toHaveBeenCalledOnce();
  });

  it("uses the writer for model-backed MCP actions without a contract policy", async () => {
    const run = vi.fn(async () => ({ ok: true }));
    await executeOperation({
      operation: { id: "entity_read.preview", kind: "query" },
      type: "query",
      input: {},
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      request: { ...request(), modelBacked: true },
      run,
    });
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        readConsistency: {
          consistency: "strong",
          reason: "authoritative-operation",
        },
      }),
      {},
      expect.any(AbortSignal),
    );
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

  it("normalizes handler parseSchema failures to 400 INVALID_INPUT with validationIssues", async () => {
    const result = await executeOperation({
      operation: "entity.list",
      type: "query",
      input: { filters: { ids: ["not-a-shortcode"] } },
      inputSchema: z.object({ filters: z.record(z.string(), z.unknown()) }),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(),
      run: async (_context, input) => {
        parseSchema(
          z.object({
            ids: z.array(z.string().regex(/^EML-[A-Z0-9]{4,5}$/)),
          }),
          input.filters,
        );
        return { ok: true };
      },
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "BAD_REQUEST",
        reason: "INVALID_INPUT",
        validationIssues: [
          expect.objectContaining({ path: ["ids", 0], code: "invalid_format" }),
        ],
      },
    });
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
    expect(unknown).toMatchObject({
      error: {
        diagnostics: {
          causes: [
            {
              stack: codedInfrastructureError.stack,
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
    const run = vi.fn(async () => ({ ok: true }));
    before.abort(new DOMException("cancelled", "AbortError"));
    await expect(
      executeOperation({
        operation: "entity.detail",
        type: "query",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(before.signal),
        run,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(run).not.toHaveBeenCalled();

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

  it("retries transient pool-slot timeouts on read-only queries and stops once recovered or exhausted", async () => {
    const poolSlotTimeout = () =>
      Object.assign(
        new Error("Failed query: SELECT 1", {
          cause: Object.assign(
            new Error("Timed out while waiting for an open slot in the pool."),
            { code: "58000" },
          ),
        }),
        { name: "DrizzleQueryError" },
      );

    let attempts = 0;
    const recovered = await executeOperation({
      operation: "entity.list",
      type: "query",
      input: { entity: "email" },
      inputSchema: z.object({ entity: z.string() }),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(),
      run: async () => {
        attempts += 1;
        if (attempts < 3) throw poolSlotTimeout();
        return { ok: true };
      },
    });
    expect(recovered).toEqual({ ok: true, data: { ok: true } });
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 250, expect.any(AbortSignal));
    expect(sleep).toHaveBeenNthCalledWith(2, 500, expect.any(AbortSignal));
    expect(setAttribute).toHaveBeenCalledWith("cubby.db.read_retries", 2);
    expect(inspections).toMatchObject([{ workload: "ui" }]);

    sleep.mockClear();
    let exhaustedAttempts = 0;
    const exhausted = await executeOperation({
      operation: "entity.list",
      type: "query",
      input: { entity: "email" },
      inputSchema: z.object({ entity: z.string() }),
      outputSchema: z.object({ ok: z.boolean() }),
      request: request(),
      run: async () => {
        exhaustedAttempts += 1;
        throw poolSlotTimeout();
      },
    });
    expect(exhausted).toMatchObject({
      ok: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "Timed out while waiting for an open slot in the pool.",
      },
    });
    expect(exhaustedAttempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("never retries mutations, external/model-backed queries, or queries that observed write SQL", async () => {
    const poolSlotTimeout = () =>
      Object.assign(
        new Error("Timed out while waiting for an open slot in the pool."),
        { code: "58000" },
      );

    const mutationRun = vi.fn(async () => {
      throw poolSlotTimeout();
    });
    await expect(
      executeOperation({
        operation: "entity.mutate",
        type: "mutation",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(),
        run: mutationRun,
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(mutationRun).toHaveBeenCalledOnce();

    for (const workload of [
      { external: true, request: request() },
      { request: { ...request(), modelBacked: true } },
    ]) {
      const queryRun = vi.fn(async () => {
        throw poolSlotTimeout();
      });
      await expect(
        executeOperation({
          operation: "entity.list",
          type: "query",
          input: {},
          inputSchema: z.object({}),
          outputSchema: z.object({ ok: z.boolean() }),
          ...workload,
          run: queryRun,
        }),
      ).resolves.toMatchObject({ ok: false });
      expect(queryRun).toHaveBeenCalledOnce();
    }

    const writeObservingQueryRun = vi.fn(async () => {
      observeDatabaseWriteStatement('INSERT INTO "Email" (id) VALUES ($1)');
      throw poolSlotTimeout();
    });
    await expect(
      executeOperation({
        operation: "entity.list",
        type: "query",
        input: {},
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        request: request(),
        run: writeObservingQueryRun,
      }),
    ).resolves.toMatchObject({ ok: false });
    expect(writeObservingQueryRun).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });
});

it.each([
  "health.upload",
  "coaching.upsertHistoryBatch",
  "ai.estimateMealFood",
])("keeps SQL parameters out of %s failures", (operation) => {
  const sentinel = "synthetic-private-sample";
  const error = new Error(
    "Failed query: insert into records params: " + sentinel,
    { cause: new Error(sentinel) },
  );
  const result = normalizeOperationError(error, "run", "request", {
    operation,
    authenticated: true,
  });
  expect(result.publicError.code).toBe("INTERNAL_SERVER_ERROR");
  expect(result.observedError).toEqual(result.publicError);
  expect(JSON.stringify(result)).not.toContain(sentinel);
});

describe("operationStagesExternalMedia", () => {
  it("stages external media only when a look shares a pending photo", () => {
    expect(
      operationStagesExternalMedia("inventory.saveWardrobeLook", {
        shareInspirationImage: true,
        inspirationImageId: "IMG-AAAAA",
      }),
    ).toBe(true);
    expect(
      operationStagesExternalMedia("inventory.saveWardrobeLook", {
        shareInspirationImage: false,
        inspirationImageId: "IMG-AAAAA",
      }),
    ).toBe(false);
  });

  it("marks operations that stage R2 or external media before opening their write transaction", () => {
    expect(operationStagesExternalMedia("recipe.upsertCookbook", {})).toBe(
      true,
    );
    expect(
      operationStagesExternalMedia("recipe.attachCookbookRecipePhoto", {}),
    ).toBe(true);
    expect(
      operationStagesExternalMedia("recipe.saveAsVariant", {
        recipe: { pendingImageIds: ["IMG-00001"] },
      }),
    ).toBe(true);
    expect(
      operationStagesExternalMedia("recipe.saveAsVariant", {
        recipe: { pendingImageIds: [] },
      }),
    ).toBe(false);
    expect(
      operationStagesExternalMedia("recipe.saveAsVariant", {
        pendingImageIds: ["IMG-00001"],
      }),
    ).toBe(false);
    expect(
      operationStagesExternalMedia("product.createWithInventory", {
        product: { pendingImageIds: ["IMG-00001"] },
      }),
    ).toBe(true);
    expect(
      operationStagesExternalMedia("product.createWithInventory", {
        product: { pendingImageIds: [] },
      }),
    ).toBe(false);
    expect(
      operationStagesExternalMedia("entity.mutate", {
        action: "create",
        entity: "product",
        data: { name: "Shirt", pendingImageIds: ["IMG-00001"] },
      }),
    ).toBe(true);
    expect(
      operationStagesExternalMedia("entity.mutate", {
        action: "create",
        entity: "product",
        data: { name: "Shirt", pendingImageIds: [] },
      }),
    ).toBe(false);
    expect(
      operationStagesExternalMedia("entity.mutate", {
        action: "update",
        entity: "purchase",
        id: "PUR-00001",
        data: { notes: "plain text" },
      }),
    ).toBe(false);
    expect(
      operationStagesExternalMedia("entity.create", {
        commands: [{ data: { pendingImageIds: ["IMG-00001"] } }],
      }),
    ).toBe(true);
  });
});
