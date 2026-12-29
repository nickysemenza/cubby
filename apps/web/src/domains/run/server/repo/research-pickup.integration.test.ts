import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { publicManualPickup, run } from "~/server/db/schema";

import {
  queuePublicManualPickup,
  setPublicManualPickup,
} from "./research-pickup";

describe("public manual replacement pickup", () => {
  const ctx = withTestDb();
  const identity = { brand: "Synthetic Tools", model: "EX-100" };
  const runner = {
    fingerprint: "synthetic-runner",
    catalogBase: new URL("https://manuals.example.com/public/"),
  };

  it.each([
    { status: "cancelled" as const },
    { retiredAt: new Date("2026-01-01T00:00:00Z") },
    { deletedAt: new Date("2026-01-01T00:00:00Z") },
  ])("replaces a stale pickup with Run state %j", async (closed) => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic member",
      userId: ctx.actor.userId,
    });
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: identity.brand,
    });
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic tool",
      brandId: brand.id,
      model: identity.model,
    });
    await setPublicManualPickup(ctx.db, ctx.actor.userId, runner, true);
    const queue = () =>
      queuePublicManualPickup(
        ctx.db,
        ctx.actor,
        runner,
        item.shortcode,
        identity,
      );
    const original = await queue();
    expect(original).toEqual(expect.any(String));
    const database = getDb(ctx.db);
    const [previous] = await database
      .update(run)
      .set(closed)
      .where(eq(run.shortcode, original!))
      .returning({ id: run.id, status: run.status });

    const replacement = await queue();
    expect(replacement).toEqual(expect.any(String));
    expect(replacement).not.toBe(original);
    expect(await queue()).toBe(replacement);
    expect(
      await database
        .select({
          status: publicManualPickup.status,
          claim: publicManualPickup.claim,
        })
        .from(publicManualPickup)
        .where(eq(publicManualPickup.runId, previous!.id)),
    ).toEqual([{ status: "manual", claim: null }]);
    expect(
      await database
        .select({ status: run.status })
        .from(run)
        .where(eq(run.id, previous!.id)),
    ).toEqual([{ status: previous!.status }]);
  });
});
