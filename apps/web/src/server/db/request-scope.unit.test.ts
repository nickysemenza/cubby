import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { withDirectAnswer } from "~/server/ai/direct-answer";
import { afterResponse, runWithExecutionCtx } from "~/server/cf-env";

import {
  createDatabase,
  type DatabaseClient,
  type DatabaseRuntime,
} from "./database-runtime";
import {
  getRequestDbScope,
  withInvocationDb,
  withInvocationDbReleased,
  withRequestDb,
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
      scope.runtime = held;
      const result = await withInvocationDbReleased(async () => {
        events.push("rpc");
        expect(scope.runtime).toBeUndefined();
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

  it("lets withDirectAnswer store its Answer on a fresh pool after produce releases the old one", async () => {
    let created = 0;
    let inserts = 0;

    function makeRuntime(): DatabaseRuntime {
      let ended = false;
      created += 1;
      const client = fromPartial<DatabaseClient>({
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => {
                if (ended)
                  throw new Error(
                    "Cannot use a pool after calling end on the pool",
                  );
                return [];
              },
            }),
          }),
        }),
        insert: () => ({
          values: () => ({
            onConflictDoNothing: () => ({
              returning: async () => {
                if (ended)
                  throw new Error(
                    "Cannot use a pool after calling end on the pool",
                  );
                inserts += 1;
                return [{ inputHash: "synthetic" }];
              },
            }),
          }),
        }),
      });
      return {
        client,
        withConnection: (fn) => fn(client),
        close: async () => {
          ended = true;
        },
      };
    }

    const db = createDatabase(() => {
      const scope = getRequestDbScope();
      if (!scope) throw new Error("missing scope");
      return (scope.runtime ??= makeRuntime());
    });

    await withInvocationDb(connection, async () => {
      const result = await withDirectAnswer(
        db,
        {
          feature: "purchase-agent-turn",
          producer: "model",
          promptVersion: "1",
          policy: { model: "synthetic", tier: "fast" },
          input: z.object({ prompt: z.string() }),
          output: z.object({ reply: z.string() }),
          produce: async () =>
            withInvocationDbReleased(async () => ({
              output: { reply: "stored-on-fresh-pool" },
            })),
        },
        { prompt: "hello" },
      );
      expect(result).toEqual({ reply: "stored-on-fresh-pool" });
    });

    expect(created).toBe(2);
    expect(inserts).toBe(1);
  });
});

describe("withRequestDb", () => {
  it("closes a lazily opened runtime on HTTP 101 upgrades while returning the exact original Response", async () => {
    const events: string[] = [];
    let scope: ReturnType<typeof getRequestDbScope>;
    const upgradeResponse = fromPartial<Response>({ status: 101 });

    const returned = await withRequestDb(
      { connectionString: "postgresql://interactive.example/cubby" },
      async () => {
        scope = getRequestDbScope();
        scope!.runtime = fromPartial<DatabaseRuntime>({
          close: async () => {
            events.push("closed");
          },
        });
        return upgradeResponse;
      },
    );

    expect(returned).toBe(upgradeResponse);
    expect(events).toEqual(["closed"]);
    expect(scope?.closed).toBe(true);
    expect(scope?.runtime).toBeUndefined();
  });

  it("defers HTTP 101 runtime close until waitUntil work settles without wrapping the Response", async () => {
    const waitUntil: Promise<unknown>[] = [];
    const deferred = Promise.withResolvers<void>();
    const events: string[] = [];
    let scope: ReturnType<typeof getRequestDbScope>;
    const upgradeResponse = fromPartial<Response>({ status: 101 });

    const returned = await runWithExecutionCtx(
      { waitUntil: (task) => waitUntil.push(task) },
      () =>
        withRequestDb(
          { connectionString: "postgresql://interactive.example/cubby" },
          async () => {
            scope = getRequestDbScope();
            scope!.runtime = fromPartial<DatabaseRuntime>({
              close: async () => {
                events.push("closed");
              },
            });
            await afterResponse(async () => {
              await deferred.promise;
              events.push("afterResponse");
            });
            return upgradeResponse;
          },
        ),
    );

    expect(returned).toBe(upgradeResponse);
    expect(events).toEqual([]);
    expect(scope?.closed).toBeUndefined();
    deferred.resolve();
    await Promise.all(waitUntil);
    expect(events).toEqual(["afterResponse", "closed"]);
    expect(scope?.closed).toBe(true);
  });
});
