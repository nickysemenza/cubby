import type { UserId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import {
  failOperation,
  insertOperation,
} from "~/domains/run/server/repo/run-operation";
import { sessionReceiptRun } from "~/domains/run/server/repo/session-operation";
import {
  createMemoryStorage,
  createMutationAttemptStore,
  getMutationAttempt,
  mutationPayloadHash,
  resetMutationAttemptStore,
  setMutationAttemptActorScope,
} from "~/integrations/tanstack-query/mutation-attempt";
import {
  operationCall,
  overrideOperationDispatch,
} from "~/integrations/tanstack-query/operation-call";
import { OperationError } from "~/lib/operation-error";
import { ATTEMPT_ACTOR_HEADER } from "~/lib/operation-observability";
import { operationResultSchema } from "~/lib/operation-result";
import { getDb } from "~/server/db/helpers/core";
import { auditLog } from "~/server/db/retained-tables";
import { purchase, runOperation, user } from "~/server/db/schema";
import {
  entityBrowserMutationCommandSchema,
  entityBrowserMutationResultSchema,
} from "~/server/entity-kernel/contracts";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { type Principal, systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { canonicalJson } from "~/server/lib/canonical-json";
import { jsonWire } from "~/server/lib/json-wire";
import type { AppSpan } from "~/server/observability/tracing";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createOperationDispatch } from "./operation-dispatch.server";
import { createOperationExecutor } from "./operation.server";

describe("HTTP browser mutation idempotency (E1-HTTP)", () => {
  const ctx = withTestDb("web");

  afterEach(() => {
    resetMutationAttemptStore();
    vi.unstubAllGlobals();
  });

  const makeBrowserPrincipal = (
    userId: UserId,
    overrides: Partial<Principal> = {},
    actorOverrides: Partial<typeof ctx.actor> = {},
  ): Principal => {
    const baseContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId },
      }),
    );
    const context = {
      ...baseContext,
      actorContext: {
        ...baseContext.actorContext,
        channel: "web" as const,
        ...actorOverrides,
      },
    };
    return {
      ...systemPrincipal(context, {
        channel: "browser",
        credential: "cookie",
      }),
      ...overrides,
    };
  };

  const createSyntheticPurchase = async () => {
    const context = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const vendor = await executeEntityAs(context, "create", {
      action: "create",
      entity: "vendor",
      data: buildEntity("vendor", { name: "Synthetic Idempotency Vendor" }),
    });
    const created = await executeEntityAs(context, "create", {
      action: "create",
      entity: "purchase",
      data: buildEntity("purchase", {
        vendorId: vendor.item.id,
        date: "2026-04-10",
        orderId: `syn-order-${crypto.randomUUID().slice(0, 8)}`,
        notes: "Initial synthetic note",
      }),
    });
    const [row] = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.shortcode, created.item.id));
    if (!row) throw new Error("Created synthetic purchase missing from DB");
    return { shortcode: created.item.id, uuid: row.id };
  };

  const postEntityMutate = async (
    handler: (request: Request) => Promise<Response>,
    input: unknown,
    idempotencyKey: string,
    extraHeaders?: Record<string, string>,
  ) => {
    const response = await handler(
      new Request("https://cubby.example/api/operations/entity.mutate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-cubby-surface": "browser",
          "idempotency-key": idempotencyKey,
          ...extraHeaders,
        },
        body: JSON.stringify({ operation: "entity.mutate", input }),
      }),
    );
    const json: unknown = await response.json();
    return { response, json };
  };

  const purchaseUpdateAuditRows = (purchaseId: string) =>
    getDb(ctx.db)
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, purchaseId),
          eq(auditLog.action, "update"),
        ),
      );

  const receiptRowsFor = (operationId: string) =>
    getDb(ctx.db)
      .select({
        runId: runOperation.runId,
        operationId: runOperation.operationId,
        kind: runOperation.kind,
        state: runOperation.state,
        inputFingerprint: runOperation.inputFingerprint,
      })
      .from(runOperation)
      .where(eq(runOperation.operationId, operationId));

  it("replays lost-ack purchase.update with one RunOperation, one applied mutation, and identical result", async () => {
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const http = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(ctx.actor.userId),
    }).handleOperationRequest;

    const attemptId = `e1-http-lost-ack-${crypto.randomUUID()}`;
    const updateInput = {
      action: "update",
      entity: "purchase",
      id: purchaseId,
      data: { notes: "Updated once via E1-HTTP" },
    };

    const first = await postEntityMutate(http, updateInput, attemptId);
    expect(first.response.status).toBe(200);
    expect(first.response.headers.get("cubby-operation-id")).toBe(attemptId);
    expect(first.json).toMatchObject({
      ok: true,
      data: {
        action: "update",
        entity: "purchase",
        item: { id: purchaseId, notes: "Updated once via E1-HTTP" },
      },
    });

    const auditsAfterFirst = await purchaseUpdateAuditRows(purchaseUuid);
    expect(auditsAfterFirst).toHaveLength(1);
    const receiptsAfterFirst = await receiptRowsFor(attemptId);
    expect(receiptsAfterFirst).toHaveLength(1);
    expect(receiptsAfterFirst[0]?.state).toBe("completed");
    expect(receiptsAfterFirst[0]?.inputFingerprint).toBe(
      mutationPayloadHash("entity.mutate", updateInput),
    );

    // Replay the exact same request as if the first HTTP acknowledgement was lost.
    const replay = await postEntityMutate(http, updateInput, attemptId);
    expect(replay.response.status).toBe(200);
    expect(replay.response.headers.get("cubby-operation-id")).toBe(attemptId);
    expect(replay.json).toEqual(first.json);

    expect(await receiptRowsFor(attemptId)).toHaveLength(1);
    expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(1);

    // Apply a distinct later update and confirm replaying the old key still
    // returns the original receipt without overwriting the newer record state.
    const newerUpdate = await postEntityMutate(
      http,
      {
        action: "update",
        entity: "purchase",
        id: purchaseId,
        data: { notes: "Newer deliberate edit" },
      },
      `e1-http-newer-${crypto.randomUUID()}`,
    );
    expect(newerUpdate.response.status).toBe(200);

    const lateReplay = await postEntityMutate(http, updateInput, attemptId);
    expect(lateReplay.response.status).toBe(200);
    expect(lateReplay.json).toEqual(first.json);
    const [storedPurchase] = await getDb(ctx.db)
      .select({ notes: purchase.notes })
      .from(purchase)
      .where(eq(purchase.id, purchaseUuid));
    expect(storedPurchase?.notes).toBe("Newer deliberate edit");
    expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(2);
  });

  it("rejects payload mismatch on an existing Idempotency-Key with RUN_OPERATION_REPLAY_CONFLICT", async () => {
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const http = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(ctx.actor.userId),
    }).handleOperationRequest;

    const attemptId = `e1-http-mismatch-${crypto.randomUUID()}`;
    const original = await postEntityMutate(
      http,
      {
        action: "update",
        entity: "purchase",
        id: purchaseId,
        data: { notes: "Original committed note" },
      },
      attemptId,
    );
    expect(original.response.status).toBe(200);

    const conflicting = await postEntityMutate(
      http,
      {
        action: "update",
        entity: "purchase",
        id: purchaseId,
        data: { notes: "Tampered payload under same key" },
      },
      attemptId,
    );
    expect(conflicting.response.status).toBe(409);
    expect(conflicting.json).toMatchObject({
      code: "CONFLICT",
      reason: "RUN_OPERATION_REPLAY_CONFLICT",
    });

    const [storedPurchase] = await getDb(ctx.db)
      .select({ notes: purchase.notes })
      .from(purchase)
      .where(eq(purchase.id, purchaseUuid));
    expect(storedPurchase?.notes).toBe("Original committed note");
    expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(1);
  });

  it("never replays another actor's receipt or serves a receipt after authorization changes", async () => {
    const { shortcode: purchaseId } = await createSyntheticPurchase();
    const otherUserId = testUserId("e1-http-other-member");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic Second Member",
      email: "synthetic-e1-http-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const sharedKey = `e1-http-actor-isolation-${crypto.randomUUID()}`;
    const userAInput = {
      action: "update",
      entity: "purchase",
      id: purchaseId,
      data: { notes: "Committed by user A" },
    };

    const httpUserA = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(ctx.actor.userId),
    }).handleOperationRequest;
    const first = await postEntityMutate(httpUserA, userAInput, sharedKey);
    expect(first.response.status).toBe(200);

    // 1. Different user reusing the same Idempotency-Key with a different payload
    // operates on their own receipt Run — never collides with or replays user A.
    const httpUserB = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(otherUserId),
    }).handleOperationRequest;
    const userBResult = await postEntityMutate(
      httpUserB,
      {
        action: "update",
        entity: "purchase",
        id: purchaseId,
        data: { notes: "Committed by user B" },
      },
      sharedKey,
    );
    expect(userBResult.response.status).toBe(200);
    expect(userBResult.json).toMatchObject({
      ok: true,
      data: {
        item: { id: purchaseId, notes: "Committed by user B" },
      },
    });
    const receipts = await receiptRowsFor(sharedKey);
    expect(receipts).toHaveLength(2);
    expect(new Set(receipts.map((row) => row.runId)).size).toBe(2);

    // 2. Changed authorization for User A (unauthenticated challenge) is refused
    // before touching the session receipt ledger.
    const httpRevoked = createOperationDispatch({
      authenticate: async () => ({
        kind: "challenge",
        status: 401,
        code: "UNAUTHORIZED",
        reason: "UNAUTHORIZED",
        message: "Session revoked",
      }),
    }).handleOperationRequest;
    const revoked = await postEntityMutate(httpRevoked, userAInput, sharedKey);
    expect(revoked.response.status).toBe(401);
    expect(revoked.json).toMatchObject({ code: "UNAUTHORIZED" });

    // 3. Downgraded write authorization (client gate) is refused before replay.
    const httpWriteBlocked = createOperationDispatch({
      authenticate: async () =>
        makeBrowserPrincipal(ctx.actor.userId, {
          client: {
            product: "cubby-apple",
            version: "0.1",
            updateRequired: { current: "0.1", minimum: "9.9" },
          },
        }),
    }).handleOperationRequest;
    const blocked = await postEntityMutate(
      httpWriteBlocked,
      userAInput,
      sharedKey,
    );
    expect(blocked.response.status).toBe(426);
    expect(blocked.json).toMatchObject({
      code: "UPGRADE_REQUIRED",
      reason: "CLIENT_UPDATE_REQUIRED",
    });
  });

  it("returns RUN_OPERATION_OUTCOME_UNCERTAIN when prior session receipt is started or failed", async () => {
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const http = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(ctx.actor.userId),
    }).handleOperationRequest;

    const actor = {
      ...ctx.actor,
      channel: "web" as const,
      agentId: null,
    };
    const runId = await sessionReceiptRun(ctx.db, actor);
    const updateInput = {
      action: "update",
      entity: "purchase",
      id: purchaseId,
      data: { notes: "Should stay blocked on uncertain prior row" },
    };
    const fingerprint = await sha256Hex(
      canonicalJson(jsonWire(["entity.mutate", updateInput])),
    );

    // Case A: Prior row stuck in `started` state.
    const startedKey = `e1-http-prior-started-${crypto.randomUUID()}`;
    await insertOperation(getDb(ctx.db), {
      runId,
      operationId: startedKey,
      kind: "entity.mutate",
      inputFingerprint: fingerprint,
      state: "started",
    });

    const onStarted = await postEntityMutate(http, updateInput, startedKey);
    expect(onStarted.response.status).toBe(409);
    expect(onStarted.json).toMatchObject({
      code: "CONFLICT",
      reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
    });

    // Case B: Prior row in `failed` state.
    const failedKey = `e1-http-prior-failed-${crypto.randomUUID()}`;
    await insertOperation(getDb(ctx.db), {
      runId,
      operationId: failedKey,
      kind: "entity.mutate",
      inputFingerprint: fingerprint,
      state: "started",
    });
    await failOperation(
      getDb(ctx.db),
      { runId, operationId: failedKey },
      "synthetic prior crash",
    );

    const onFailed = await postEntityMutate(http, updateInput, failedKey);
    expect(onFailed.response.status).toBe(409);
    expect(onFailed.json).toMatchObject({
      code: "CONFLICT",
      reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
    });

    const [storedPurchase] = await getDb(ctx.db)
      .select({ notes: purchase.notes })
      .from(purchase)
      .where(eq(purchase.id, purchaseUuid));
    expect(storedPurchase?.notes).toBe("Initial synthetic note");
    expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(0);
  });

  it("recovers end-to-end when client loses the HTTP ack after PostgreSQL commits", async () => {
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const http = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(ctx.actor.userId),
    }).handleOperationRequest;

    const seenKeys: (string | null)[] = [];
    let attemptNumber = 0;
    let firstResponseStatus: number | undefined;
    const restore = overrideOperationDispatch(
      async (operation, input, transport) => {
        attemptNumber += 1;
        const headers = new Headers(transport.headers);
        headers.set("content-type", "application/json");
        headers.set("x-cubby-surface", "browser");
        seenKeys.push(headers.get("idempotency-key"));

        const response = await http(
          new Request(`https://cubby.example/api/operations/${operation}`, {
            method: "POST",
            headers,
            body: JSON.stringify({ operation, input }),
          }),
        );
        // First call commits in PG, then simulate a dropped connection before browser reads response.
        if (attemptNumber === 1) {
          firstResponseStatus = response.status;
          throw new OperationError({
            code: "NETWORK_ERROR",
            message: "Connection reset after commit",
          });
        }
        const raw: unknown = await response.json();
        return operationResultSchema.parse(raw);
      },
    );

    try {
      const updateInput = {
        action: "update" as const,
        entity: "purchase" as const,
        id: purchaseId,
        data: { notes: "Recovered transparently after dropped ack" },
      };
      const mutate = operationCall<
        typeof updateInput,
        z.output<typeof entityBrowserMutationResultSchema>
      >({
        operation: "entity.mutate",
        kind: "mutation",
        parse: (result) => entityBrowserMutationResultSchema.parse(result),
      });

      const recovered = await mutate.call(updateInput, {
        uncertainAckRetryDelayMs: 0,
      });
      expect(firstResponseStatus).toBe(200);
      expect(recovered).toMatchObject({
        action: "update",
        entity: "purchase",
        item: {
          id: purchaseId,
          notes: "Recovered transparently after dropped ack",
        },
      });
      expect(attemptNumber).toBe(2);
      expect(seenKeys[0]).toBeTruthy();
      expect(seenKeys[1]).toBe(seenKeys[0]);
      expect(getMutationAttempt("entity.mutate", updateInput)).toBeNull();
      expect(await receiptRowsFor(seenKeys[0]!)).toHaveLength(1);
      expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it.each([false, true])(
    "marks the calendar once per receipt with cancellation set to %s",
    async (cancel) => {
      const { shortcode: purchaseId, uuid: purchaseUuid } =
        await createSyntheticPurchase();
      const markCalendarDirty = vi.fn();
      const noopSpan: AppSpan = {
        isRecording: false,
        setAttribute: () => undefined,
        setAttributes: () => undefined,
        setError: () => undefined,
        recordException: () => undefined,
      };
      const executor = createOperationExecutor({
        observe: (_def, _obs, run) => run(noopSpan),
        markCalendarDirty,
        recordDatabaseWrite: async () => undefined,
      });

      const attemptId = `e1-http-no-dup-effects-${crypto.randomUUID()}`;
      const updateInput = {
        action: "update" as const,
        entity: "purchase" as const,
        id: purchaseId,
        data: { notes: "Single side-effect commit" },
      };

      const runOnce = (
        controller = new AbortController(),
        cancelAfterWrite = false,
      ) =>
        executor({
          operation: "entity.mutate",
          type: "mutation",
          input: updateInput,
          inputSchema: entityBrowserMutationCommandSchema,
          outputSchema: entityBrowserMutationResultSchema,
          request: {
            principal: makeBrowserPrincipal(ctx.actor.userId),
            headers: new Headers({ "idempotency-key": attemptId }),
            signal: controller.signal,
          },
          run: async (context, input) => {
            const result = entityBrowserMutationResultSchema.parse(
              await executeEntity(context, input),
            );
            if (cancelAfterWrite) controller.abort();
            return result;
          },
        });

      const first = await runOnce(new AbortController(), cancel).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      expect(first).toMatchObject(
        cancel ? { error: { name: "AbortError" } } : { result: { ok: true } },
      );
      expect(markCalendarDirty).toHaveBeenCalledTimes(1);

      const replay = await runOnce();
      const succeeded = expect.objectContaining({ ok: true });
      expect(replay).toEqual("result" in first ? first.result : succeeded);
      // Replay must NOT re-trigger calendar projection invalidation or duplicate audit rows.
      expect(markCalendarDirty).toHaveBeenCalledTimes(1);
      expect(await receiptRowsFor(attemptId)).toHaveLength(1);
      expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(1);
    },
  );

  it("recovers end-to-end across a simulated browser restart using persisted localStorage", async () => {
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const persistentLocalStorage = createMemoryStorage();
    const http = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(ctx.actor.userId),
    }).handleOperationRequest;

    const updateInput = {
      action: "update" as const,
      entity: "purchase" as const,
      id: purchaseId,
      data: { notes: "Committed before browser restart" },
    };

    // Session 1: persist attempt, server commits to PG, browser drops before reading ack.
    const session1Store = createMutationAttemptStore({
      storage: persistentLocalStorage,
      getActorScope: () => ctx.actor.userId,
    });
    const firstAttempt = session1Store.begin("entity.mutate", updateInput);
    const committed = await postEntityMutate(
      http,
      updateInput,
      firstAttempt.attemptId,
    );
    expect(committed.response.status).toBe(200);
    await firstAttempt.markUncertain();

    // Session 2 (post-restart): brand-new store over the same persisted localStorage reuses
    // the exact attemptId and replays the committed PG receipt with zero duplicate mutations.
    const session2Store = createMutationAttemptStore({
      storage: persistentLocalStorage,
      getActorScope: () => ctx.actor.userId,
    });
    const resumedAttempt = session2Store.begin("entity.mutate", updateInput);
    expect(resumedAttempt.reused).toBe(true);
    expect(resumedAttempt.wasUncertain).toBe(true);
    expect(resumedAttempt.attemptId).toBe(firstAttempt.attemptId);

    const replayed = await postEntityMutate(
      http,
      updateInput,
      resumedAttempt.attemptId,
    );
    expect(replayed.response.status).toBe(200);
    expect(replayed.json).toEqual(committed.json);
    await resumedAttempt.confirm();

    expect(session2Store.get("entity.mutate", updateInput)).toBeNull();
    expect(await receiptRowsFor(firstAttempt.attemptId)).toHaveLength(1);
    expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(1);
  });

  it("retains a crash-left pending attempt across a post-restart 401 and replays cleanly after re-auth", async () => {
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const persistentLocalStorage = createMemoryStorage();
    vi.stubGlobal("window", { localStorage: persistentLocalStorage });
    vi.stubGlobal("localStorage", persistentLocalStorage);
    setMutationAttemptActorScope(ctx.actor.userId);

    const httpAuthed = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(ctx.actor.userId),
    }).handleOperationRequest;
    const httpExpired = createOperationDispatch({
      authenticate: async () => ({
        kind: "challenge",
        status: 401,
        code: "UNAUTHORIZED",
        reason: "UNAUTHORIZED",
        message: "Session expired",
      }),
    }).handleOperationRequest;

    const updateInput = {
      action: "update" as const,
      entity: "purchase" as const,
      id: purchaseId,
      data: { notes: "Committed before abrupt crash" },
    };

    // 1. Pre-crash session persists "pending" and server commits to PG, then browser
    // crashes WITHOUT calling markUncertain() or confirm() — leaving status: "pending".
    const crashedStore = createMutationAttemptStore({
      storage: persistentLocalStorage,
      getActorScope: () => ctx.actor.userId,
    });
    const crashedAttempt = crashedStore.begin("entity.mutate", updateInput);
    const committed = await postEntityMutate(
      httpAuthed,
      updateInput,
      crashedAttempt.attemptId,
      { [ATTEMPT_ACTOR_HEADER]: ctx.actor.userId },
    );
    expect(committed.response.status).toBe(200);
    expect(crashedStore.get("entity.mutate", updateInput)?.status).toBe(
      "pending",
    );

    // 2. Post-crash session hits 401 first, then re-authenticates and resubmits.
    let activeHandler = httpExpired;
    const seenKeys: (string | null)[] = [];
    const restore = overrideOperationDispatch(
      async (operation, input, transport) => {
        const headers = new Headers(transport.headers);
        headers.set("content-type", "application/json");
        headers.set("x-cubby-surface", "browser");
        seenKeys.push(headers.get("idempotency-key"));
        const response = await activeHandler(
          new Request(`https://cubby.example/api/operations/${operation}`, {
            method: "POST",
            headers,
            body: JSON.stringify({ operation, input }),
          }),
        );
        const raw: unknown = await response.json();
        if (!response.ok) {
          return {
            ok: false as const,
            error: z
              .object({
                code: z.string(),
                message: z.string(),
                reason: z.string().optional(),
              })
              .parse(raw),
          };
        }
        return operationResultSchema.parse(raw);
      },
    );

    try {
      const mutate = operationCall<
        typeof updateInput,
        z.output<typeof entityBrowserMutationResultSchema>
      >({
        operation: "entity.mutate",
        kind: "mutation",
        parse: (result) => entityBrowserMutationResultSchema.parse(result),
      });

      // Restart attempt under expired session returns 401 — MUST NOT clear the pending attempt.
      await expect(
        mutate.call(updateInput, { uncertainAckRetryDelayMs: 0 }),
      ).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
      expect(seenKeys).toEqual([crashedAttempt.attemptId]);
      expect(getMutationAttempt("entity.mutate", updateInput)).toMatchObject({
        attemptId: crashedAttempt.attemptId,
        status: "uncertain",
      });

      // Re-authenticate and resubmit -> exact replay with 1 receipt and 1 applied mutation.
      activeHandler = httpAuthed;
      const replayed = await mutate.call(updateInput, {
        uncertainAckRetryDelayMs: 0,
      });
      expect(seenKeys).toEqual([
        crashedAttempt.attemptId,
        crashedAttempt.attemptId,
      ]);
      expect(replayed).toMatchObject({
        action: "update",
        entity: "purchase",
        item: { id: purchaseId, notes: "Committed before abrupt crash" },
      });
      expect(getMutationAttempt("entity.mutate", updateInput)).toBeNull();
      expect(await receiptRowsFor(crashedAttempt.attemptId)).toHaveLength(1);
      expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("rejects HTTP 403 before execution when x-cubby-attempt-actor mismatches the authenticated session user", async () => {
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const otherUserId = testUserId("e1-http-mismatch-session-user");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic Switched Cookie Member",
      email: "synthetic-e1-http-switched@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const httpUserB = createOperationDispatch({
      authenticate: async () => makeBrowserPrincipal(otherUserId),
    }).handleOperationRequest;

    const attemptId = `e1-http-actor-mismatch-${crypto.randomUUID()}`;
    const result = await postEntityMutate(
      httpUserB,
      {
        action: "update",
        entity: "purchase",
        id: purchaseId,
        data: { notes: "Must never execute under user B" },
      },
      attemptId,
      { [ATTEMPT_ACTOR_HEADER]: ctx.actor.userId },
    );

    expect(result.response.status).toBe(403);
    expect(result.json).toMatchObject({
      code: "FORBIDDEN",
      reason: "RUN_OPERATION_ACTOR_MISMATCH",
    });

    const [storedPurchase] = await getDb(ctx.db)
      .select({ notes: purchase.notes })
      .from(purchase)
      .where(eq(purchase.id, purchaseUuid));
    expect(storedPurchase?.notes).toBe("Initial synthetic note");
    expect(await receiptRowsFor(attemptId)).toHaveLength(0);
    expect(await purchaseUpdateAuditRows(purchaseUuid)).toHaveLength(0);
  });

  it("preserves uncertain attempt identity when an external staged-media write commits before output validation fails", async () => {
    const { executeOperation } = await import("./operation.server");
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const actor = ctx.actor;
    const principal = makeBrowserPrincipal(actor.userId);
    const input = {
      action: "update" as const,
      entity: "purchase" as const,
      id: purchaseId,
      data: {
        notes: "Committed before output schema mismatch",
        pendingImageIds: ["IMG-SYNTHETIC1"],
      },
    };
    let domainExecutions = 0;

    const restore = overrideOperationDispatch(
      async (_operation, dispatchInput, transport) => {
        const headers = new Headers(transport.headers);
        const result = await executeOperation({
          operation: "entity.mutate",
          type: "mutation",
          input: dispatchInput,
          inputSchema: z.unknown(),
          outputSchema: z.object({ requiredField: z.string() }),
          request: {
            principal,
            headers,
            signal: transport.signal ?? new AbortController().signal,
          },
          run: async (context) => {
            domainExecutions += 1;
            // Prove the external staged-media session write runs outside an outer tx.
            await getDb(context.db)
              .update(purchase)
              .set({ notes: "Committed before output schema mismatch" })
              .where(eq(purchase.id, purchaseUuid));
            // Deliberately omit `requiredField` to trigger post-commit output validation failure.
            return {} as { requiredField: string };
          },
        });
        return result;
      },
    );

    try {
      const mutate = operationCall<typeof input, { requiredField: string }>({
        operation: "entity.mutate",
        kind: "mutation",
        parse: (result) =>
          z.object({ requiredField: z.string() }).parse(result),
      });

      await expect(
        mutate.call(input, { uncertainAckRetryDelayMs: 0 }),
      ).rejects.toMatchObject({
        data: {
          code: "CONFLICT",
          reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
        },
      });

      // Domain write ran once, never duplicated on automatic replay, and client kept the attempt uncertain.
      expect(domainExecutions).toBe(1);
      const preserved = getMutationAttempt("entity.mutate", input);
      expect(preserved).not.toBeNull();
      expect(preserved?.status).toBe("uncertain");
      const receipts = await receiptRowsFor(preserved!.attemptId);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.state).toBe("started");

      // A manual retry with the same draft reuses the preserved key and stays blocked as uncertain.
      await expect(
        mutate.call(input, { uncertainAckRetryDelayMs: 0 }),
      ).rejects.toMatchObject({
        data: {
          code: "CONFLICT",
          reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
        },
      });
      expect(domainExecutions).toBe(1);
    } finally {
      restore();
    }
  });

  it("preserves uncertain attempt identity when an external staged-media handler throws post-commit during response hydration", async () => {
    const { executeOperation } = await import("./operation.server");
    const { shortcode: purchaseId, uuid: purchaseUuid } =
      await createSyntheticPurchase();
    const actor = ctx.actor;
    const principal = makeBrowserPrincipal(actor.userId);
    const input = {
      recipe: {
        name: "Synthetic Variant",
        pendingImageIds: ["IMG-SYNTHETIC2"],
      },
    };
    let domainExecutions = 0;

    const restore = overrideOperationDispatch(
      async (_operation, dispatchInput, transport) => {
        const headers = new Headers(transport.headers);
        return executeOperation({
          operation: "recipe.saveAsVariant",
          type: "mutation",
          input: dispatchInput,
          inputSchema: z.unknown(),
          outputSchema: z.object({ id: z.string() }),
          request: {
            principal,
            headers,
            signal: transport.signal ?? new AbortController().signal,
          },
          run: async (context) => {
            domainExecutions += 1;
            // Simulate a committed domain write followed by a post-commit response
            // hydration schema failure inside the handler (before returning to executeOperation).
            await getDb(context.db)
              .update(purchase)
              .set({ notes: `Committed variant ${purchaseId}` })
              .where(eq(purchase.id, purchaseUuid));
            z.object({ hydrated: z.string() }).parse({});
            return { id: purchaseId };
          },
        });
      },
    );

    try {
      const saveVariant = operationCall<typeof input, { id: string }>({
        operation: "recipe.saveAsVariant",
        kind: "mutation",
        parse: (result) => z.object({ id: z.string() }).parse(result),
      });

      await expect(
        saveVariant.call(input, { uncertainAckRetryDelayMs: 0 }),
      ).rejects.toMatchObject({
        data: {
          code: "CONFLICT",
          reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
        },
      });

      expect(domainExecutions).toBe(1);
      const preserved = getMutationAttempt("recipe.saveAsVariant", input);
      expect(preserved).not.toBeNull();
      expect(preserved?.status).toBe("uncertain");

      // Manual retry reuses K1 and stays blocked instead of minting K2 and duplicating the write.
      await expect(
        saveVariant.call(input, { uncertainAckRetryDelayMs: 0 }),
      ).rejects.toMatchObject({
        data: {
          code: "CONFLICT",
          reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
        },
      });
      expect(domainExecutions).toBe(1);
    } finally {
      restore();
    }
  });
});
