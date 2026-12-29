import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  createMemoryStorage,
  createMutationAttemptStore,
  resetMutationAttemptStore,
} from "./mutation-attempt";
import { operationCall, overrideOperationDispatch } from "./operation-call";

const operation = "entity.mutate";
const input = { entity: "task", action: "update", data: { title: "Saved" } };

afterEach(() => {
  resetMutationAttemptStore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("mutation recovery", () => {
  beforeEach(() => {
    // Keep storage recovery independent of the host's Web Locks implementation.
    vi.stubGlobal("navigator", {});
  });

  it("keeps an accepted create and gives a later identical create a fresh key after removal fails", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const cleanupError = new Error("Storage removal unavailable");
    vi.spyOn(storage, "removeItem").mockImplementationOnce(() => {
      throw cleanupError;
    });
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const receipts = new Map<string, { id: number }>();
    const restore = overrideOperationDispatch(
      async (_name, _input, transport) => {
        const key = new Headers(transport.headers).get("idempotency-key");
        if (!key) throw new Error("Expected an idempotency key");
        const receipt = receipts.get(key) ?? { id: receipts.size + 1 };
        receipts.set(key, receipt);
        return { ok: true, data: receipt };
      },
    );
    try {
      const mutation = operationCall({ operation, parse: (value) => value });
      const createInput = { ...input, action: "create" };
      await expect(mutation.call(createInput)).resolves.toEqual({ id: 1 });
      expect(storage.length).toBe(1);
      await expect(mutation.call(createInput)).resolves.toEqual({ id: 2 });
      expect(storage.length).toBe(0);
      expect(diagnostic).toHaveBeenCalledWith(expect.any(String), cleanupError);
    } finally {
      restore();
    }
  });

  it("keeps the attempt another tab owns when retrying a deferred removal", async () => {
    const storage = createMemoryStorage();
    const firstStore = createMutationAttemptStore({ storage });
    const secondStore = createMutationAttemptStore({ storage });
    const first = firstStore.begin(operation, input);
    const sibling = secondStore.begin(operation, input);
    expect(sibling.attemptId).toBe(first.attemptId);
    const cleanupError = new Error("Storage removal unavailable");
    vi.spyOn(storage, "removeItem").mockImplementationOnce(() => {
      throw cleanupError;
    });

    await expect(first.confirm()).rejects.toBe(cleanupError);
    await sibling.confirm();
    const replacement = secondStore.begin(operation, input);
    const resumed = firstStore.begin(operation, input);
    expect(replacement.attemptId).not.toBe(first.attemptId);
    expect(resumed.attemptId).toBe(replacement.attemptId);
    expect(resumed.reused).toBe(true);
  });

  it("keeps fallback uncertainty visible when the primary tier still reads the older copy", async () => {
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("sessionStorage", session);
    const firstStore = createMutationAttemptStore({ now: () => 100 });
    const secondStore = createMutationAttemptStore({ now: () => 100 });
    const first = firstStore.begin(operation, input);
    const writeLocal = vi.spyOn(local, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });

    const second = secondStore.begin(operation, input);
    expect(second.attemptId).toBe(first.attemptId);
    expect(session.length).toBe(1);
    expect(firstStore.get(operation, input)).toMatchObject({
      status: "uncertain",
      dispatchCount: 2,
    });

    await first.clear();
    expect(secondStore.get(operation, input)).toMatchObject({
      attemptId: second.attemptId,
      status: "uncertain",
      dispatchCount: 2,
    });
    writeLocal.mockRestore();
    await second.noteRetry();
    expect(local.getItem(local.key(0)!)).toContain('"dispatchCount":3');
    await second.confirm();
    expect(local.length).toBe(0);
    expect(session.length).toBe(0);
  });

  it("derives transitions from the live record when an older handle pauses or retries", async () => {
    const storage = createMemoryStorage();
    const firstStore = createMutationAttemptStore({ storage });
    const secondStore = createMutationAttemptStore({ storage });
    const first = firstStore.begin(operation, input);
    const second = secondStore.begin(operation, input);

    await first.pauseForRetry();
    expect(secondStore.get(operation, input)).toMatchObject({
      status: "uncertain",
      dispatchCount: 2,
    });

    await second.noteRetry();
    await first.noteRetry();
    expect(firstStore.get(operation, input)).toMatchObject({
      status: "uncertain",
      dispatchCount: 4,
    });
    await second.confirm();
    await first.markUncertain();
    expect(firstStore.get(operation, input)).toBeNull();
  });

  it.each([
    { transition: "initial confirmation", replay: false, rejectedRequest: 2 },
    { transition: "replay confirmation", replay: true, rejectedRequest: 4 },
    { transition: "pause for replay", replay: true, rejectedRequest: 2 },
    { transition: "record replay", replay: true, rejectedRequest: 3 },
  ])(
    "returns the accepted response when the $transition lock request fails",
    async ({ replay, rejectedRequest }) => {
      const storage = createMemoryStorage();
      const cleanupError = new Error("Web Lock unavailable");
      const diagnostic = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      let requests = 0;
      vi.stubGlobal("localStorage", storage);
      vi.stubGlobal("navigator", {
        locks: {
          async request<T>(_name: string, callback: () => T): Promise<T> {
            if (++requests === rejectedRequest) throw cleanupError;
            return callback();
          },
        },
      });
      const keys: (string | null)[] = [];
      const receipt = { saved: true };
      const restore = overrideOperationDispatch(
        async (_name, _input, transport) => {
          keys.push(new Headers(transport.headers).get("idempotency-key"));
          if (replay && keys.length === 1)
            throw new TypeError("Failed to fetch");
          return { ok: true, data: receipt };
        },
      );
      try {
        const mutation = operationCall({ operation, parse: (value) => value });
        await expect(
          mutation.call(input, { uncertainAckRetryDelayMs: 0 }),
        ).resolves.toBe(receipt);
        expect(keys).toHaveLength(replay ? 2 : 1);
        expect(keys[0]).toBeTruthy();
        expect(new Set(keys).size).toBe(1);
        expect(diagnostic).toHaveBeenCalledWith(
          expect.any(String),
          cleanupError,
        );

        await expect(mutation.call(input)).resolves.toBe(receipt);
        expect(keys.at(-1)).not.toBe(keys[0]);
        expect(storage.length).toBe(0);
      } finally {
        restore();
      }
    },
  );
});
