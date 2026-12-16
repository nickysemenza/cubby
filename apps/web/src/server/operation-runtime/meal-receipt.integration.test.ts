import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { getDb } from "~/server/db/helpers/core";
import { meal } from "~/server/db/schema";
import { createMealWithEntityId } from "~/server/domains/meal/repo/crud";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { executeOperation } from "./operation.server";

describe("meal operation receipts", () => {
  const ctx = withTestDb("mcp");
  const rows = (name: string) =>
    getDb(ctx.db).select({ id: meal.id }).from(meal).where(eq(meal.name, name));

  it("commits a concurrent retry once and rejects changed input", async () => {
    const call = (name: string) => {
      const principal = systemPrincipal(
        requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        ),
      );
      return executeOperation({
        operation: { id: "meal.testReceipt", kind: "mutation" },
        type: "mutation",
        input: { name, idempotencyKey: "retry-one-cook" },
        inputSchema: z.object({ name: z.string(), idempotencyKey: z.string() }),
        outputSchema: z.object({ id: z.string() }),
        request: {
          principal,
          headers: new Headers(),
          signal: new AbortController().signal,
        },
        run: async (context, input) => {
          const result = await createMealWithEntityId(
            context.db,
            buildEntity("meal", {
              date: "2026-03-21",
              name: input.name,
            }),
            context.actorContext,
          );
          return { id: result.output.id };
        },
      });
    };
    const name = "Synthetic shared lunch";
    const [first, retry] = await Promise.all([call(name), call(name)]);
    expect(first).toMatchObject({ ok: true });
    expect(retry).toEqual(first);
    expect(await call(name)).toEqual(first);
    expect(await call("Changed lunch")).toMatchObject({
      ok: false,
      error: { reason: "RUN_OPERATION_REPLAY_CONFLICT" },
    });
    expect(await rows(name)).toHaveLength(1);
    expect(await rows("Changed lunch")).toHaveLength(0);
  });

  it("rolls back meal creation when an image cannot be resolved", async () => {
    const name = "Synthetic photo lunch";
    await expect(
      createMealWithEntityId(
        ctx.db,
        buildEntity("meal", {
          date: "2026-03-21",
          name,
          pendingImageIds: [parseShortcodeFor("image", "IMG-7Q2X")],
        }),
        ctx.actor,
      ),
    ).rejects.toThrow(/image not found/iu);
    expect(await rows(name)).toHaveLength(0);
  });
});
