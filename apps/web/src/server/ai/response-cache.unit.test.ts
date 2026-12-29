import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import * as cfEnv from "~/server/cf-env";
import {
  withWorkContext,
  WorkDeferredError,
} from "~/server/errors/work-errors";

import {
  AI_RESPONSE_CACHE_R2_PREFIX,
  AiResponseCacheBatch,
  aiResponseCacheKey,
  parseR2CachePointer,
  R2_OFFLOAD_THRESHOLD_BYTES,
  withAiResponseCache,
} from "./response-cache";

const input = (name: string) => ({
  feature: "test",
  model: "test",
  promptVersion: "1",
  input: {
    state: name,
    questions: {
      selection: {
        type: "choice" as const,
        instructions: "Choose one.",
        criteria: { c0: "one", c1: "two" },
      },
    },
  },
});
const validate = z.object({ choice: z.string() }).parse;

describe("AI response cache", () => {
  // Cold-cache request growth consumes an instance budget even with bounded decisions.
  it("uses one claim and one publication for a cold synthetic decision", async () => {
    const calls: string[] = [];
    const namespace = fromPartial<
      NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
    >({
      getByName: () =>
        fromPartial({
          readOrClaim: async () => {
            calls.push("claim");
            return { kind: "claimed", token: "synthetic-lease" };
          },
          publish: async () => {
            calls.push("publish");
            return true;
          },
          renew: async () => {
            calls.push("renew");
            return true;
          },
        }),
    });
    const mock = vi
      .spyOn(cfEnv, "getAiResponseCacheNamespace")
      .mockReturnValue(namespace);
    try {
      await withAiResponseCache({
        enabled: true,
        keyInput: input("synthetic-cold-transport"),
        validate,
        compute: async () => {
          calls.push("gateway");
          return { choice: "one" };
        },
      });
      expect(calls).toEqual(["claim", "gateway", "publish"]);
    } finally {
      mock.mockRestore();
    }
  });

  // An entry this code rejects is replaced through the claim protocol, so
  // concurrent readers wait for the replacement instead of racing deletes.
  it("replaces an invalid entry through one forced claim", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ kind: "hit", value: "{}" })
      .mockResolvedValue({ kind: "claimed", token: "synthetic-claim" });
    const publish = vi.fn(async () => true);
    const namespace = fromPartial<
      NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
    >({
      getByName: () => fromPartial({ readOrClaim: read, publish }),
    });
    const mock = vi
      .spyOn(cfEnv, "getAiResponseCacheNamespace")
      .mockReturnValue(namespace);
    const compute = vi.fn(async () => ({ choice: "one" }));
    try {
      expect(
        await withAiResponseCache({
          enabled: true,
          keyInput: input("synthetic-invalid-entry"),
          validate,
          compute,
        }),
      ).toEqual({ choice: "one" });
      expect(read.mock.calls.map(([, force]) => force)).toEqual([false, true]);
      expect(compute).toHaveBeenCalledOnce();
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      mock.mockRestore();
    }
  });

  // Regression: an unreachable cache fell through to an uncached paid call.
  it("never places an uncached provider call when the cache is unreachable", async () => {
    const outage = new Error("synthetic cache outage");
    const namespace = fromPartial<
      NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
    >({
      getByName: () =>
        fromPartial({ readOrClaim: vi.fn().mockRejectedValue(outage) }),
    });
    const mock = vi
      .spyOn(cfEnv, "getAiResponseCacheNamespace")
      .mockReturnValue(namespace);
    const compute = vi.fn();
    const run = () =>
      withAiResponseCache({
        enabled: true,
        keyInput: input("synthetic-cache-outage"),
        validate,
        compute,
      });
    try {
      await expect(run()).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof WorkDeferredError && error.cause === outage,
      );
      expect(compute).not.toHaveBeenCalled();
    } finally {
      mock.mockRestore();
    }
  });

  // Regression: an interactive wait that outlived its deadline paid for an
  // uncached duplicate of the in-flight answer.
  it("fails an interactive wait at its deadline without an uncached call", async () => {
    vi.useFakeTimers();
    const read = vi.fn(() => ({ kind: "busy" }));
    const namespace = fromPartial<
      NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
    >({
      getByName: () => fromPartial({ readOrClaim: read }),
    });
    const mock = vi
      .spyOn(cfEnv, "getAiResponseCacheNamespace")
      .mockReturnValue(namespace);
    const compute = vi.fn();
    try {
      const result = withAiResponseCache({
        enabled: true,
        keyInput: input("synthetic-busy-deadline"),
        validate,
        compute,
      });
      // Observed below; this only keeps the pending rejection handled.
      result.catch(() => undefined);
      // WebCrypto hashing finishes on the real event loop before the wait starts.
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      await expect(result).rejects.toThrow("still computing");
      expect(compute).not.toHaveBeenCalled();
    } finally {
      mock.mockRestore();
      vi.useRealTimers();
    }
  });

  // A contended cache lease defers a job page instead of polling inside it.
  it.each(["single", "batch"])(
    "defers a %s job page on its first contended cache lookup",
    async (scope) => {
      const read = vi
        .fn()
        .mockReturnValueOnce({ kind: "busy" })
        .mockReturnValue({ kind: "hit", value: '{"choice":"one"}' });
      const namespace = fromPartial<
        NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
      >({
        getByName: () => fromPartial({ readOrClaim: read }),
      });
      const mock = vi
        .spyOn(cfEnv, "getAiResponseCacheNamespace")
        .mockReturnValue(namespace);
      const compute = vi.fn();
      try {
        const prepare = () =>
          withAiResponseCache({
            enabled: true,
            keyInput: input(`synthetic-job-contention-${scope}`),
            validate,
            compute,
          });
        await expect(
          scope === "batch"
            ? withWorkContext(prepare)
            : withWorkContext(prepare),
        ).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof WorkDeferredError &&
            error.until.getTime() - Date.now() >= 14_000,
        );
        expect(read).toHaveBeenCalledOnce();
        expect(compute).not.toHaveBeenCalled();
      } finally {
        mock.mockRestore();
      }
    },
  );

  // A full group's pair reads must be bounded by shards/chunks, not candidate count.
  it("awaits its own duplicate claim inside a Job wave instead of deferring a sibling", async () => {
    const batch = new AiResponseCacheBatch(2);
    const keyInput = input(`synthetic-owned-duplicate-${crypto.randomUUID()}`);
    const release = Promise.withResolvers<void>();
    const compute = vi.fn(async () => {
      await release.promise;
      return { choice: "one" };
    });
    const results = await withWorkContext(() =>
      Promise.all(
        [0, 1].map((index) =>
          withAiResponseCache({
            enabled: true,
            batch: { batch, index },
            keyInput,
            validate,
            compute,
            onWait: () => release.resolve(),
          }),
        ),
      ),
    );
    expect(results).toEqual([{ choice: "one" }, { choice: "one" }]);
    expect(compute).toHaveBeenCalledOnce();
  });

  it("settles waiters for an earlier lease without clearing the new owner", async () => {
    const batch = new AiResponseCacheBatch(2);
    const key = "synthetic-cache-key";
    const firstDone = batch.own(key, "first");
    const firstWaiter = vi.fn();
    void batch.waitForOwned(key)?.then(firstWaiter);
    const secondDone = batch.own(key, "second");
    const secondOwner = batch.waitForOwned(key);

    firstDone();
    await Promise.resolve();
    expect(firstWaiter).toHaveBeenCalledOnce();
    expect(batch.waitForOwned(key)).toBe(secondOwner);

    secondDone();
    expect(batch.waitForOwned(key)).toBeUndefined();
  });

  it("batches 240 cache lookups and reuses hits while handling misses", async () => {
    const { getAiResponseCacheNamespace } = await import("~/server/cf-env");
    const namespace = getAiResponseCacheNamespace();
    expect(namespace).toBeUndefined();
    const inputs = Array.from({ length: 240 }, (_, index) =>
      input(`batch-${crypto.randomUUID()}-${index}`),
    );
    const compute = vi.fn(async () => ({ choice: "one" }));
    const run = () => {
      const batch = new AiResponseCacheBatch(inputs.length);
      return Promise.all(
        inputs.map((keyInput, index) =>
          withAiResponseCache({
            enabled: true,
            keyInput,
            validate,
            compute,
            batch: { batch, index },
          }),
        ),
      );
    };
    expect(await run()).toEqual(
      Array.from({ length: 240 }, () => ({ choice: "one" })),
    );
    expect(compute).toHaveBeenCalledTimes(240);
    await run();
    expect(compute).toHaveBeenCalledTimes(240);
  });

  it("uses at most 64 shard reads for a 240-pair group", async () => {
    const read = vi.fn(
      async (requests: readonly { key: string; force: boolean }[]) => {
        expect(requests.length).toBeLessThanOrEqual(128);
        return requests.map(() => ({
          kind: "hit" as const,
          value: JSON.stringify({ choice: "one" }),
        }));
      },
    );
    const single = vi.fn();
    const namespace = fromPartial<
      NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
    >({
      getByName: () =>
        fromPartial({ readOrClaimMany: read, readOrClaim: single }),
    });
    const mock = vi
      .spyOn(cfEnv, "getAiResponseCacheNamespace")
      .mockReturnValue(namespace);
    try {
      const batch = new AiResponseCacheBatch(240);
      const compute = vi.fn();
      const results = await Promise.all(
        Array.from({ length: 240 }, (_, index) =>
          withAiResponseCache({
            enabled: true,
            keyInput: input(`bounded-${index}`),
            validate,
            compute,
            batch: { batch, index },
          }),
        ),
      );
      expect(results).toHaveLength(240);
      expect(read.mock.calls.length).toBeGreaterThan(0);
      expect(read.mock.calls.length).toBeLessThanOrEqual(64);
      expect(single).not.toHaveBeenCalled();
      expect(compute).not.toHaveBeenCalled();
    } finally {
      mock.mockRestore();
    }
  });

  it("keys the effective input while preserving choice order", async () => {
    const a = await aiResponseCacheKey(input("alpha"));
    const b = await aiResponseCacheKey({
      promptVersion: "1",
      model: "test",
      feature: "test",
      input: {
        questions: {
          selection: {
            criteria: { c1: "two", c0: "one" },
            instructions: "Choose one.",
            type: "choice",
          },
        },
        state: "alpha",
      },
    });
    expect(a).toBe(b);
    expect(
      await aiResponseCacheKey({ ...input("alpha"), effort: undefined }),
    ).toBe(a);
    expect(await aiResponseCacheKey(input("alpha"))).not.toBe(
      await aiResponseCacheKey({
        ...input("alpha"),
        input: {
          ...input("alpha").input,
          questions: {
            selection: {
              ...input("alpha").input.questions.selection,
              criteria: { c0: "two", c1: "one" },
            },
          },
        },
      }),
    );
    expect(
      await aiResponseCacheKey({ ...input("alpha"), promptVersion: "2" }),
    ).not.toBe(await aiResponseCacheKey(input("alpha")));
  });

  it("shares simultaneous work, reuses success, and refreshes when forced", async () => {
    const keyInput = input(crypto.randomUUID());
    let finish!: (value: { choice: string }) => void;
    const pending = new Promise<{ choice: string }>((resolve) => {
      finish = resolve;
    });
    const compute = vi.fn(async () => pending);
    const args = { enabled: true, keyInput, validate, compute };
    const first = withAiResponseCache(args);
    const second = withAiResponseCache(args);
    await vi.waitFor(() => expect(compute).toHaveBeenCalledTimes(1));
    finish({ choice: "one" });
    expect(await first).toEqual({ choice: "one" });
    expect(await second).toEqual({ choice: "one" });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(await withAiResponseCache(args)).toEqual({ choice: "one" });
    const refreshed = await withAiResponseCache({
      ...args,
      force: true,
      compute: async () => ({ choice: "two" }),
    });
    expect(refreshed).toEqual({ choice: "two" });
    expect(await withAiResponseCache(args)).toEqual({ choice: "two" });
  });

  it("keeps the previous answer when a forced regeneration fails", async () => {
    const keyInput = input(crypto.randomUUID());
    const args = { enabled: true, keyInput, validate };
    await withAiResponseCache({
      ...args,
      compute: async () => ({ choice: "one" }),
    });
    await expect(
      withAiResponseCache({
        ...args,
        force: true,
        compute: async () => {
          throw new Error("429");
        },
      }),
    ).rejects.toThrow("429");
    const compute = vi.fn();
    expect(await withAiResponseCache({ ...args, compute })).toEqual({
      choice: "one",
    });
    expect(compute).not.toHaveBeenCalled();
  });

  // A hit's standard comparison prices the inference its entry avoided, so
  // every call that produced the answer travels with the entry.
  it("hands a hit the usage of every call that produced its entry", async () => {
    const keyInput = input(crypto.randomUUID());
    const onHit = vi.fn(async () => undefined);
    const args = { enabled: true, keyInput, validate, onHit };
    await withAiResponseCache({
      ...args,
      compute: async (_status, recordUsage) => {
        recordUsage({ inputTokens: 100, outputTokens: 10 });
        recordUsage({ inputTokens: 50, outputTokens: null });
        return { choice: "one" };
      },
    });
    expect(onHit).not.toHaveBeenCalled();
    expect(await withAiResponseCache({ ...args, compute: vi.fn() })).toEqual({
      choice: "one",
    });
    expect(onHit).toHaveBeenCalledWith(expect.any(Number), {
      inputTokens: 150,
      outputTokens: 10,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    });
  });

  // Entries published before usage retention stay valid answers.
  it("replays a bare legacy entry with unknown avoided usage", async () => {
    const namespace = fromPartial<
      NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
    >({
      getByName: () =>
        fromPartial({
          readOrClaim: () => ({
            kind: "hit" as const,
            value: '{"choice":"legacy"}',
          }),
        }),
    });
    vi.spyOn(cfEnv, "getAiResponseCacheNamespace").mockReturnValue(namespace);
    const onHit = vi.fn(async () => undefined);
    const compute = vi.fn();
    expect(
      await withAiResponseCache({
        enabled: true,
        keyInput: input(crypto.randomUUID()),
        validate,
        compute,
        onHit,
      }),
    ).toEqual({ choice: "legacy" });
    expect(compute).not.toHaveBeenCalled();
    expect(onHit).toHaveBeenCalledWith(expect.any(Number), null);
    vi.restoreAllMocks();
  });

  it("does not retain failures or invalid answers", async () => {
    const keyInput = input(crypto.randomUUID());
    await expect(
      withAiResponseCache({
        enabled: true,
        keyInput,
        validate,
        compute: async () => {
          throw new Error("429");
        },
      }),
    ).rejects.toThrow("429");
    await expect(
      withAiResponseCache({
        enabled: true,
        keyInput,
        validate,
        compute: async () => JSON.parse('{"choice":7}'),
      }),
    ).rejects.toThrow("Invalid input: expected string");
    expect(
      await withAiResponseCache({
        enabled: true,
        keyInput,
        validate,
        compute: async () => ({ choice: "one" }),
      }),
    ).toEqual({ choice: "one" });
  });

  // Regression: answers above one storage row were released uncached and
  // every identical call paid again.
  it("replays an answer larger than one storage row", async () => {
    const keyInput = input(crypto.randomUUID());
    const huge = "x".repeat(1_000_001);
    const args = { enabled: true, keyInput, validate };
    await withAiResponseCache({
      ...args,
      compute: async () => ({ choice: huge }),
    });
    const compute = vi.fn();
    expect(await withAiResponseCache({ ...args, compute })).toEqual({
      choice: huge,
    });
    expect(compute).not.toHaveBeenCalled();
  });

  // A paid answer whose write fails is not reported as success, and its
  // retry writes the kept answer instead of paying for it again.
  it("keeps an unwritten answer for a retry without another model call", async () => {
    const outage = new Error("synthetic write outage");
    const publish = vi
      .fn()
      .mockRejectedValueOnce(outage)
      .mockRejectedValueOnce(outage)
      .mockRejectedValueOnce(outage)
      .mockResolvedValue(true);
    const namespace = fromPartial<
      NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
    >({
      getByName: () =>
        fromPartial({
          readOrClaim: () => ({ kind: "claimed" as const, token: "lease" }),
          publish,
        }),
    });
    const mock = vi
      .spyOn(cfEnv, "getAiResponseCacheNamespace")
      .mockReturnValue(namespace);
    const compute = vi.fn(async () => ({ choice: "one" }));
    const args = {
      enabled: true,
      keyInput: input(`unwritten-${crypto.randomUUID()}`),
      validate,
      compute,
    };
    try {
      await expect(withAiResponseCache(args)).rejects.toSatisfy(
        (error: unknown) => error instanceof Error && error.cause === outage,
      );
      expect(await withAiResponseCache(args)).toEqual({ choice: "one" });
      expect(compute).toHaveBeenCalledOnce();
      expect(publish).toHaveBeenCalledTimes(4);
    } finally {
      mock.mockRestore();
    }
  });

  // A reported answer is reusable: its cache write lands before the caller
  // sees success instead of trailing the response.
  it("persists a new answer before reporting it", async () => {
    let land!: (written: boolean) => void;
    const publish = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          land = resolve;
        }),
    );
    const namespace = fromPartial<
      NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
    >({
      getByName: () =>
        fromPartial({
          readOrClaim: () => ({ kind: "claimed" as const, token: "lease" }),
          publish,
        }),
    });
    const mock = vi
      .spyOn(cfEnv, "getAiResponseCacheNamespace")
      .mockReturnValue(namespace);
    const deferred: Promise<unknown>[] = [];
    let answered = false;
    try {
      const result = cfEnv
        .runWithExecutionCtx({ waitUntil: (task) => deferred.push(task) }, () =>
          withAiResponseCache({
            enabled: true,
            keyInput: input(`persisted-${crypto.randomUUID()}`),
            validate,
            compute: async () => ({ choice: "one" }),
          }),
        )
        .then((value) => {
          answered = true;
          return value;
        });
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
      expect(answered).toBe(false);
      land(true);
      expect(await result).toEqual({ choice: "one" });
      expect(deferred).toEqual([]);
    } finally {
      mock.mockRestore();
    }
  });

  describe("R2 offload for large payloads", () => {
    type TestBucket = NonNullable<ReturnType<typeof cfEnv.getMediaBucket>>;
    function createMemoryR2Bucket() {
      const objects = new Map<string, Uint8Array>();
      const bucket = fromPartial<TestBucket>({
        put: vi.fn(
          async (key: string, value: ArrayBuffer | Uint8Array | string) => {
            const bytes =
              typeof value === "string"
                ? new TextEncoder().encode(value)
                : value instanceof Uint8Array
                  ? new Uint8Array(value)
                  : new Uint8Array(value);
            objects.set(key, bytes);
            return fromPartial<
              NonNullable<Awaited<ReturnType<TestBucket["put"]>>>
            >({ key, size: bytes.byteLength });
          },
        ),
        head: vi.fn(async (key: string) => {
          const bytes = objects.get(key);
          return bytes
            ? fromPartial<NonNullable<Awaited<ReturnType<TestBucket["head"]>>>>(
                { key, size: bytes.byteLength },
              )
            : null;
        }),
        get: vi.fn(async (key: string) => {
          const bytes = objects.get(key);
          if (!bytes) return null;
          return fromPartial<
            NonNullable<Awaited<ReturnType<TestBucket["get"]>>>
          >({
            key,
            size: bytes.byteLength,
            arrayBuffer: async () => bytes.slice().buffer,
          });
        }),
        delete: vi.fn(async (key: string) => {
          objects.delete(key);
        }),
      });
      return { bucket, objects };
    }

    function createMemoryDoNamespace() {
      const rows = new Map<
        string,
        { value: string | null; token: string | null }
      >();
      const stub = {
        readOrClaim: vi.fn(async (key: string, force: boolean) => {
          const row = rows.get(key);
          if (row?.token) return { kind: "busy" as const };
          if (!force && row?.value)
            return { kind: "hit" as const, value: row.value };
          const token = crypto.randomUUID();
          rows.set(key, { value: row?.value ?? null, token });
          return { kind: "claimed" as const, token };
        }),
        renew: vi.fn(async () => true),
        publish: vi.fn(async (key: string, token: string, value: string) => {
          const row = rows.get(key);
          if (row?.token !== token) return false;
          rows.set(key, { value, token: null });
          return true;
        }),
        release: vi.fn(async (key: string, token: string) => {
          const row = rows.get(key);
          if (row?.token !== token) return;
          if (row.value) row.token = null;
          else rows.delete(key);
        }),
      };
      const namespace = fromPartial<
        NonNullable<ReturnType<typeof cfEnv.getAiResponseCacheNamespace>>
      >({
        getByName: () => fromPartial(stub),
      });
      return { namespace, rows, stub };
    }

    it("keeps small responses inline and offloads large responses to immutable R2 blobs with SHA-256 pointers", async () => {
      const { bucket, objects } = createMemoryR2Bucket();
      const { namespace, rows } = createMemoryDoNamespace();
      const nsMock = vi
        .spyOn(cfEnv, "getAiResponseCacheNamespace")
        .mockReturnValue(namespace);
      const r2Mock = vi.spyOn(cfEnv, "getMediaBucket").mockReturnValue(bucket);
      try {
        // Small response stays inline.
        const smallKeyInput = input(`r2-small-${crypto.randomUUID()}`);
        const smallKey = await aiResponseCacheKey(smallKeyInput);
        await withAiResponseCache({
          enabled: true,
          keyInput: smallKeyInput,
          validate,
          compute: async () => ({ choice: "compact" }),
        });
        expect(rows.get(smallKey)?.value).not.toMatch(/^r2:/u);
        expect(objects.size).toBe(0);

        // Large response (> 32 KiB) offloads to immutable R2 blob.
        const largeChoice = "L".repeat(R2_OFFLOAD_THRESHOLD_BYTES + 2_048);
        const largeKeyInput = input(`r2-large-${crypto.randomUUID()}`);
        const largeKey = await aiResponseCacheKey(largeKeyInput);
        const first = await withAiResponseCache({
          enabled: true,
          keyInput: largeKeyInput,
          validate,
          compute: async () => ({ choice: largeChoice }),
        });
        expect(first).toEqual({ choice: largeChoice });
        const storedPointer = rows.get(largeKey)?.value ?? "";
        const parsed = parseR2CachePointer(storedPointer);
        expect(parsed).not.toBeNull();
        expect(
          parsed?.key.startsWith(`${AI_RESPONSE_CACHE_R2_PREFIX}/${largeKey}/`),
        ).toBe(true);
        expect(objects.has(parsed!.key)).toBe(true);

        // Cache hit reads from R2 without calling compute.
        const compute = vi.fn();
        expect(
          await withAiResponseCache({
            enabled: true,
            keyInput: largeKeyInput,
            validate,
            compute,
          }),
        ).toEqual({ choice: largeChoice });
        expect(compute).not.toHaveBeenCalled();
      } finally {
        nsMock.mockRestore();
        r2Mock.mockRestore();
      }
    });

    it("fails cleanly without triggering paid regeneration when an R2 blob is unavailable or corrupted", async () => {
      const { bucket, objects } = createMemoryR2Bucket();
      const { namespace, rows } = createMemoryDoNamespace();
      const nsMock = vi
        .spyOn(cfEnv, "getAiResponseCacheNamespace")
        .mockReturnValue(namespace);
      const r2Mock = vi.spyOn(cfEnv, "getMediaBucket").mockReturnValue(bucket);
      try {
        const largeChoice = "M".repeat(R2_OFFLOAD_THRESHOLD_BYTES + 1_024);
        const keyInput = input(`r2-unavailable-${crypto.randomUUID()}`);
        const key = await aiResponseCacheKey(keyInput);
        await withAiResponseCache({
          enabled: true,
          keyInput,
          validate,
          compute: async () => ({ choice: largeChoice }),
        });
        const pointer = parseR2CachePointer(rows.get(key)!.value!)!;

        // Tamper with blob bytes -> SHA-256 mismatch must fail cleanly without recomputing.
        const originalBytes = objects.get(pointer.key)!;
        objects.set(
          pointer.key,
          new TextEncoder().encode('{"choice":"tampered"}'),
        );
        const computeOnCorrupt = vi.fn();
        await expect(
          withAiResponseCache({
            enabled: true,
            keyInput,
            validate,
            compute: computeOnCorrupt,
          }),
        ).rejects.toBeInstanceOf(WorkDeferredError);
        expect(computeOnCorrupt).not.toHaveBeenCalled();

        // Missing R2 blob -> retrieval failure without recomputing.
        objects.delete(pointer.key);
        const computeOnMissing = vi.fn();
        await expect(
          withAiResponseCache({
            enabled: true,
            keyInput,
            validate,
            compute: computeOnMissing,
          }),
        ).rejects.toBeInstanceOf(WorkDeferredError);
        expect(computeOnMissing).not.toHaveBeenCalled();

        // Restoring original blob restores cache hits cleanly.
        objects.set(pointer.key, originalBytes);
        expect(
          await withAiResponseCache({
            enabled: true,
            keyInput,
            validate,
            compute: vi.fn(),
          }),
        ).toEqual({ choice: largeChoice });
      } finally {
        nsMock.mockRestore();
        r2Mock.mockRestore();
      }
    });

    it("preserves prior R2 answer during failed forced regeneration and atomically swaps on success", async () => {
      const { bucket, objects } = createMemoryR2Bucket();
      const { namespace, rows } = createMemoryDoNamespace();
      const nsMock = vi
        .spyOn(cfEnv, "getAiResponseCacheNamespace")
        .mockReturnValue(namespace);
      const r2Mock = vi.spyOn(cfEnv, "getMediaBucket").mockReturnValue(bucket);
      try {
        const keyInput = input(`r2-regen-${crypto.randomUUID()}`);
        const key = await aiResponseCacheKey(keyInput);
        const firstChoice = "A".repeat(R2_OFFLOAD_THRESHOLD_BYTES + 512);
        const secondChoice = "B".repeat(R2_OFFLOAD_THRESHOLD_BYTES + 512);
        await withAiResponseCache({
          enabled: true,
          keyInput,
          validate,
          compute: async () => ({ choice: firstChoice }),
        });
        const firstPointer = rows.get(key)!.value!;

        // Failed forced regeneration preserves the prior pointer & blob.
        await expect(
          withAiResponseCache({
            enabled: true,
            keyInput,
            force: true,
            validate,
            compute: async () => {
              throw new Error("upstream 503");
            },
          }),
        ).rejects.toThrow("upstream 503");
        expect(rows.get(key)!.value).toBe(firstPointer);
        expect(
          await withAiResponseCache({
            enabled: true,
            keyInput,
            validate,
            compute: vi.fn(),
          }),
        ).toEqual({ choice: firstChoice });

        // Successful forced regeneration writes a new immutable versioned blob and swaps pointer.
        await withAiResponseCache({
          enabled: true,
          keyInput,
          force: true,
          validate,
          compute: async () => ({ choice: secondChoice }),
        });
        const secondPointer = rows.get(key)!.value!;
        expect(secondPointer).not.toBe(firstPointer);
        expect(objects.size).toBe(2);
        expect(
          await withAiResponseCache({
            enabled: true,
            keyInput,
            validate,
            compute: vi.fn(),
          }),
        ).toEqual({ choice: secondChoice });
      } finally {
        nsMock.mockRestore();
        r2Mock.mockRestore();
      }
    });

    it("deletes an uncommitted R2 blob when the claim expires before publish commits", async () => {
      const { bucket, objects } = createMemoryR2Bucket();
      const { namespace, stub } = createMemoryDoNamespace();
      stub.publish.mockResolvedValueOnce(false);
      const nsMock = vi
        .spyOn(cfEnv, "getAiResponseCacheNamespace")
        .mockReturnValue(namespace);
      const r2Mock = vi.spyOn(cfEnv, "getMediaBucket").mockReturnValue(bucket);
      try {
        const keyInput = input(`r2-expired-claim-${crypto.randomUUID()}`);
        const largeChoice = "E".repeat(R2_OFFLOAD_THRESHOLD_BYTES + 512);
        await expect(
          withAiResponseCache({
            enabled: true,
            keyInput,
            validate,
            compute: async () => ({ choice: largeChoice }),
          }),
        ).rejects.toBeInstanceOf(WorkDeferredError);
        // Uncommitted blob was cleaned up because publish returned false.
        expect(objects.size).toBe(0);
      } finally {
        nsMock.mockRestore();
        r2Mock.mockRestore();
      }
    });
  });
});
