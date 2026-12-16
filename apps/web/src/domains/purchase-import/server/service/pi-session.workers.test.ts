import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry,
  Harness,
  ProviderDoc,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { fromAny, fromPartial } from "@total-typescript/shoehorn";
import { PiHarness } from "agents/harness/pi";
import type { LifecycleServices } from "agents/lifecycle";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

class DurableMemoryStorage extends MemoryStorage {
  failReads = false;
  closeGate = Promise.resolve();

  override async conversation(
    ...args: Parameters<MemoryStorage["conversation"]>
  ) {
    if (this.failReads) throw new Error("Synthetic storage read failure");
    return super.conversation(...args);
  }

  // Like the Durable Object adapter, closing a handle leaves the database intact.
  override async close() {
    await this.closeGate;
  }
}

const context = BACKGROUND_CONTEXT;

class TestPiHarness extends PiHarness {
  // Exercise the real cache while isolating its Cloudflare lifecycle seam.
  // agents ≥0.32 wake errors emit on lifecycle.events; keep a no-op bus.
  override get lifecycle(): LifecycleServices {
    return fromPartial({
      ready: async () => {},
      storage: {},
      events: { emit: () => {} },
    });
  }
}

function host(storage: DurableMemoryStorage, opened = (_pi: Harness) => {}) {
  const harness = new TestPiHarness({
    harness: async ({ context, onWake }) => {
      const pi = await Harness.open(
        storage,
        { models: createModels(), registry: createRegistry(), onWake },
        context,
      );
      opened(pi);
      return pi;
    },
  });
  vi.spyOn(SqliteStorage, "open").mockResolvedValue(fromPartial(storage));
  return harness;
}

// pi-durable ≥1.5 serves an opened conversation from memory, so the failed
// read must name one it has not loaded.
const uncached = (id: ConversationId) =>
  fromAny<ConversationId, number>(id + 1);

afterEach(() => vi.restoreAllMocks());

describe("pi session recovery", () => {
  it("retains persisted provider identity after disposing and reopening a failed session", async () => {
    const storage = new DurableMemoryStorage();
    const harness = host(storage);
    const first = await harness.pi();
    const root = await first.root(context);
    const provider = await first.snapshot(ProviderDoc, root.id, context);
    expect(provider?.sessionId).toBeTruthy();
    storage.failReads = true;
    await expect(
      first.conversation(uncached(root.id), context),
    ).rejects.toThrow("Synthetic storage read failure");
    await first.closed;
    storage.failReads = false;
    await harness.dispose();
    const second = await harness.pi();
    expect(second === first).toBe(false);
    expect(await second.snapshot(ProviderDoc, root.id, context)).toEqual(
      provider,
    );
    await harness.dispose();
  });

  it("retains a replacement after failed startup finishes closing", async () => {
    const storage = new DurableMemoryStorage();
    const close = Promise.withResolvers<void>();
    storage.closeGate = close.promise;
    let first: Harness | undefined;
    const harness = host(storage, (pi) => {
      first ??= pi;
      // Fail the startup wake after the close listener is installed.
      if (pi === first) {
        vi.spyOn(pi, "wake").mockImplementationOnce(() => {
          throw new Error("Synthetic startup failure");
        });
      }
    });
    await expect(harness.pi()).rejects.toThrow("Synthetic startup failure");
    const entered = Promise.withResolvers<void>();
    const initialize = Promise.withResolvers<void>();
    let storageEntered = false;
    vi.mocked(SqliteStorage.open).mockImplementationOnce(async () => {
      storageEntered = true;
      entered.resolve();
      await initialize.promise;
      return fromPartial(storage);
    });
    // Reopening waits for the failed session to close.
    const replacement = harness.pi();
    await Promise.resolve();
    expect(storageEntered).toBe(false);
    close.resolve();
    await first?.closed;
    await entered.promise;
    initialize.resolve();
    const second = await replacement;
    expect((await harness.pi()) === second).toBe(true);
    expect(await second.root(context)).toBeDefined();
    await harness.dispose();
  });

  it("retains a replacement when a previously opened failed session finishes closing", async () => {
    const storage = new DurableMemoryStorage();
    const harness = host(storage);
    const first = await harness.pi();
    const root = await first.root(context);
    const close = Promise.withResolvers<void>();
    storage.closeGate = close.promise;
    storage.failReads = true;
    await expect(
      first.conversation(uncached(root.id), context),
    ).rejects.toThrow("Synthetic storage read failure");
    storage.failReads = false;
    const disposing = harness.dispose();
    // Reopen waits on the gated close; unblock it before awaiting pi().
    close.resolve();
    const second = await harness.pi();
    await disposing;
    await first.closed;
    expect((await harness.pi()) === second).toBe(true);
    expect(await second.root(context)).toBeDefined();
    await harness.dispose();
  });
});
