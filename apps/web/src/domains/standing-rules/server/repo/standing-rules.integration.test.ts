import { spendingCategoryShortcode } from "@cubby/schemas/identifiers";
import {
  standingRuleDomainSchema,
  standingRuleStatusSchema,
} from "@cubby/schemas/standing-rule";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";

import {
  approveStandingRule,
  createStandingRule,
  listStandingRules,
  loadActiveStandingRules,
} from "./standing-rules";

describe("Standing Rule writes", () => {
  const ctx = withTestDb();
  const draft = {
    label: "Synthetic stationery rule",
    match: { domain: "purchase", merchantPattern: "Stationery" },
    outcome: { domain: "purchase" },
    status: "proposed",
  } as const;

  it("rejects a purchase rule pointing at a missing spending category", async () => {
    await expect(
      createStandingRule(
        ctx.db,
        {
          ...draft,
          outcome: {
            domain: "purchase",
            spendingCategoryId: spendingCategoryShortcode.parse("SPC-ZZZZZ"),
          },
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringContaining("SPC-ZZZZZ"),
    });
    expect(await listStandingRules(ctx.db, { domain: "purchase" })).toEqual([]);
  });

  it("ignores persisted rules whose match, outcome and row disagree on domain", async () => {
    const valid = await createStandingRule(
      ctx.db,
      { ...draft, status: "active" },
      ctx.actor,
    );
    const wrongOutcome = await createStandingRule(
      ctx.db,
      { ...draft, status: "active" },
      ctx.actor,
    );
    const wrongRow = await createStandingRule(
      ctx.db,
      { ...draft, status: "active" },
      ctx.actor,
    );
    const db = getDb(ctx.db);
    await db.execute(sql`
      UPDATE "StandingRule" SET outcome = ${JSON.stringify({ domain: "finance", kind: "purchase" })}::jsonb
      WHERE shortcode = ${wrongOutcome.shortcode}
    `);
    await db.execute(sql`
      UPDATE "StandingRule" SET domain = ${standingRuleDomainSchema.enum.finance}
      WHERE shortcode = ${wrongRow.shortcode}
    `);

    const listed = await listStandingRules(ctx.db, {});
    expect(listed.map((rule) => rule.shortcode)).toEqual([valid.shortcode]);
    expect(await loadActiveStandingRules(ctx.db, "finance")).toEqual([]);
    expect(await loadActiveStandingRules(ctx.db, "purchase")).toMatchObject([
      { shortcode: valid.shortcode, status: "active" },
    ]);
  });

  it("rolls back lifecycle changes that cannot write their Decision, then retries", async () => {
    const created = await createStandingRule(ctx.db, draft, ctx.actor);
    const db = getDb(ctx.db);
    await db.execute(sql`
      ALTER TABLE "Decision" ADD CONSTRAINT synthetic_approval_failure
      CHECK (value->>'status' IS DISTINCT FROM '${sql.raw(standingRuleStatusSchema.enum.active)}') NOT VALID
    `);
    try {
      await expect(
        approveStandingRule(ctx.db, { id: created.id }, ctx.actor),
      ).rejects.toMatchObject({
        cause: { code: "23514", constraint: "synthetic_approval_failure" },
      });
      expect(
        await listStandingRules(ctx.db, { domain: "purchase" }),
      ).toMatchObject([{ id: created.id, status: "proposed" }]);
    } finally {
      await db.execute(
        sql`ALTER TABLE "Decision" DROP CONSTRAINT synthetic_approval_failure`,
      );
    }
    await expect(
      approveStandingRule(ctx.db, { id: created.id }, ctx.actor),
    ).resolves.toMatchObject({ id: created.id, status: "active" });
    await expect(
      approveStandingRule(ctx.db, { id: created.id }, ctx.actor),
    ).resolves.toMatchObject({ id: created.id, status: "active" });
  });
});
