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
  snapshotWirePayload,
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

  it("persists before dispatch, survives reload/restart on uncertain outcome, and mints new ID on edit or after confirm", async () => {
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
    await attempt1.markUncertain();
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
      status: "uncertain",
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
    await retryAfterRestart.confirm();
    expect(store2.get("entity.mutate", payload)).toBeNull();
    const intentionalSecondSubmit = store2.begin("entity.mutate", payload);
    expect(intentionalSecondSubmit.attemptId).toBe("attempt-3");
    expect(intentionalSecondSubmit.reused).toBe(false);

    // Deterministic refusal clears it as well.
    await intentionalSecondSubmit.clear();
    expect(store2.get("entity.mutate", payload)).toBeNull();
    await editedAttempt.confirm();
    expect(store2.get("entity.mutate", editedPayload)).toBeNull();
  });

  it("falls back cleanly from localStorage to sessionStorage to in-memory Map", async () => {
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
    await first.markUncertain();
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
    await mem1.markUncertain();
    const memRetry = storeInMemory.begin("entity.mutate", { id: "B" });
    expect(memRetry.attemptId).toBe(mem1.attemptId);
    expect(memRetry.reused).toBe(true);
    await memRetry.confirm();
    expect(storeInMemory.get("entity.mutate", { id: "B" })).toBeNull();
  });

  it("falls back to sessionStorage when localStorage throws QuotaExceededError only on setItem", async () => {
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
    await attempt.markUncertain();

    expect(store.get("entity.mutate", { id: "Q1" })).toMatchObject({
      attemptId: "quota-fallback-1",
      status: "uncertain",
    });
    const retry = store.begin("entity.mutate", { id: "Q1" });
    expect(retry.attemptId).toBe("quota-fallback-1");
    expect(retry.reused).toBe(true);
    await retry.confirm();
  });

  it("prunes expired TTL and corrupt records, and spills rather than evicting live attempts at the entry cap", async () => {
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("sessionStorage", session);

    local.setItem(
      `${MUTATION_ATTEMPT_STORAGE_PREFIX}anonymous:entity.mutate:corrupt`,
      "{not-json",
    );
    let clock = 1_000_000;
    let seq = 0;
    const store = createMutationAttemptStore({
      now: () => clock,
      ttlMs: 1_000,
      maxEntries: 64,
      mintAttemptId: () => `cap-${++seq}`,
    });

    // Fill localStorage with 64 live unresolved attempts within their TTL.
    const first = store.begin("entity.mutate", { idx: 1 });
    await first.markUncertain();
    for (let idx = 2; idx <= 64; idx += 1) {
      clock += 1;
      const attempt = store.begin("entity.mutate", { idx });
      await attempt.markUncertain();
    }
    // Corrupt entry was pruned and all 64 live attempts sit in localStorage.
    expect(local.length).toBe(64);
    expect(session.length).toBe(0);

    // Creating the 65th attempt must NOT evict the 1st live unresolved attempt; it spills to sessionStorage.
    clock += 1;
    const sixtyFifth = store.begin("entity.mutate", { idx: 65 });
    await sixtyFifth.markUncertain();

    expect(local.length).toBe(64);
    expect(session.length).toBe(1);
    expect(store.get("entity.mutate", { idx: 1 })?.attemptId).toBe(
      first.attemptId,
    );
    expect(store.get("entity.mutate", { idx: 65 })?.attemptId).toBe(
      sixtyFifth.attemptId,
    );

    // Advance clock past TTL -> expired entries are pruned and a fresh attempt is minted in localStorage.
    clock += 2_000;
    expect(store.get("entity.mutate", { idx: 65 })).toBeNull();
    const fresh = store.begin("entity.mutate", { idx: 65 });
    expect(fresh.attemptId).not.toBe(sixtyFifth.attemptId);
    expect(fresh.reused).toBe(false);
    expect(local.length).toBe(1);
    await fresh.confirm();
  });

  it("handles concurrent identical in-flight mutations without clobbering or resurrecting", async () => {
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
    await call1.confirm();
    expect(store.get("entity.mutate", input)).toBeNull();

    // A new intentional submit starts while Call 2 is still trailing -> mints a new ID.
    const call3 = store.begin("entity.mutate", input);
    expect(call3.attemptId).toBe("conc-2");
    expect(call3.reused).toBe(false);

    // Trailing Call 2 fails uncertainly -> must NOT resurrect conc-1 or clobber conc-2.
    await call2.markUncertain();
    expect(store.get("entity.mutate", input)?.attemptId).toBe("conc-2");
    await call3.confirm();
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

  it("preserves unresolved attempts of other operations on QuotaExceededError and spills to sessionStorage", async () => {
    const local = createMemoryStorage();
    const session = createMemoryStorage();
    let failWrites = false;
    const rawSetItem = local.setItem.bind(local);
    local.setItem = (key, value) => {
      if (failWrites) throw new Error("QuotaExceededError");
      rawSetItem(key, value);
    };
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("sessionStorage", session);

    let seq = 0;
    const store = createMutationAttemptStore({
      mintAttemptId: () => `quota-${++seq}`,
    });

    const uncertainOther = store.begin("entity.mutate", { id: "OTHER-1" });
    await uncertainOther.markUncertain();
    const pendingOther = store.begin("entity.mutate", { id: "OTHER-2" });
    expect(local.length).toBe(2);

    // Local storage is now full; writing a third attempt must NOT wipe OTHER-1 or OTHER-2.
    failWrites = true;
    const spilled = store.begin("entity.mutate", { id: "NEW-3" });
    await spilled.markUncertain();

    expect(local.length).toBe(2);
    expect(session.length).toBe(1);
    expect(store.get("entity.mutate", { id: "OTHER-1" })?.attemptId).toBe(
      "quota-1",
    );
    expect(store.get("entity.mutate", { id: "OTHER-2" })?.attemptId).toBe(
      "quota-2",
    );
    expect(store.get("entity.mutate", { id: "NEW-3" })?.attemptId).toBe(
      "quota-3",
    );
    pendingOther.release();
  });

  it("enforces cross-tab CAS ownership so a stale tab never resurrects or overwrites another tab's attempt", async () => {
    const sharedLocal = createMemoryStorage();
    let seq = 0;
    const mintAttemptId = () => `tab-${++seq}`;
    const tabA = createMutationAttemptStore({
      storage: sharedLocal,
      mintAttemptId,
    });
    const tabB = createMutationAttemptStore({
      storage: sharedLocal,
      mintAttemptId,
    });
    const input = { action: "create", entity: "task", data: { title: "Sync" } };

    // Case 1: Tab A and Tab B share tab-1; Tab A confirms (deletes) it; Tab B fails uncertainly.
    const a1 = tabA.begin("entity.mutate", input);
    const b1 = tabB.begin("entity.mutate", input);
    expect(b1.attemptId).toBe("tab-1");
    await a1.confirm();
    expect(tabA.get("entity.mutate", input)).toBeNull();

    await b1.markUncertain();
    // CAS sees tab-1 is already gone and refuses to resurrect it.
    expect(tabA.get("entity.mutate", input)).toBeNull();

    // Case 2: Tab A starts a newer tab-2; a stale Tab B handle from tab-1 finishes late.
    const a2 = tabA.begin("entity.mutate", input);
    const b2 = tabB.begin("entity.mutate", input);
    expect(a2.attemptId).toBe("tab-2");
    expect(b2.attemptId).toBe("tab-2");
    await a2.confirm();

    const a3 = tabA.begin("entity.mutate", input);
    expect(a3.attemptId).toBe("tab-3");
    await b2.markUncertain();
    await b2.confirm();
    // Neither markUncertain nor confirm from stale tab-2 touches tab-3.
    expect(tabA.get("entity.mutate", input)).toMatchObject({
      attemptId: "tab-3",
      status: "pending",
    });
    await a3.confirm();
  });

  it("scopes persisted attempts by actor identity so switching users never shares attemptIds", async () => {
    const sharedLocal = createMemoryStorage();
    let currentUser = "user-alpha";
    let seq = 0;
    const store = createMutationAttemptStore({
      storage: sharedLocal,
      getActorScope: () => currentUser,
      mintAttemptId: () => `actor-${++seq}`,
    });
    const input = {
      action: "update",
      entity: "purchase",
      id: "PRC-1001",
      data: { notes: "Same draft" },
    };

    const userA = store.begin("entity.mutate", input);
    await userA.markUncertain();
    expect(userA.attemptId).toBe("actor-1");

    // Switching to another user in the same browser never sees or reuses user A's attemptId.
    currentUser = "user-beta";
    expect(store.get("entity.mutate", input)).toBeNull();
    const userB = store.begin("entity.mutate", input);
    expect(userB.attemptId).toBe("actor-2");
    expect(userB.reused).toBe(false);
    await userB.confirm();

    // Returning to user A preserves user A's uncertain attempt untouched.
    currentUser = "user-alpha";
    expect(store.get("entity.mutate", input)?.attemptId).toBe("actor-1");
  });

  it("deep-freezes wire payload snapshots so caller mutations cannot alter serialized bodies", () => {
    const original = {
      action: "update",
      data: { notes: "initial", nested: { count: 1 } },
    };
    const frozen = snapshotWirePayload(original);
    original.data.notes = "mutated";
    original.data.nested.count = 99;

    expect(frozen).toEqual({
      action: "update",
      data: { notes: "initial", nested: { count: 1 } },
    });
    expect(Object.isFrozen(frozen)).toBe(true);
  });

  it("treats resumed pending attempts (e.g. after browser crash) as unresolved", async () => {
    const sharedLocal = createMemoryStorage();
    const crashedTab = createMutationAttemptStore({
      storage: sharedLocal,
      mintAttemptId: () => "crashed-pending-1",
    });
    const input = {
      action: "create",
      entity: "task",
      data: { title: "Crash" },
    };

    // Persist pending and simulate abrupt browser crash without calling markUncertain().
    const initial = crashedTab.begin("entity.mutate", input);
    expect(initial.wasUncertain).toBe(false);
    expect(crashedTab.get("entity.mutate", input)?.status).toBe("pending");

    const restartedTab = createMutationAttemptStore({
      storage: sharedLocal,
      mintAttemptId: () => "should-not-mint",
    });
    const resumed = restartedTab.begin("entity.mutate", input);
    expect(resumed.attemptId).toBe("crashed-pending-1");
    expect(resumed.reused).toBe(true);
    expect(resumed.wasUncertain).toBe(true);
    await resumed.confirm();
  });

  it("converges two racing tabs on an absent key to one attemptId with Web Locks and with lockless settle fallback", async () => {
    // 1. Web Locks API serializes read+write across tabs.
    const lockedLocal = createMemoryStorage();
    const queues = new Map<string, Promise<unknown>>();
    const lockNames: string[] = [];
    const mockLocks = {
      async request<T>(
        name: string,
        callback: () => Promise<T> | T,
      ): Promise<T> {
        lockNames.push(name);
        const previous = queues.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        queues.set(
          name,
          previous.then(() => gate),
        );
        await previous;
        try {
          // Yield inside the lock so a concurrent tab definitely queues behind us.
          await Promise.resolve();
          return await callback();
        } finally {
          release();
        }
      },
    };
    let lockedSeq = 0;
    const lockedTabA = createMutationAttemptStore({
      storage: lockedLocal,
      locks: mockLocks,
      mintAttemptId: () => `locked-${++lockedSeq}`,
    });
    const lockedTabB = createMutationAttemptStore({
      storage: lockedLocal,
      locks: mockLocks,
      mintAttemptId: () => `locked-${++lockedSeq}`,
    });
    const input = { action: "create", entity: "task", data: { title: "Race" } };

    const [hA, hB] = await Promise.all([
      lockedTabA.acquire("entity.mutate", input),
      lockedTabB.acquire("entity.mutate", input),
    ]);
    expect(hA.attemptId).toBe("locked-1");
    expect(hB.attemptId).toBe("locked-1");
    expect(hB.reused).toBe(true);
    expect(lockNames).toHaveLength(2);
    expect(lockNames[0]).toBe(lockNames[1]);
    await hA.confirm();
    hB.release();

    // 2. Lockless fallback: simulate Tab B overwriting Tab A's fresh write before settle finishes.
    const locklessLocal = createMemoryStorage();
    let tabAMinted = false;
    const locklessTabB = createMutationAttemptStore({
      storage: locklessLocal,
      locks: null,
      mintAttemptId: () => "winner-tab-b",
    });
    const locklessTabA = createMutationAttemptStore({
      storage: locklessLocal,
      locks: null,
      mintAttemptId: () => {
        tabAMinted = true;
        return "loser-tab-a";
      },
      settleAfterWrite: async () => {
        // Simulate Tab B racing with an unserialized read(null) and overwriting the slot.
        const rawKey = locklessLocal.key(0)!;
        const overwritten = JSON.parse(locklessLocal.getItem(rawKey)!);
        locklessLocal.setItem(
          rawKey,
          JSON.stringify({ ...overwritten, attemptId: "winner-tab-b" }),
        );
      },
    });

    const settledA = await locklessTabA.acquire("entity.mutate", input);
    const settledB = await locklessTabB.acquire("entity.mutate", input);
    expect(tabAMinted).toBe(true);
    expect(settledA.attemptId).toBe("winner-tab-b");
    expect(settledB.attemptId).toBe("winner-tab-b");
    await settledA.confirm();
    settledB.release();
  });

  it("serializes state transitions under the same Web Lock so a stale handle cannot clobber a newer tab's re-acquired key", async () => {
    const sharedLocal = createMemoryStorage();
    const queues = new Map<string, Promise<unknown>>();
    const lockCalls: string[] = [];
    const mockLocks = {
      async request<T>(
        name: string,
        callback: () => Promise<T> | T,
      ): Promise<T> {
        lockCalls.push(name);
        const previous = queues.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        queues.set(
          name,
          previous.then(() => gate),
        );
        await previous;
        try {
          await Promise.resolve();
          return await callback();
        } finally {
          release();
        }
      },
    };

    let seq = 0;
    const mintAttemptId = () => `ser-${++seq}`;
    const tabA = createMutationAttemptStore({
      storage: sharedLocal,
      locks: mockLocks,
      mintAttemptId,
    });
    const tabB = createMutationAttemptStore({
      storage: sharedLocal,
      locks: mockLocks,
      mintAttemptId,
    });
    const input = { action: "create", entity: "task", data: { title: "Lock" } };

    const a1 = await tabA.acquire("entity.mutate", input);
    const b1 = await tabB.acquire("entity.mutate", input);
    const b1Twin = await tabB.acquire("entity.mutate", input);
    expect(a1.attemptId).toBe("ser-1");
    expect(b1.attemptId).toBe("ser-1");
    expect(b1Twin.attemptId).toBe("ser-1");

    // Tab A confirms ser-1 and re-acquires ser-2 while stale Tab B handles concurrently
    // run markUncertain() and clear() against the exact same Web Lock.
    const a2Promise = a1
      .confirm()
      .then(() => tabA.acquire("entity.mutate", input));
    const [a2] = await Promise.all([
      a2Promise,
      b1.markUncertain(),
      b1Twin.clear(),
    ]);

    expect(a2.attemptId).toBe("ser-2");
    expect(tabA.get("entity.mutate", input)).toMatchObject({
      attemptId: "ser-2",
      status: "pending",
    });
    // Every acquire/confirm/markUncertain/clear serialized through the single store-wide lock.
    expect(lockCalls.length).toBeGreaterThanOrEqual(7);
    expect([...new Set(lockCalls)]).toEqual(["cubby:mutation-attempt:store"]);

    // noteRetry() must NEVER downgrade `"uncertain"` back to `"pending"`.
    await a2.pauseForRetry();
    expect(tabA.get("entity.mutate", input)?.status).toBe("uncertain");
    await a2.noteRetry();
    expect(tabA.get("entity.mutate", input)).toMatchObject({
      attemptId: "ser-2",
      status: "uncertain",
      dispatchCount: 2,
    });
    await a2.confirm();
  });

  it("persists uncertain when another tab resumes a pending key so Tab 1 clear() on 401 keeps K1 intact for Tab 2", async () => {
    const sharedLocal = createMemoryStorage();
    const queues = new Map<string, Promise<unknown>>();
    const mockLocks = {
      async request<T>(
        name: string,
        callback: () => Promise<T> | T,
      ): Promise<T> {
        const previous = queues.get(name) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        queues.set(
          name,
          previous.then(() => gate),
        );
        await previous;
        try {
          await Promise.resolve();
          return await callback();
        } finally {
          release();
        }
      },
    };

    let seq = 0;
    const mintAttemptId = () => `cross-${++seq}`;
    const tab1 = createMutationAttemptStore({
      storage: sharedLocal,
      locks: mockLocks,
      mintAttemptId,
    });
    const tab2 = createMutationAttemptStore({
      storage: sharedLocal,
      locks: mockLocks,
      mintAttemptId,
    });
    const input = {
      action: "create",
      entity: "task",
      data: { title: "Cross-tab 401" },
    };

    const h1 = await tab1.acquire("entity.mutate", input);
    expect(h1.attemptId).toBe("cross-1");
    expect(h1.wasUncertain).toBe(false);
    expect(tab1.get("entity.mutate", input)).toMatchObject({
      attemptId: "cross-1",
      status: "pending",
      dispatchCount: 1,
    });

    // Tab 2 concurrently resumes cross-1 from shared localStorage.
    const h2 = await tab2.acquire("entity.mutate", input);
    expect(h2.attemptId).toBe("cross-1");
    expect(h2.reused).toBe(true);
    expect(h2.wasUncertain).toBe(true);
    expect(tab2.get("entity.mutate", input)).toMatchObject({
      attemptId: "cross-1",
      status: "uncertain",
      dispatchCount: 2,
    });

    // Tab 1 receives 401 and calls clear() while Tab 2 is still in flight;
    // because Tab 2 persisted status: "uncertain", cross-1 stays intact in storage.
    await h1.clear();
    expect(tab2.get("entity.mutate", input)).toMatchObject({
      attemptId: "cross-1",
      status: "uncertain",
    });

    // Tab 2 confirms cross-1 once its request succeeds.
    await h2.confirm();
    expect(tab2.get("entity.mutate", input)).toBeNull();
  });
});
