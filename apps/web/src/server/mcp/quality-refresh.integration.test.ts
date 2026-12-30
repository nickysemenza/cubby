import { buildActorContext } from "@cubby/schemas/context";
import { scoredEntities } from "@cubby/schemas/data-quality";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { qualitySnapshot } from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";
import { backgroundJobMessageSchema } from "~/server/worker/background-jobs";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import { createMcpServer } from "./server";

describe("Quality refresh", () => {
  const ctx = withTestDb("mcp");
  it("queues only missing or obsolete scores for a direct member", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const send = vi.fn(async (_job: unknown) => {});
    const execute = (agentId: string, input = {}) =>
      withCfEnv(
        fromPartial<Env>({
          BACKGROUND_QUEUE: fromPartial({ send }),
        }),
        () =>
          callMcpTool(
            createMcpServer(),
            "maintenance",
            { action: "refresh_quality", input },
            {
              ...requireActor(
                createTestRequestContext(ctx.db, {
                  auth: { userId: ctx.actor.userId },
                }),
              ),
              actorContext: buildActorContext(ctx.actor.userId, "mcp", {
                oauthClientId: "synthetic",
                agentId,
              }),
            },
          ),
      );
    expect((await execute("member-pi:synthetic")).isError).toBe(true);
    expect(
      (await execute("member-session:synthetic", { force: true })).isError,
    ).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await execute("member-session:synthetic")).structuredContent,
    ).toEqual({ queued: true });
    expect(
      (await execute("member-pi:synthetic", { target: "conversions" })).isError,
    ).toBe(true);
    expect(
      (await execute("member-session:synthetic", { target: "conversions" }))
        .structuredContent,
    ).toEqual({ queued: true });
    expect(send.mock.calls.map(([job]) => job)).toEqual([
      { version: 4, kind: "derived_quality" },
      { version: 4, kind: "derived_conversions" },
    ]);
  });

  it("resumes beyond a full publication page and finishes without scheduling other work", async () => {
    const db = getDb(ctx.db);
    const ids: string[] = [];
    for (let i = 0; i < 201; i++) {
      const row = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic fixture " + i,
      });
      ids.push(row.id);
    }
    const snapshots = () =>
      db
        .select()
        .from(qualitySnapshot)
        .where(inArray(qualitySnapshot.entityId, ids))
        .orderBy(qualitySnapshot.entityId);
    const jobs: unknown[] = [{ kind: "derived_quality", version: 4 }];
    const env = fromPartial<Env>({
      BACKGROUND_QUEUE: fromPartial({
        send: async (job: unknown) => {
          jobs.push(job);
        },
      }),
    });
    const drain = async (firstKind = "derived_quality") => {
      let n = 0;
      while (jobs.length) {
        const job = backgroundJobMessageSchema.parse(jobs.shift());
        expect(job.kind).toBe(n === 0 ? firstKind : "derived_quality");
        await withCfEnv(env, () => executeBackgroundJobV4(ctx.db, job));
        if (++n > scoredEntities.length + 2)
          throw Error("Sweep did not finish");
      }
      return n;
    };
    // Publish the test database's seeded entities before counting deliveries.
    await drain();
    await db
      .delete(qualitySnapshot)
      .where(inArray(qualitySnapshot.entityId, ids));
    jobs.push({ kind: "derived_quality", version: 4 });
    // Multi-page sweep loops both publication pages and the remaining current
    // kinds inside a single queue delivery.
    expect(await drain()).toBe(1);
    const first = await snapshots();
    expect(first).toHaveLength(ids.length);
    jobs.push({ kind: "derived_quality", version: 4 });
    expect(await drain()).toBe(1);
    expect(await snapshots()).toEqual(first);
    const obsolete = first[0]!;
    await db
      .update(qualitySnapshot)
      .set({ rulesVersion: 0 })
      .where(eq(qualitySnapshot.entityId, obsolete.entityId));
    jobs.push({
      kind: "derived_catch_up",
      version: 4,
      cursor: {
        phase: "quality",
        daily: true,
        qualityKind: "product",
        processed: 200,
      },
    });
    expect(await drain("derived_catch_up")).toBe(1);
    const second = await snapshots();
    expect(second[0]?.rulesVersion).toBe(obsolete.rulesVersion);
    expect(second.slice(1)).toEqual(first.slice(1));
  });
});
