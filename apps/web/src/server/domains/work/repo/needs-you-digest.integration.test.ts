import { testUserId } from "@cubby/schemas/testing";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { accountAliasPrefix } from "~/server/domains/financial-account/repo/account-alias-claims";
import { externalAlias } from "~/server/domains/financial-transaction/policy/statement-account";
import { needsYou, reconcileNow } from "~/server/kernel/api";

describe("Needs you digest", () => {
  const ctx = withTestDb();

  it("routes private Account claims to their owner before counting and leaves overdue tasks in their own view", async () => {
    const mine = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Today member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUser = testUserId("synthetic-today-other");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Synthetic Today other",
      email: "today-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Today other",
      kind: "member",
      userId: otherUser,
    });
    for (const [owner, key] of [
      [mine, "synthetic-own"],
      [other, "synthetic-other"],
    ] as const) {
      for (const name of [
        "Synthetic first account",
        "Synthetic second account",
      ]) {
        await insertFieldsFixture(ctx.db, "financialAccount", {
          name,
          identity: { kind: "other" },
          ledgerPartyId: owner.id,
          sourceAliases: [
            {
              source: "synthetic",
              externalAccountId: key,
              alias: "Synthetic claim",
            },
          ],
        });
      }
      const [result] = await reconcileNow(ctx.db, [
        {
          kind: "bankEvent",
          key: accountAliasPrefix + externalAlias("synthetic", key),
        },
      ]);
      expect(result?.gaps).toMatchObject([{ holdKind: "identity_ambiguity" }]);
    }

    const later = await createRepoEntity(ctx, "task", {
      name: "Synthetic later overdue Task",
      due: { start: "2026-02-01", end: null },
      trade: "other",
    });
    const earlier = await createRepoEntity(ctx, "task", {
      name: "Synthetic earlier overdue Task",
      due: { start: "2026-01-01", end: null },
      trade: "other",
    });

    const digest = await needsYou(ctx.db, {
      memberPartyId: mine.id,
      summary: true,
    });
    const full = await needsYou(ctx.db, {
      memberPartyId: mine.id,
      summary: true,
      limit: 50,
    });
    const theirs = await needsYou(ctx.db, {
      memberPartyId: other.id,
      summary: true,
    });
    expect(digest.groups).toEqual(full.groups?.slice(0, 5));
    expect(digest.count).toBe(1);
    expect(theirs.count).toBe(1);
    const group = digest.groups?.[0];
    expect(group?.key).not.toBe(theirs.groups?.[0]?.key);
    const detail = await needsYou(ctx.db, {
      memberPartyId: mine.id,
      cluster: group!.key,
    });
    expect(detail.items).toHaveLength(1);
    expect(detail.items.map((item) => item.shortcode)).not.toContain(
      earlier.output.id,
    );
    expect(detail.items.map((item) => item.shortcode)).not.toContain(
      later.output.id,
    );
  });
});
