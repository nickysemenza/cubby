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

describe("shell badge sessionStorage snapshots", () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z"));
    storage = new MemoryStorage();
    vi.stubGlobal("window", { sessionStorage: storage });
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("isolates snapshots across authenticated sessions", async () => {
    const mod = await import("./shell-badge-snapshot");

    // Fails closed before authenticated actor identity is bound.
    expect(
      mod.beginShellBadgeSnapshot("dashboard.counts", undefined),
    ).toBeNull();
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();

    // Session A persists a snapshot.
    mod.setShellBadgeActorScope("user-a");
    const attemptA = mod.beginShellBadgeSnapshot("dashboard.counts", undefined);
    expect(attemptA).not.toBeNull();
    mod.commitShellBadgeSnapshot(attemptA!, { count: 42 });
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema)?.data,
    ).toEqual({ count: 42 });

    // Switching directly to Session B purges Session A's storage.
    expect(mod.setShellBadgeActorScope("user-b")).toBe(true);
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();
    expect(storage.length).toBe(0);

    // Signing out clears Session B's entries too.
    const attemptB = mod.beginShellBadgeSnapshot("dashboard.counts", undefined);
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

  it("clears snapshots on write and rejects late pre-write responses while allowing immediate fresh writes", async () => {
    const mod = await import("./shell-badge-snapshot");
    mod.setShellBadgeActorScope("user-a");

    const preWriteAttempt = mod.beginShellBadgeSnapshot(
      "dashboard.counts",
      undefined,
    );
    expect(preWriteAttempt).not.toBeNull();
    mod.commitShellBadgeSnapshot(preWriteAttempt!, { count: 10 });
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema)?.data,
    ).toEqual({ count: 10 });

    // A write clears stored snapshots and advances the epoch.
    mod.invalidateShellBadgeSnapshots();
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();

    // A late response from the pre-write fetch cannot re-persist stale data.
    mod.commitShellBadgeSnapshot(preWriteAttempt!, { count: 10 });
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema),
    ).toBeUndefined();

    // A fresh read started after the write persists immediately (no stale cache window).
    const postWriteAttempt = mod.beginShellBadgeSnapshot(
      "dashboard.counts",
      undefined,
    );
    mod.commitShellBadgeSnapshot(postWriteAttempt!, { count: 11 });
    expect(
      mod.readShellBadgeSnapshot("dashboard.counts", sampleSchema)?.data,
    ).toEqual({ count: 11 });
  });

  it("keeps machinery.backgroundWork eligible for shell badge snapshots", async () => {
    const mod = await import("./shell-badge-snapshot");
    expect(mod.isShellBadgeRead("machinery.backgroundWork", {})).toBe(false);
    expect(
      mod.isShellBadgeSnapshotRead("machinery.backgroundWork", {
        includeItems: true,
        readOnly: true,
      }),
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
