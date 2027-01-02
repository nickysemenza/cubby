import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { entityIdentity, product, run, runOperation } from "~/server/db/schema";

import { runChecks } from "./run";

describe("runChecks canonical entity resolution", () => {
  const ctx = withTestDb();

  it("follows merge chains longer than 4 hops when verifying Run outcomes", async () => {
    const chain = [];
    for (let i = 0; i < 6; i++) {
      chain.push(
        await insertFieldsFixture(ctx.db, "product", {
          name: `Synthetic chain product ${i}`,
        }),
      );
    }

    // Build a 5-hop merge chain: chain[0] -> chain[1] -> ... -> chain[5] (live survivor).
    const now = new Date();
    for (let i = 0; i < 5; i++) {
      const loser = chain[i]!;
      const next = chain[i + 1]!;
      await getDb(ctx.db)
        .update(product)
        .set({ deletedAt: now })
        .where(eq(product.id, loser.id));
      await getDb(ctx.db)
        .update(entityIdentity)
        .set({ deletedAt: now, mergedIntoId: next.id })
        .where(eq(entityIdentity.id, loser.id));
    }

    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "product_enrichment",
      trigger: "manual",
      execution: false,
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", startedAt: now, endedAt: now })
      .where(eq(run.id, runId));
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId,
        operationId: "synthetic-target-outcome-5hop",
        kind: "target_outcome",
        inputFingerprint: "a".repeat(64),
        state: "completed",
        completedAt: now,
        result: {
          target: {
            entityKind: "product",
            entityId: chain[0]!.id,
            state: "completed",
            outcome: "updated",
            completedAt: now.toISOString(),
            diff: { name: "Synthetic chain product 5" },
          },
        },
      });

    const [evaluated] = await runChecks.evaluate(ctx.db, [runId]);
    expect(evaluated?.checks.run_target_outcomes).toBe("pass");
  });
});
