import { describe, expect, it } from "vitest";

import { afterResponse, runWithExecutionCtx } from "~/server/cf-env";

import type { DatabaseRuntime } from "./database-runtime";
import {
  getRequestDbScope,
  withInvocationDb,
  withInvocationDbReleased,
} from "./request-scope";

const connection = "postgresql://background.example/cubby";

describe("withInvocationDb", () => {
  it("keeps a Durable Object invocation scope open for its afterResponse work", async () => {
    const waitUntil: Promise<unknown>[] = [];
    const deferred = Promise.withResolvers<void>();
    const seen: Array<boolean | undefined> = [];
    let scope: ReturnType<typeof getRequestDbScope>;

    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        withInvocationDb(connection, async () => {
          scope = getRequestDbScope();
          await afterResponse(async () => {
            await deferred.promise;
            seen.push(getRequestDbScope()?.closed);
          });
        }),
    );

    expect(scope?.kind).toBe("background");
    expect(scope?.closed).toBeUndefined();
    deferred.resolve();
    await Promise.all(waitUntil);
    expect(seen).toEqual([undefined]);
    expect(scope?.closed).toBe(true);
  });

  it("closes the scope before returning when no waitUntil work was registered", async () => {
    const waitUntil: Promise<unknown>[] = [];
    let scope: ReturnType<typeof getRequestDbScope>;
    await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        withInvocationDb(connection, async () => {
          scope = getRequestDbScope();
        }),
    );
    expect(scope?.closed).toBe(true);
    expect(waitUntil).toHaveLength(0);
  });

  it("closes the scope before returning outside a Worker execution context", async () => {
    let scope: ReturnType<typeof getRequestDbScope>;
    await withInvocationDb(connection, async () => {
      scope = getRequestDbScope();
    });
    expect(scope?.closed).toBe(true);
  });

  it("closes after deferred work when the invocation throws", async () => {
    const waitUntil: Promise<unknown>[] = [];
    const deferred = Promise.withResolvers<void>();
    const seen: Array<boolean | undefined> = [];
    let scope: ReturnType<typeof getRequestDbScope>;
    await expect(
      runWithExecutionCtx({ waitUntil: (task) => waitUntil.push(task) }, () =>
        withInvocationDb(connection, async () => {
          scope = getRequestDbScope();
          await afterResponse(async () => {
            await deferred.promise;
            seen.push(getRequestDbScope()?.closed);
          });
          throw new Error("invocation failed");
        }),
      ),
    ).rejects.toThrow("invocation failed");
    deferred.resolve();
    await Promise.all(waitUntil);
    expect(seen).toEqual([undefined]);
    expect(scope?.closed).toBe(true);
  });
});

describe("withInvocationDbReleased", () => {
  it("closes the held pool before the long await and keeps the scope open for a fresh one", async () => {
    const events: string[] = [];
    await withInvocationDb(connection, async () => {
      const scope = getRequestDbScope()!;
      const held = {
        close: async () => {
          events.push("closed");
        },
      } as unknown as DatabaseRuntime;
      scope.runtimes.strong = held;
      const result = await withInvocationDbReleased(async () => {
        events.push("rpc");
        expect(scope.runtimes).toEqual({});
        expect(scope.closed).toBeUndefined();
        return 42;
      });
      expect(result).toBe(42);
    });
    expect(events).toEqual(["closed", "rpc"]);
  });

  it("runs the work unchanged outside a background scope", async () => {
    await expect(withInvocationDbReleased(async () => "ok")).resolves.toBe(
      "ok",
    );
  });
});
