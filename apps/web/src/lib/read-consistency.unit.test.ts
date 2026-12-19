import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();
  get length() {
    return this.store.size;
  }
  clear() {
    this.store.clear();
  }
  getItem(key: string) {
    return this.store.get(key) ?? null;
  }
  key(index: number) {
    return [...this.store.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.store.delete(key);
  }
  setItem(key: string, value: string) {
    this.store.set(key, value);
  }
}

const sampleSchema = z.object({ count: z.number() });

describe("shell badge read-consistency snapshots", () => {
  let storage: MemoryStorage;
  let cookieJar = "";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z"));
    storage = new MemoryStorage();
    cookieJar = "";
    vi.stubGlobal("window", { sessionStorage: storage });
    vi.stubGlobal("document", {
      get cookie() {
        return cookieJar;
      },
      set cookie(value: string) {
        cookieJar = value.split(";", 1)[0] ?? "";
      },
    });
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("isolates snapshots across authenticated sessions even when the write cookie is empty", async () => {
    const mod = await import("./read-consistency");

    // Fails closed before authenticated actor identity is bound.
    const unauthedAttempt = mod.beginShellBadgeSnapshot(
      "dashboard.counts",
      undefined,
      Date.now(),
    );
    expect(unauthedAttempt).toBeNull();
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();

    // Session A persists a snapshot with an empty write cookie.
    mod.setShellBadgeActorScope("user-a");
    const attemptA = mod.beginShellBadgeSnapshot(
      "dashboard.counts",
      undefined,
      Date.now(),
    );
    expect(attemptA).not.toBeNull();
    mod.commitShellBadgeSnapshot(attemptA!, { count: 42 });
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema)?.data,
    ).toEqual({ count: 42 });

    // Switching directly to Session B in the same tab with an empty write cookie
    // purges Session A's storage and returns no cross-session snapshot.
    mod.setShellBadgeActorScope("user-b");
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();
    expect(storage.length).toBe(0);

    // Signing out clears Session B's entries too.
    const attemptB = mod.beginShellBadgeSnapshot(
      "dashboard.counts",
      undefined,
      Date.now(),
    );
    mod.commitShellBadgeSnapshot(attemptB!, { count: 7 });
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema)?.data,
    ).toEqual({ count: 7 });
    mod.setShellBadgeActorScope(null);
    expect(storage.length).toBe(0);
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();
  });

  it("persists the write barrier across reload and rejects pre-barrier fetches", async () => {
    const beforeReload = await import("./read-consistency");
    beforeReload.setShellBadgeActorScope("user-a");

    // A live fetch starts before a write.
    const preWriteAttempt = beforeReload.beginShellBadgeSnapshot(
      "dashboard.counts",
      undefined,
      Date.now(),
    );
    expect(preWriteAttempt).not.toBeNull();
    beforeReload.commitShellBadgeSnapshot(preWriteAttempt!, { count: 10 });
    expect(
      beforeReload.readShellBadgeSnapshot("dashboard.counts", sampleSchema)
        ?.data,
    ).toEqual({ count: 10 });

    // A write clears snapshots and persists a monotonic write barrier.
    vi.advanceTimersByTime(100);
    beforeReload.noteBadgeWrite();
    expect(
      beforeReload.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();

    // A late response from the pre-write fetch cannot re-persist stale data.
    vi.advanceTimersByTime(50);
    beforeReload.commitShellBadgeSnapshot(preWriteAttempt!, { count: 10 });
    expect(
      beforeReload.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();

    // Simulate a full page reload (fresh module memory, preserved sessionStorage).
    vi.resetModules();
    const afterReload = await import("./read-consistency");
    const preWriteBarrier = beforeReload.badgeFreshReadAfter();
    expect(afterReload.badgeFreshReadAfter()).toBe(0);

    // Binding the same actor restores the unexpired persisted barrier into
    // `freshReadAfter`, so `badgeMayBeStale()` stays true for scheduled catch-up.
    const syntheticQuery = {};
    afterReload.setShellBadgeActorScope("user-a");
    expect(afterReload.badgeFreshReadAfter()).toBe(preWriteBarrier);
    expect(afterReload.badgeMayBeStale(syntheticQuery)).toBe(true);

    // A fetch started before the persisted barrier expires still cannot persist.
    const duringBarrier = afterReload.beginShellBadgeSnapshot(
      "dashboard.counts",
      undefined,
      Date.now(),
    );
    afterReload.commitShellBadgeSnapshot(duringBarrier!, { count: 11 });
    expect(
      afterReload.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();

    // Switching to another actor clears `freshReadAfter` for the new session.
    expect(afterReload.setShellBadgeActorScope("user-b")).toBe(true);
    expect(afterReload.badgeFreshReadAfter()).toBe(0);
    expect(afterReload.badgeMayBeStale(syntheticQuery)).toBe(false);

    // Re-bind user-a after advancing past the persisted write barrier (75s window)
    // and verify fresh fetches persist cleanly.
    afterReload.setShellBadgeActorScope("user-a");
    vi.advanceTimersByTime(80_000);
    const postBarrier = afterReload.beginShellBadgeSnapshot(
      "dashboard.counts",
      undefined,
      Date.now(),
    );
    afterReload.commitShellBadgeSnapshot(postBarrier!, { count: 12 });
    expect(
      afterReload.readShellBadgeSnapshot("dashboard.counts", sampleSchema)
        ?.data,
    ).toEqual({ count: 12 });
  });

  it("keeps machinery.backgroundWork out of server isShellBadgeRead while enabling client snapshot eligibility for shell summaries", async () => {
    const mod = await import("./read-consistency");
    expect(mod.isShellBadgeRead("machinery.backgroundWork", {})).toBe(false);
    expect(
      mod.isShellBadgeRead("machinery.backgroundWork", { limit: 50 }),
    ).toBe(false);
    expect(
      mod.isShellBadgeKey([
        "operation",
        "machinery.backgroundWork",
        { input: { limit: 50 } },
      ]),
    ).toBe(false);
    expect(mod.isShellBadgeSnapshotRead("machinery.backgroundWork", {})).toBe(
      true,
    );
    expect(
      mod.isShellBadgeSnapshotRead("machinery.backgroundWork", { limit: 50 }),
    ).toBe(true);
    expect(
      mod.isShellBadgeSnapshotKey([
        "operation",
        "machinery.backgroundWork",
        { input: { limit: 50 } },
      ]),
    ).toBe(true);
    expect(
      mod.isShellBadgeSnapshotRead("machinery.backgroundWork", {
        groupKey: "0123456789abcdef0123456789abcdef",
        limit: 50,
      }),
    ).toBe(false);
    expect(
      mod.isShellBadgeSnapshotRead("machinery.backgroundWork", {
        itemId: "0123456789abcdef0123456789abcdef",
        limit: 50,
      }),
    ).toBe(false);
  });
});
