import { describe, expect, it, vi } from "vite-plus/test";

import { createSingleFlightCache } from "./single-flight-cache";

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const setup = (cacheable: (value: string) => boolean = () => true) => {
  let clock = 1_000;
  const cache = createSingleFlightCache<string>({
    ttlMs: 60_000,
    maxEntries: 2,
    cacheable,
    now: () => clock,
  });
  return {
    cache,
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

describe("single-flight cache", () => {
  it("runs one load for concurrent callers of the same key", async () => {
    const { cache } = setup();
    const gate = deferred<string>();
    const load = vi.fn(() => gate.promise);

    const callers = Array.from({ length: 5 }, () => cache.run("page", load));
    await Promise.resolve();
    gate.resolve("synthetic page");

    expect(await Promise.all(callers)).toEqual(
      Array.from({ length: 5 }, () => "synthetic page"),
    );
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("lets one caller abandon its wait without cancelling the others", async () => {
    const { cache } = setup();
    const gate = deferred<string>();
    let shared: AbortSignal | undefined;
    const load = vi.fn((signal: AbortSignal) => {
      shared = signal;
      return gate.promise;
    });
    const leaving = new AbortController();

    const left = cache.run("page", load, { signal: leaving.signal });
    const stays = cache.run("page", load);
    await Promise.resolve();
    leaving.abort(new Error("caller went away"));

    await expect(left).rejects.toThrow("caller went away");
    expect(shared?.aborted).toBe(false);
    gate.resolve("synthetic page");
    await expect(stays).resolves.toBe("synthetic page");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("cancels the shared load once every waiter has left, and starts afresh", async () => {
    const { cache } = setup();
    let shared: AbortSignal | undefined;
    const load = vi.fn((signal: AbortSignal) => {
      shared = signal;
      return new Promise<string>(() => undefined);
    });
    const first = new AbortController();

    const abandoned = cache.run("page", load, { signal: first.signal });
    await Promise.resolve();
    first.abort(new Error("gone"));
    await expect(abandoned).rejects.toThrow("gone");
    expect(shared?.aborted).toBe(true);

    const retry = vi.fn(async () => "synthetic page");
    await expect(cache.run("page", retry)).resolves.toBe("synthetic page");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("never keeps a failure", async () => {
    const { cache } = setup();
    const failing = vi.fn(async () => {
      throw new Error("synthetic outage");
    });

    await expect(
      Promise.all([cache.run("page", failing), cache.run("page", failing)]),
    ).rejects.toThrow("synthetic outage");
    expect(failing).toHaveBeenCalledTimes(1);

    const recovered = vi.fn(async () => "synthetic page");
    await expect(cache.run("page", recovered)).resolves.toBe("synthetic page");
    expect(recovered).toHaveBeenCalledTimes(1);
  });

  it("serves a kept value within its TTL and reloads after it", async () => {
    const { cache, advance } = setup();
    const load = vi.fn(async () => "synthetic page");

    await cache.run("page", load);
    advance(59_000);
    await cache.run("page", load);
    expect(load).toHaveBeenCalledTimes(1);

    advance(1_000);
    await cache.run("page", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("answers an already-aborted caller from the cache", async () => {
    const { cache } = setup();
    await cache.run("page", async () => "synthetic page");
    const aborted = AbortSignal.abort(new Error("late"));
    await expect(
      cache.run("page", async () => "unused", { signal: aborted }),
    ).resolves.toBe("synthetic page");
    await expect(
      cache.run("other", async () => "unused", { signal: aborted }),
    ).rejects.toThrow("late");
  });

  it("keeps nothing for uncacheable callers or values", async () => {
    const { cache } = setup((value) => value !== "refused");
    const load = vi.fn(async () => "synthetic page");
    await cache.run("private", load, { cache: false });
    await cache.run("private", load, { cache: false });
    expect(load).toHaveBeenCalledTimes(2);

    const refused = vi.fn(async () => "refused");
    await cache.run("page", refused);
    await cache.run("page", refused);
    expect(refused).toHaveBeenCalledTimes(2);
  });

  it("evicts the least recently used entry beyond its bound", async () => {
    const { cache } = setup();
    const load = vi.fn(async () => "synthetic page");
    await cache.run("a", load);
    await cache.run("b", load);
    await cache.run("a", load);
    await cache.run("c", load);
    expect(load).toHaveBeenCalledTimes(3);

    await cache.run("a", load);
    expect(load).toHaveBeenCalledTimes(3);
    await cache.run("b", load);
    expect(load).toHaveBeenCalledTimes(4);
  });
});
