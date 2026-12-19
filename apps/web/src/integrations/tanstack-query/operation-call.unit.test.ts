import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { OperationError } from "~/lib/operation-error";
import type { OperationResult } from "~/lib/operation-result";
import { reset, setPaused, snapshot } from "~/lib/perf/perf-store";

import { dispatchBrowserOperation } from "./browser-operation-transport";
import {
  createMemoryStorage,
  getMutationAttempt,
  resetMutationAttemptStore,
  setMutationAttemptActorScope,
} from "./mutation-attempt";
import {
  beginOperationCall,
  overrideOperationDispatch,
  operationCall,
} from "./operation-call";

let restore = () => {};
beforeEach(() => {
  // The store records only for the perf overlay; these cases read it.
  setPaused(false);
  reset();
  resetMutationAttemptStore();
});
afterEach(() => {
  restore();
  restore = () => {};
  resetMutationAttemptStore();
  vi.unstubAllGlobals();
});

const ok = <T>(data: T): OperationResult<T> => ({ ok: true, data });

describe("operation call", () => {
  it("preserves member freshness for reads and abandoned household writes", () => {
    const document = { cookie: "cubby.last_write=synthetic-signed-marker" };
    vi.stubGlobal("document", document);
    vi.stubGlobal("location", { protocol: "https:" });
    try {
      const read = beginOperationCall({
        operation: "entity.detail",
        kind: "query",
        input: undefined,
      });
      expect(document.cookie).toBe("cubby.last_write=synthetic-signed-marker");
      read.finish({ error: new Error("abandoned") }, true);
      expect(document.cookie).toBe("cubby.last_write=synthetic-signed-marker");

      const write = beginOperationCall({
        operation: "fieldAuthority.apply",
        kind: "mutation",
        input: {},
      });
      expect(document.cookie).toMatch(/^cubby\.last_write=pending;/u);
      document.cookie = "cubby.last_write=synthetic-signed-marker";
      write.finish({ error: new Error("abandoned") }, true);
      expect(document.cookie).toMatch(/^cubby\.last_write=pending;/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("dispatches through the shared seam and observes the bound entity", async () => {
    const dispatch = vi.fn(async () => ok({ items: ["one"] }));
    restore = overrideOperationDispatch(dispatch);
    const operation = operationCall<{ entity: string }, { items: string[] }>({
      operation: "entity.list",
      parse: (result) => z.object({ items: z.array(z.string()) }).parse(result),
    });

    await expect(
      operation.forEntity("product").call({ entity: "product" }),
    ).resolves.toEqual({ items: ["one"] });
    expect(dispatch).toHaveBeenCalledWith(
      "entity.list",
      { entity: "product" },
      expect.objectContaining({ headers: expect.anything() }),
    );
    expect(snapshot().queries["start:entity.list"]).toMatchObject({
      operation: "entity.list",
      transport: "start",
      fetches: 1,
    });
  });

  it("raises the bound error type for a refused operation", async () => {
    class DetailError extends OperationError {}
    restore = overrideOperationDispatch(async () => ({
      ok: false,
      error: {
        code: "NOT_FOUND",
        message: "Product not found",
        requestId: "ray-operation-test",
      },
    }));
    const operation = operationCall<null, null>({
      operation: "entity.detail",
      parse: () => null,
      createError: (error) => new DetailError(error),
    });

    // oxlint-disable-next-line eslint/no-useless-call -- `call` is the operation's own method, not Function#call
    await expect(operation.call(null)).rejects.toMatchObject({
      name: "OperationError",
      requestId: "ray-operation-test",
    });
  });

  it("keeps request ids on their own out-of-order failures", async () => {
    const requestSchema = z.object({ id: z.string(), delay: z.number() });
    restore = overrideOperationDispatch((_operation, input) => {
      const { id, delay } = requestSchema.parse(input);
      return new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              ok: false,
              error: { code: "NOT_FOUND", message: "Missing", requestId: id },
            }),
          delay,
        ),
      );
    });
    const operation = operationCall<{ id: string; delay: number }, null>({
      operation: "entity.detail",
      parse: () => null,
    });

    const [slow, fast] = await Promise.allSettled([
      operation.call({ id: "request-slow", delay: 10 }),
      operation.call({ id: "request-fast", delay: 0 }),
    ]);

    expect(slow).toMatchObject({
      status: "rejected",
      reason: { requestId: "request-slow" },
    });
    expect(fast).toMatchObject({
      status: "rejected",
      reason: { requestId: "request-fast" },
    });
  });

  it("persists an attempt before mutation dispatch, clears on success, and mints a new key for a second intentional submit", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const seenKeys: (string | null)[] = [];
    const seenPersistedDuringDispatch: (string | undefined)[] = [];
    const payload = {
      action: "update",
      entity: "purchase",
      id: "PRC-1001",
      data: { notes: "First save" },
    };

    restore = overrideOperationDispatch(async (_op, input, transport) => {
      const key = new Headers(transport.headers).get("idempotency-key");
      seenKeys.push(key);
      seenPersistedDuringDispatch.push(
        getMutationAttempt("entity.mutate", input)?.attemptId,
      );
      return ok({ saved: true });
    });

    const mutation = operationCall<typeof payload, { saved: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ saved: z.boolean() }).parse(result),
    });

    await expect(mutation.call(payload)).resolves.toEqual({ saved: true });
    expect(seenKeys[0]).toBeTruthy();
    expect(seenPersistedDuringDispatch[0]).toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", payload)).toBeNull();

    // A second intentional submit after confirmed success mints a brand-new attemptId.
    await expect(mutation.call(payload)).resolves.toEqual({ saved: true });
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[1]).toBeTruthy();
    expect(seenKeys[1]).not.toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", payload)).toBeNull();
  });

  it("automatically replays once with the same Idempotency-Key on uncertain ack and clears on replay success", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const seenKeys: (string | null)[] = [];
    let calls = 0;
    const payload = {
      action: "update",
      entity: "purchase",
      id: "PRC-2002",
      data: { notes: "Lost ack save" },
    };

    restore = overrideOperationDispatch(async (_op, _input, transport) => {
      calls += 1;
      seenKeys.push(new Headers(transport.headers).get("idempotency-key"));
      if (calls === 1) {
        throw new OperationError({
          code: "NETWORK_ERROR",
          message: "Failed to fetch",
        });
      }
      return ok({ replayed: true });
    });

    const mutation = operationCall<typeof payload, { replayed: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ replayed: z.boolean() }).parse(result),
    });

    await expect(
      mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
    ).resolves.toEqual({ replayed: true });
    expect(calls).toBe(2);
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", payload)).toBeNull();
  });

  it("keeps attempt persisted as uncertain when replay stays uncertain, reuses key on manual retry, and mints new key on edit", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const seenKeys: (string | null)[] = [];
    let mode: "fail-uncertain" | "succeed" = "fail-uncertain";
    const draftA = {
      action: "update",
      entity: "purchase",
      id: "PRC-3003",
      data: { notes: "Draft A" },
    };
    const draftB = {
      action: "update",
      entity: "purchase",
      id: "PRC-3003",
      data: { notes: "Draft B" },
    };

    restore = overrideOperationDispatch(async (_op, _input, transport) => {
      seenKeys.push(new Headers(transport.headers).get("idempotency-key"));
      if (mode === "fail-uncertain") {
        return {
          ok: false,
          error: {
            code: "CONFLICT",
            reason: "RUN_OPERATION_OUTCOME_UNCERTAIN",
            message: "Read back the first operation before retrying.",
          },
        };
      }
      return ok({ saved: true });
    });

    const mutation = operationCall<typeof draftA, { saved: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ saved: z.boolean() }).parse(result),
    });

    await expect(
      mutation.call(draftA, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toMatchObject({
      data: { reason: "RUN_OPERATION_OUTCOME_UNCERTAIN" },
    });
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", draftA)).toMatchObject({
      attemptId: seenKeys[0],
      status: "uncertain",
    });

    // Editing the draft mints a brand-new attemptId without touching draftA's persisted key.
    mode = "succeed";
    await expect(
      mutation.call(draftB, { uncertainAckRetryDelayMs: 0 }),
    ).resolves.toEqual({ saved: true });
    expect(seenKeys[2]).toBeTruthy();
    expect(seenKeys[2]).not.toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", draftA)?.attemptId).toBe(
      seenKeys[0],
    );

    // Retrying the original draftA reuses the persisted attemptId and clears on success.
    await expect(
      mutation.call(draftA, { uncertainAckRetryDelayMs: 0 }),
    ).resolves.toEqual({ saved: true });
    expect(seenKeys[3]).toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", draftA)).toBeNull();
  });

  it("clears persisted attempt and never auto-retries on deterministic refusals", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const payload = {
      action: "update",
      entity: "purchase",
      id: "PRC-4004",
      data: { notes: "Bad input" },
    };

    for (const error of [
      { code: "BAD_REQUEST", reason: "INVALID_INPUT", message: "Bad input" },
      { code: "NOT_FOUND", message: "Missing" },
      { code: "FORBIDDEN", message: "Forbidden" },
      { code: "UNAUTHORIZED", message: "Unauthorized" },
      {
        code: "CONFLICT",
        reason: "RUN_OPERATION_REPLAY_CONFLICT",
        message: "Payload mismatch",
      },
    ]) {
      const dispatch = vi.fn(async () => ({ ok: false as const, error }));
      restore = overrideOperationDispatch(dispatch);

      const mutation = operationCall<typeof payload, { saved: boolean }>({
        operation: "entity.mutate",
        kind: "mutation",
        parse: (result) => z.object({ saved: z.boolean() }).parse(result),
      });

      await expect(
        mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
      ).rejects.toMatchObject({
        data: { code: error.code },
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(getMutationAttempt("entity.mutate", payload)).toBeNull();
    }
  });

  it("never auto-retries on AbortError cancellation", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const dispatch = vi.fn(async () => {
      throw new DOMException("User aborted", "AbortError");
    });
    restore = overrideOperationDispatch(dispatch);

    const mutation = operationCall<{ id: string }, { ok: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });

    await expect(
      mutation.call({ id: "PRC-5005" }, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("respects explicit idempotencyKey, retryUncertainAck: false, and skips queries and dryRun mutations", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const seenHeaders: (string | null)[] = [];
    restore = overrideOperationDispatch(async (_op, _input, transport) => {
      seenHeaders.push(new Headers(transport.headers).get("idempotency-key"));
      return ok({ ok: true });
    });

    const query = operationCall<{ id: string }, { ok: boolean }>({
      operation: "entity.detail",
      kind: "query",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });
    await query.call({ id: "PRC-1" });
    expect(seenHeaders[0]).toBeNull();

    const mutation = operationCall<
      { dryRun?: boolean; id?: string },
      { ok: boolean }
    >({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });
    await mutation.call({ dryRun: true, id: "PRC-1" });
    expect(seenHeaders[1]).toBeNull();
    expect(storage.length).toBe(0);

    await mutation.call({ id: "PRC-1" }, { idempotencyKey: "explicit-key-1" });
    expect(seenHeaders[2]).toBe("explicit-key-1");
    expect(storage.length).toBe(0);

    const failDispatch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    restore = overrideOperationDispatch(failDispatch);
    await expect(
      mutation.call(
        { id: "PRC-2" },
        { retryUncertainAck: false, uncertainAckRetryDelayMs: 0 },
      ),
    ).rejects.toBeInstanceOf(TypeError);
    expect(failDispatch).toHaveBeenCalledTimes(1);
    expect(getMutationAttempt("entity.mutate", { id: "PRC-2" })?.status).toBe(
      "uncertain",
    );
  });

  it("reuses the same Idempotency-Key for concurrent identical double-submits", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const seenKeys: (string | null)[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    restore = overrideOperationDispatch(async (_op, _input, transport) => {
      seenKeys.push(new Headers(transport.headers).get("idempotency-key"));
      await gate;
      return ok({ ok: true });
    });

    const mutation = operationCall<{ id: string }, { ok: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });

    const first = mutation.call({ id: "PRC-DOUBLE" });
    const second = mutation.call({ id: "PRC-DOUBLE" });
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(
      getMutationAttempt("entity.mutate", { id: "PRC-DOUBLE" }),
    ).toBeNull();
  });

  it("never persists attempt identity or auto-replays operations excluded from server session receipts (coaching.* and health.*)", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    for (const op of ["coaching.saveProgram", "health.ingest"] as const) {
      const seenHeaders: (string | null)[] = [];
      const dispatch = vi.fn(async (_op, _input, transport) => {
        seenHeaders.push(new Headers(transport.headers).get("idempotency-key"));
        throw new OperationError({
          code: "NETWORK_ERROR",
          message: "Failed to fetch",
        });
      });
      restore = overrideOperationDispatch(dispatch);

      const mutation = operationCall<{ sample: string }, { ok: boolean }>({
        operation: op,
        kind: "mutation",
        parse: (result) => z.object({ ok: z.boolean() }).parse(result),
      });

      await expect(
        mutation.call({ sample: "one" }, { uncertainAckRetryDelayMs: 0 }),
      ).rejects.toMatchObject({ data: { code: "NETWORK_ERROR" } });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(seenHeaders).toEqual([null]);
      expect(storage.length).toBe(0);
    }
  });

  it("retains an already-uncertain attemptId across 401/403/426/500 replay refusals for post-reauth retry", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const payload = {
      action: "create",
      entity: "task",
      data: { title: "Reauth safe create" },
    };
    const seenKeys: (string | null)[] = [];
    let step = 0;

    restore = overrideOperationDispatch(async (_op, _input, transport) => {
      step += 1;
      seenKeys.push(new Headers(transport.headers).get("idempotency-key"));
      if (step === 1) {
        // First call loses ack after commit.
        throw new OperationError({
          code: "NETWORK_ERROR",
          message: "Failed to fetch",
        });
      }
      if (step === 2) {
        // Automatic replay hits 401 because session expired mid-flight.
        return {
          ok: false,
          error: { code: "UNAUTHORIZED", message: "Please sign in" },
        };
      }
      if (step === 3) {
        // Premature manual retry before re-auth finishes hits 401 again.
        return {
          ok: false,
          error: { code: "UNAUTHORIZED", message: "Still signed out" },
        };
      }
      // Post-reauth retry succeeds and replays the original receipt.
      return ok({ id: "TSK-1" });
    });

    const mutation = operationCall<typeof payload, { id: string }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ id: z.string() }).parse(result),
    });

    await expect(
      mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    expect(step).toBe(2);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", payload)).toMatchObject({
      attemptId: seenKeys[0],
      status: "uncertain",
    });

    // Premature retry while still signed out must keep the same uncertain attemptId.
    await expect(
      mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });
    expect(step).toBe(3);
    expect(seenKeys[2]).toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", payload)).toMatchObject({
      attemptId: seenKeys[0],
      status: "uncertain",
    });

    // Post-reauth retry reuses the exact same attemptId and clears on ok: true.
    await expect(
      mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
    ).resolves.toEqual({ id: "TSK-1" });
    expect(seenKeys[3]).toBe(seenKeys[0]);
    expect(getMutationAttempt("entity.mutate", payload)).toBeNull();
  });

  it("snapshots nested mutable input once so initial dispatch and automatic replay send byte-identical bodies", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const mutablePayload = {
      action: "update",
      entity: "purchase",
      id: "PRC-MUT",
      data: { notes: "original-value" },
    };
    const seenBodies: string[] = [];
    const seenKeys: (string | null)[] = [];
    let calls = 0;

    restore = overrideOperationDispatch(async (_op, input, transport) => {
      calls += 1;
      seenKeys.push(new Headers(transport.headers).get("idempotency-key"));
      seenBodies.push(JSON.stringify(input));
      if (calls === 1) {
        // Caller mutates the original nested draft object while request 1 is in flight.
        mutablePayload.data.notes = "mutated-mid-flight";
        throw new OperationError({
          code: "NETWORK_ERROR",
          message: "Failed to fetch",
        });
      }
      return ok({ ok: true });
    });

    const mutation = operationCall<typeof mutablePayload, { ok: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });

    await expect(
      mutation.call(mutablePayload, { uncertainAckRetryDelayMs: 0 }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toBe(2);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(seenBodies[0]).toBe(seenBodies[1]);
    expect(seenBodies[1]).toContain("original-value");
    expect(seenBodies[1]).not.toContain("mutated-mid-flight");
  });

  it("dispatches once without retry on plain-text HTTP 403, unsignalled wrapped AbortError, and non-network TypeError", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const mutation = operationCall<{ id: string }, { ok: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });

    const plainText403 = new OperationError({
      code: "INVALID_TRANSPORT_RESPONSE",
      message:
        "entity.mutate returned an invalid response (HTTP 403): Access denied",
      diagnostics: {
        origin: "server",
        operation: "entity.mutate",
        stage: "output",
        causes: [{ name: "SyntaxError", message: "Unexpected token A" }],
        http: {
          url: "/api/operations/entity.mutate",
          status: 403,
          elapsedMs: 10,
        },
      },
    });
    const dispatch403 = vi.fn(async () => {
      throw plainText403;
    });
    restore = overrideOperationDispatch(dispatch403);
    await expect(
      mutation.call({ id: "PRC-403" }, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toBe(plainText403);
    expect(dispatch403).toHaveBeenCalledTimes(1);
    expect(getMutationAttempt("entity.mutate", { id: "PRC-403" })).toBeNull();

    const wrappedAbort = new OperationError(
      { code: "NETWORK_ERROR", message: "The operation was aborted." },
      { cause: new DOMException("The operation was aborted.", "AbortError") },
    );
    const dispatchAbort = vi.fn(async () => {
      throw wrappedAbort;
    });
    restore = overrideOperationDispatch(dispatchAbort);
    await expect(
      mutation.call({ id: "PRC-ABORT" }, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toBe(wrappedAbort);
    expect(dispatchAbort).toHaveBeenCalledTimes(1);

    const bugTypeError = new TypeError(
      "Cannot read properties of undefined (reading 'headers')",
    );
    const dispatchTypeError = vi.fn(async () => {
      throw bugTypeError;
    });
    restore = overrideOperationDispatch(dispatchTypeError);
    await expect(
      mutation.call({ id: "PRC-TYPE" }, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toBe(bugTypeError);
    expect(dispatchTypeError).toHaveBeenCalledTimes(1);
    expect(getMutationAttempt("entity.mutate", { id: "PRC-TYPE" })).toBeNull();
  });

  it("aborts automatic replay and preserves user A's uncertain attempt if the active actor changes mid-flight", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("localStorage", storage);
    setMutationAttemptActorScope("user-alpha");

    const seenActorHeaders: (string | null)[] = [];
    const seenKeys: (string | null)[] = [];
    const payload = {
      action: "create",
      entity: "task",
      data: { title: "Actor bound save" },
    };

    const dispatch = vi.fn(async (_op, _input, transport) => {
      const headers = new Headers(transport.headers);
      seenActorHeaders.push(headers.get("x-cubby-attempt-actor"));
      seenKeys.push(headers.get("idempotency-key"));
      // Active browser actor switches from user-alpha to user-beta before replay runs.
      setMutationAttemptActorScope("user-beta");
      throw new OperationError({
        code: "NETWORK_ERROR",
        message: "Failed to fetch",
      });
    });
    restore = overrideOperationDispatch(dispatch);

    const mutation = operationCall<typeof payload, { id: string }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ id: z.string() }).parse(result),
    });

    await expect(
      mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toMatchObject({ data: { code: "NETWORK_ERROR" } });
    // Auto-replay MUST NOT fire under user-beta.
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(seenActorHeaders).toEqual(["user-alpha"]);
    expect(seenKeys[0]).toBeTruthy();

    // User B does not see User A's attempt; User A's attempt stays persisted as uncertain.
    expect(getMutationAttempt("entity.mutate", payload)).toBeNull();
    setMutationAttemptActorScope("user-alpha");
    expect(getMutationAttempt("entity.mutate", payload)).toMatchObject({
      attemptId: seenKeys[0],
      status: "uncertain",
    });
  });

  it("dispatches once without retry when real browser transport fetch throws a non-network TypeError", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const fetchMock = vi.fn(async () => {
      throw new TypeError("Invalid header name");
    });
    vi.stubGlobal("fetch", fetchMock);
    restore = overrideOperationDispatch(dispatchBrowserOperation);

    const mutation = operationCall<{ id: string }, { ok: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });

    await expect(
      mutation.call({ id: "PRC-HDR-BUG" }, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toMatchObject({
      name: "OperationError",
      data: { code: "TRANSPORT_INPUT_ERROR" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      getMutationAttempt("entity.mutate", { id: "PRC-HDR-BUG" }),
    ).toBeNull();

    // Contrast: genuine network TypeError with ECONNRESET cause IS retried once.
    let netCalls = 0;
    const netFetchMock = vi.fn(async () => {
      netCalls += 1;
      if (netCalls === 1) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("socket reset"), {
            code: "ECONNRESET",
          }),
        });
      }
      return Response.json({ ok: true, data: { ok: true } });
    });
    vi.stubGlobal("fetch", netFetchMock);

    await expect(
      mutation.call({ id: "PRC-NET-RESET" }, { uncertainAckRetryDelayMs: 0 }),
    ).resolves.toEqual({ ok: true });
    expect(netFetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects with RUN_OPERATION_ACTOR_MISMATCH and zero dispatch if the actor changes while queued on Web Locks", async () => {
    const storage = createMemoryStorage();
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const mockLocks = {
      async request<T>(
        _name: string,
        callback: () => Promise<T> | T,
      ): Promise<T> {
        await lockGate;
        return await callback();
      },
    };
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("navigator", { locks: mockLocks });
    setMutationAttemptActorScope("user-alpha");

    const dispatch = vi.fn(async () => ok({ ok: true }));
    restore = overrideOperationDispatch(dispatch);

    const payload = {
      action: "create",
      entity: "task",
      data: { title: "Queued during user switch" },
    };
    const mutation = operationCall<typeof payload, { ok: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });

    const pendingCall = mutation.call(payload, { uncertainAckRetryDelayMs: 0 });
    // Actor switches from user-alpha to user-beta while acquire() is queued on the lock.
    setMutationAttemptActorScope("user-beta");
    releaseLock();

    await expect(pendingCall).rejects.toMatchObject({
      name: "OperationError",
      data: {
        code: "FORBIDDEN",
        reason: "RUN_OPERATION_ACTOR_MISMATCH",
      },
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(storage.length).toBe(0);
  });

  it("preserves shared attemptId when one concurrent submission loses both acks and its sibling receives 401", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const payload = {
      action: "create",
      entity: "task",
      data: { title: "Concurrent uncertainty" },
    };
    const seenKeys: (string | null)[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let dispatchCount = 0;

    restore = overrideOperationDispatch(async (_op, _input, transport) => {
      dispatchCount += 1;
      const callIndex = dispatchCount;
      seenKeys.push(new Headers(transport.headers).get("idempotency-key"));
      if (callIndex === 1) {
        // Handle #1 waits until Handle #2 finishes failing uncertainly, then receives 401.
        await firstGate;
        return {
          ok: false,
          error: { code: "UNAUTHORIZED", message: "Session expired" },
        };
      }
      if (callIndex === 2 || callIndex === 3) {
        // Handle #2's initial dispatch and its automatic replay both lose acks.
        throw new OperationError({
          code: "NETWORK_ERROR",
          message: "Failed to fetch",
        });
      }
      // Post-reauth manual retry succeeds.
      return ok({ id: "TSK-SHARED" });
    });

    const mutation = operationCall<typeof payload, { id: string }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ id: z.string() }).parse(result),
    });

    const handle1 = mutation.call(payload, { uncertainAckRetryDelayMs: 0 });
    // Let handle1 persist attemptId K and enter dispatch #1 before starting handle2.
    await vi.waitFor(() => expect(dispatchCount).toBe(1));

    const handle2 = mutation.call(payload, { uncertainAckRetryDelayMs: 0 });
    await expect(handle2).rejects.toMatchObject({
      data: { code: "NETWORK_ERROR" },
    });
    expect(dispatchCount).toBe(3);

    // Now handle1 returns 401 — MUST NOT clear K because handle2 marked K uncertain.
    releaseFirst();
    await expect(handle1).rejects.toMatchObject({
      data: { code: "UNAUTHORIZED" },
    });

    const originalKey = seenKeys[0];
    expect(originalKey).toBeTruthy();
    expect(seenKeys[1]).toBe(originalKey);
    expect(seenKeys[2]).toBe(originalKey);
    expect(getMutationAttempt("entity.mutate", payload)).toMatchObject({
      attemptId: originalKey,
      status: "uncertain",
    });

    // Subsequent manual retry still reuses K and clears on ok: true.
    await expect(
      mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
    ).resolves.toEqual({ id: "TSK-SHARED" });
    expect(seenKeys[3]).toBe(originalKey);
    expect(getMutationAttempt("entity.mutate", payload)).toBeNull();
  });

  it("keeps shared attemptId intact when sibling #1 receives 401 first while sibling #2 is still in flight and later loses its ack", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);

    const payload = {
      action: "create",
      entity: "task",
      data: { title: "401-before-uncertain" },
    };
    const seenKeys: (string | null)[] = [];
    let markSecondEntered!: () => void;
    const secondEntered = new Promise<void>((resolve) => {
      markSecondEntered = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let dispatchCount = 0;

    restore = overrideOperationDispatch(async (_op, _input, transport) => {
      dispatchCount += 1;
      const callIndex = dispatchCount;
      seenKeys.push(new Headers(transport.headers).get("idempotency-key"));
      if (callIndex === 1) {
        // Wait until sibling #2 is also acquired & in flight, then fail with 401 FIRST.
        await secondEntered;
        return {
          ok: false,
          error: { code: "UNAUTHORIZED", message: "Session expired" },
        };
      }
      if (callIndex === 2) {
        markSecondEntered();
        // Sibling #2 stays in flight while #1 settles 401, then loses its ack.
        await secondGate;
        throw new OperationError({
          code: "NETWORK_ERROR",
          message: "Failed to fetch",
        });
      }
      if (callIndex === 3) {
        // Sibling #2's automatic replay also loses its ack.
        throw new OperationError({
          code: "NETWORK_ERROR",
          message: "Failed to fetch",
        });
      }
      // Subsequent manual retry succeeds.
      return ok({ id: "TSK-ORDER" });
    });

    const mutation = operationCall<typeof payload, { id: string }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ id: z.string() }).parse(result),
    });

    const handle1 = mutation.call(payload, { uncertainAckRetryDelayMs: 0 });
    await vi.waitFor(() => expect(dispatchCount).toBe(1));
    const handle2 = mutation.call(payload, { uncertainAckRetryDelayMs: 0 });

    // Handle #1 fails with 401 FIRST while handle #2 is still in flight -> must NOT delete K1.
    await expect(handle1).rejects.toMatchObject({
      data: { code: "UNAUTHORIZED" },
    });
    const key1 = seenKeys[0];
    expect(key1).toBeTruthy();
    expect(seenKeys[1]).toBe(key1);
    expect(getMutationAttempt("entity.mutate", payload)?.attemptId).toBe(key1);

    // Now handle #2 loses its ack and marks K1 uncertain.
    releaseSecond();
    await expect(handle2).rejects.toMatchObject({
      data: { code: "NETWORK_ERROR" },
    });
    expect(getMutationAttempt("entity.mutate", payload)).toMatchObject({
      attemptId: key1,
      status: "uncertain",
    });

    // Subsequent manual retry still reuses K1 and clears on ok: true.
    await expect(
      mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
    ).resolves.toEqual({ id: "TSK-ORDER" });
    expect(seenKeys[3]).toBe(key1);
    expect(getMutationAttempt("entity.mutate", payload)).toBeNull();
  });

  it("aborts automatic replay with zero replay dispatch if the actor switches while queued on noteRetry()'s Web Lock", async () => {
    const storage = createMemoryStorage();
    let lockCallCount = 0;
    const mockLocks = {
      async request<T>(
        _name: string,
        callback: () => Promise<T> | T,
      ): Promise<T> {
        lockCallCount += 1;
        // Lock call #1 = acquire, #2 = pauseForRetry, #3 = noteRetry -> switch actor while queued.
        if (lockCallCount === 3) {
          setMutationAttemptActorScope("user-beta");
        }
        return await callback();
      },
    };
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("navigator", { locks: mockLocks });
    setMutationAttemptActorScope("user-alpha");

    const dispatch = vi.fn(async () => {
      throw new OperationError({
        code: "NETWORK_ERROR",
        message: "Failed to fetch",
      });
    });
    restore = overrideOperationDispatch(dispatch);

    const payload = {
      action: "create",
      entity: "task",
      data: { title: "Switch during noteRetry lock" },
    };
    const mutation = operationCall<typeof payload, { ok: boolean }>({
      operation: "entity.mutate",
      kind: "mutation",
      parse: (result) => z.object({ ok: z.boolean() }).parse(result),
    });

    await expect(
      mutation.call(payload, { uncertainAckRetryDelayMs: 0 }),
    ).rejects.toMatchObject({ data: { code: "NETWORK_ERROR" } });
    // Only the initial dispatch ran; replay was aborted immediately after noteRetry() saw actor switch.
    expect(dispatch).toHaveBeenCalledTimes(1);
    setMutationAttemptActorScope("user-alpha");
    expect(getMutationAttempt("entity.mutate", payload)?.status).toBe(
      "uncertain",
    );
  });
});
