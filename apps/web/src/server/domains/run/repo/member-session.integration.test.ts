import { eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import {
  readResearchBasis,
  recordFieldResearch,
} from "~/server/ai/fields/research-record";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { expireStaleRuns } from "~/server/domains/purchase-import/operations/run-review";
import { resolveForRead } from "~/server/kernel/api";

import {
  completeMemberSessionAssignment,
  heartbeatMemberSession,
  readMemberSession,
  startMemberSession,
} from "./member-session";
import { insertOperation } from "./run-operation";

describe("Member session assignments", () => {
  const ctx = withTestDb();
  it("serializes competing sessions, recovers an expired assignment, and requires a matching receipt for completion", async () => {
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic session vendor",
    });
    const id = vendor.output.id;
    const now = Date.now();
    const start = () =>
      startMemberSession(ctx.db, ctx.actor, [id], async () => true, now);
    const attempts = await Promise.allSettled([start(), start()]);
    const winner = attempts.find((item) => item.status === "fulfilled");
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(attempts.filter((item) => item.status === "rejected")).toHaveLength(
      1,
    );
    if (!winner || winner.status !== "fulfilled")
      throw new Error("No session acquired the record");
    expect(
      (await readMemberSession(ctx.db, ctx.actor, winner.value.run))
        .assignments,
    ).toMatchObject([{ record: id, state: "claimed" }]);
    await expect(
      heartbeatMemberSession(
        ctx.db,
        ctx.actor,
        winner.value.run,
        now + 31 * 60_000,
      ),
    ).rejects.toThrow(/expired/);
    const sweep = await expireStaleRuns(ctx.db, new Date(now + 31 * 60_000));
    expect(sweep.expired).toBeGreaterThanOrEqual(1);
    await expect(
      heartbeatMemberSession(ctx.db, ctx.actor, winner.value.run),
    ).rejects.toThrow(/not running/);
    const replacement = await startMemberSession(
      ctx.db,
      ctx.actor,
      [id],
      async () => true,
      now + 31 * 60_000,
    );
    const [session] = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.shortcode, replacement.run));
    const record = await resolveForRead(ctx.db, id);
    if (!session || !record)
      throw new Error("Synthetic session target missing");
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => false,
      ),
    ).rejects.toThrow(/receipt/);
    await insertOperation(getDb(ctx.db), {
      runId: session.id,
      operationId: "synthetic-outcome",
      kind: "target_outcome",
      inputFingerprint: "synthetic",
      state: "completed",
      result: {
        target: {
          entityId: record.id,
          entityKind: record.entity,
          state: "completed",
        },
      },
    });
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => true,
      ),
    ).rejects.toThrow(/remaining Agent work/);
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => false,
      ),
    ).toEqual({ completed: true, runCompleted: true });
    expect(
      (await readMemberSession(ctx.db, ctx.actor, replacement.run)).assignments,
    ).toMatchObject([{ record: id, state: "completed" }]);
  });
  it("records a matching field-research receipt under the active assignment", async () => {
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic research vendor",
      website: null,
    });
    const id = vendor.output.id;
    const started = await startMemberSession(
      ctx.db,
      ctx.actor,
      [id],
      async () => true,
    );
    const target = {
      entity: "vendor" as const,
      id,
      field: "itemizationExpectation",
    };
    const basis = await readResearchBasis(ctx.db, target);
    const result = await recordFieldResearch(
      ctx.db,
      { ...ctx.actor, oauthClientId: "synthetic-session" },
      {
        ...target,
        run: started.run,
        basis: basis.basis,
        value: "required",
        confidence: 0.9,
        sources: [
          {
            url: "https://synthetic.example.test",
            note: "Synthetic official site",
          },
        ],
        model: "synthetic",
      },
      async () => {},
    );
    expect(result.status).toBe("recorded");
    expect(
      (await readMemberSession(ctx.db, ctx.actor, started.run)).assignments,
    ).toMatchObject([{ record: id, state: "claimed" }]);
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        started.run,
        id,
        async () => false,
      ),
    ).toEqual({ completed: true, runCompleted: true });
  });
});
