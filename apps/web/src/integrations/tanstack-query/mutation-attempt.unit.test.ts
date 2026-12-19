import { sha256Hex } from "@cubby/schemas/values/sha256";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { canonicalJson } from "~/server/lib/canonical-json";
import { jsonWire } from "~/server/lib/json-wire";

import {
  MUTATION_ATTEMPT_STORAGE_PREFIX,
  canonicalMutationJson,
  createMemoryStorage,
  createMutationAttemptStore,
  embeddedInputIdempotencyKey,
  isDryRunInput,
  mutationPayloadHash,
  sha256HexSync,
} from "./mutation-attempt";

describe("mutation-attempt", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("computes standard SHA-256 digests synchronously matching WebCrypto", async () => {
    expect(sha256HexSync("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256HexSync("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const multiBlock =
      "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu";
    expect(sha256HexSync(multiBlock)).toBe(await sha256Hex(multiBlock));

    const unicode = "café ☕ 日本語 synthetic-payload-123";
    expect(sha256HexSync(unicode)).toBe(await sha256Hex(unicode));
  });

  it("canonicalizes mutation payloads identically to the server fingerprint", async () => {
    const date = new Date("2026-04-12T15:30:00.000Z");
    const first = {
      entity: "purchase",
      action: "update",
      id: "PRC-1001",
      data: {
        notes: "Synthetic memo",
        orderedAt: date,
        unused: undefined,
        tags: ["home", "office"],
      },
    };
    const reordered = {
      data: {
        tags: ["home", "office"],
        orderedAt: "2026-04-12T15:30:00.000Z",
        notes: "Synthetic memo",
      },
      id: "PRC-1001",
      action: "update",
      entity: "purchase",
    };

    expect(canonicalMutationJson("entity.mutate", first)).toBe(
      canonicalMutationJson("entity.mutate", reordered),
    );
    expect(mutationPayloadHash("entity.mutate", first)).toBe(
      mutationPayloadHash("entity.mutate", reordered),
    );

    const serverFingerprint = await sha256Hex(
      canonicalJson(jsonWire(["entity.mutate", first])),
    );
    expect(mutationPayloadHash("entity.mutate", first)).toBe(serverFingerprint);

    expect(mutationPayloadHash("entity.mutate", first)).not.toBe(
      mutationPayloadHash("entity.mutate", { ...reordered, id: "PRC-1002" }),
    );
    expect(mutationPayloadHash("entity.mutate", first)).not.toBe(
      mutationPayloadHash("other.mutate", first),
    );
  });

  it("persists before dispatch, survives reload/restart on uncertain outcome, and mints new ID on edit or after confirm", () => {
    const persistentLocalStorage = createMemoryStorage();
    let seq = 0;
    const mintAttemptId = () => `attempt-${++seq}`;
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const payload = {
      action: "update",
      entity: "purchase",
      id: "PRC-4A2B",
      data: { notes: "Draft A" },
    };

    // Session 1: persist pending synchronously, then mark uncertain.
    const store1 = createMutationAttemptStore({
      storage: persistentLocalStorage,
      now,
      mintAttemptId,
    });
    const attempt1 = store1.begin("entity.mutate", payload);
    expect(attempt1.attemptId).toBe("attempt-1");
    expect(attempt1.reused).toBe(false);
    expect(store1.get("entity.mutate", payload)).toMatchObject({
      attemptId: "attempt-1",
      status: "pending",
      dispatchCount: 1,
    });

    clock += 500;
    attempt1.markUncertain();
    expect(store1.get("entity.mutate", payload)).toMatchObject({
      attemptId: "attempt-1",
      status: "uncertain",
      updatedAt: clock,
    });

    // Simulate full tab reload / browser restart with a brand-new store over the same localStorage.
    const store2 = createMutationAttemptStore({
      storage: persistentLocalStorage,
      now,
      mintAttemptId,
    });
    const retryAfterRestart = store2.begin("entity.mutate", payload);
    expect(retryAfterRestart.attemptId).toBe("attempt-1");
    expect(retryAfterRestart.reused).toBe(true);
    expect(store2.get("entity.mutate", payload)).toMatchObject({
      attemptId: "attempt-1",
      status: "pending",
      dispatchCount: 2,
    });

    // Editing the draft produces a different payloadHash and mints a fresh attemptId without colliding.
    const editedPayload = {
      ...payload,
      data: { notes: "Draft B" },
    };
    const editedAttempt = store2.begin("entity.mutate", editedPayload);
    expect(editedAttempt.attemptId).toBe("attempt-2");
    expect(editedAttempt.reused).toBe(false);
    expect(store2.get("entity.mutate", payload)?.attemptId).toBe("attempt-1");

    // Confirming the retry clears it so a subsequent intentional submit mints a NEW attemptId.
    retryAfterRestart.confirm();
    expect(store2.get("entity.mutate", payload)).toBeNull();
    const intentionalSecondSubmit = store2.begin("entity.mutate", payload);
    expect(intentionalSecondSubmit.attemptId).toBe("attempt-3");
    expect(intentionalSecondSubmit.reused).toBe(false);

    // Deterministic refusal clears it as well.
    intentionalSecondSubmit.clear();
    expect(store2.get("entity.mutate", payload)).toBeNull();
    editedAttempt.confirm();
    expect(store2.get("entity.mutate", editedPayload)).toBeNull();
  });

  it("falls back cleanly from localStorage to sessionStorage to in-memory Map", () => {
    const throwingStorage = {
      get length() {
        throw new Error("SecurityError");
      },
      key() {
        throw new Error("SecurityError");
      },
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
      removeItem() {
        throw new Error("SecurityError");
      },
    };
    const session = createMemoryStorage();
    vi.stubGlobal("localStorage", throwingStorage);
    vi.stubGlobal("sessionStorage", session);

    let seq = 0;
    const storeWithSession = createMutationAttemptStore({
      mintAttemptId: () => `sess-${++seq}`,
    });
    const first = storeWithSession.begin("entity.mutate", { id: "A" });
    first.markUncertain();
    expect(session.length).toBe(1);
    expect(storeWithSession.get("entity.mutate", { id: "A" })?.attemptId).toBe(
      "sess-1",
    );

    // Now fail both localStorage and sessionStorage -> in-memory fallback still works.
    vi.stubGlobal("sessionStorage", throwingStorage);
    const storeInMemory = createMutationAttemptStore({
      mintAttemptId: () => `mem-${++seq}`,
    });
    const mem1 = storeInMemory.begin("entity.mutate", { id: "B" });
    mem1.markUncertain();
    const memRetry = storeInMemory.begin("entity.mutate", { id: "B" });
    expect(memRetry.attemptId).toBe(mem1.attemptId);
    expect(memRetry.reused).toBe(true);
    memRetry.confirm();
    expect(storeInMemory.get("entity.mutate", { id: "B" })).toBeNull();
  });

  it("falls back to sessionStorage when localStorage throws QuotaExceededError only on setItem", () => {
    const readOnlyLocal = createMemoryStorage();
    readOnlyLocal.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const session = createMemoryStorage();
    vi.stubGlobal("localStorage", readOnlyLocal);
    vi.stubGlobal("sessionStorage", session);

    const store = createMutationAttemptStore({
      mintAttemptId: () => "quota-fallback-1",
    });
    const attempt = store.begin("entity.mutate", { id: "Q1" });
    attempt.markUncertain();

    expect(store.get("entity.mutate", { id: "Q1" })).toMatchObject({
      attemptId: "quota-fallback-1",
      status: "uncertain",
    });
    const retry = store.begin("entity.mutate", { id: "Q1" });
    expect(retry.attemptId).toBe("quota-fallback-1");
    expect(retry.reused).toBe(true);
    retry.confirm();
  });

  it("prunes expired TTL entries, ignores corrupt records, and caps max entries", () => {
    const storage = createMemoryStorage();
    storage.setItem(
      `${MUTATION_ATTEMPT_STORAGE_PREFIX}entity.mutate:corrupt`,
      "{not-json",
    );
    let clock = 1_000_000;
    let seq = 0;
    const store = createMutationAttemptStore({
      storage,
      now: () => clock,
      ttlMs: 1_000,
      maxEntries: 3,
      mintAttemptId: () => `cap-${++seq}`,
    });

    const a1 = store.begin("entity.mutate", { idx: 1 });
    a1.markUncertain();
    clock += 10;
    const a2 = store.begin("entity.mutate", { idx: 2 });
    // Keep a2 active in flight so eviction prefers settled/uncertain entries first.
    clock += 10;
    const a3 = store.begin("entity.mutate", { idx: 3 });
    a3.markUncertain();
    clock += 10;
    const a4 = store.begin("entity.mutate", { idx: 4 });
    a4.markUncertain();

    // Corrupt entry was pruned and oldest non-active entry (idx: 1) was evicted to honor maxEntries=3.
    expect(storage.length).toBe(3);
    expect(store.get("entity.mutate", { idx: 1 })).toBeNull();
    expect(store.get("entity.mutate", { idx: 2 })?.attemptId).toBe(
      a2.attemptId,
    );
    expect(store.get("entity.mutate", { idx: 3 })?.attemptId).toBe(
      a3.attemptId,
    );
    expect(store.get("entity.mutate", { idx: 4 })?.attemptId).toBe(
      a4.attemptId,
    );
    a2.release();

    // Advance clock past TTL -> expired entries are removed and a new attempt is minted.
    clock += 2_000;
    expect(store.get("entity.mutate", { idx: 4 })).toBeNull();
    const fresh = store.begin("entity.mutate", { idx: 4 });
    expect(fresh.attemptId).not.toBe(a4.attemptId);
    expect(fresh.reused).toBe(false);
    fresh.confirm();
  });

  it("handles concurrent identical in-flight mutations without clobbering or resurrecting", () => {
    const storage = createMemoryStorage();
    let seq = 0;
    const store = createMutationAttemptStore({
      storage,
      mintAttemptId: () => `conc-${++seq}`,
    });
    const input = { action: "create", entity: "task", data: { title: "Same" } };

    const call1 = store.begin("entity.mutate", input);
    const call2 = store.begin("entity.mutate", input);
    expect(call2.attemptId).toBe(call1.attemptId);
    expect(call2.reused).toBe(true);

    // Call 1 confirms first -> storage cleared.
    call1.confirm();
    expect(store.get("entity.mutate", input)).toBeNull();

    // A new intentional submit starts while Call 2 is still trailing -> mints a new ID.
    const call3 = store.begin("entity.mutate", input);
    expect(call3.attemptId).toBe("conc-2");
    expect(call3.reused).toBe(false);

    // Trailing Call 2 fails uncertainly -> must NOT resurrect conc-1 or clobber conc-2.
    call2.markUncertain();
    expect(store.get("entity.mutate", input)?.attemptId).toBe("conc-2");
    call3.confirm();
    expect(store.get("entity.mutate", input)).toBeNull();
  });

  it("detects dryRun inputs and meal/diary embedded idempotency keys", () => {
    expect(isDryRunInput({ dryRun: true })).toBe(true);
    expect(isDryRunInput({ dryRun: false })).toBe(false);
    expect(isDryRunInput({ action: "update" })).toBe(false);
    expect(isDryRunInput(null)).toBe(false);

    expect(
      embeddedInputIdempotencyKey("meal.log", { idempotencyKey: "  meal-1  " }),
    ).toBe("meal-1");
    expect(
      embeddedInputIdempotencyKey("diary.addEntry", {
        idempotencyKey: "diary-1",
      }),
    ).toBe("diary-1");
    expect(
      embeddedInputIdempotencyKey("image.attachFile", {
        idempotencyKey: "attachment-local",
      }),
    ).toBeUndefined();
    expect(
      embeddedInputIdempotencyKey("entity.mutate", { idempotencyKey: "x" }),
    ).toBeUndefined();
  });
});
