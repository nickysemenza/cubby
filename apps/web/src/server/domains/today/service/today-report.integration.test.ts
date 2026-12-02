import { parseEntityId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { todayNeedsYouInput } from "~/contracts/today.contract";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { financialAccount } from "~/server/db/schema";
import {
  accountAliasPrefix,
  keepAccountAlias,
} from "~/server/domains/financial-account/repo/account-alias-claims";
import { externalAlias } from "~/server/domains/financial-transaction/policy/statement-account";
import { needsYou, reconcileNow } from "~/server/kernel/api";

import { readTodayNeedsYou } from "./today-report";

describe("Today report", () => {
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
      await reconcileNow(ctx.db, [
        {
          kind: "bankEvent",
          key: accountAliasPrefix + externalAlias("synthetic", key),
        },
      ]);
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

    const read = (
      memberPartyId: typeof mine.id,
      raw: z.input<typeof todayNeedsYouInput> = {},
    ) =>
      readTodayNeedsYou({
        db: ctx.db,
        memberPartyId,
        input: todayNeedsYouInput.parse(raw),
        now: new Date("2026-03-01T12:00:00Z"),
      });

    const first = await read(mine.id);
    const theirs = await read(other.id);
    expect(first.rows.filter((row) => row.kind === "member_hold")).toHaveLength(
      1,
    );
    expect(
      theirs.rows.filter((row) => row.kind === "member_hold"),
    ).toHaveLength(1);
    expect(first.counts.member_hold).toBe(1);
    expect(theirs.counts.member_hold).toBe(1);
    expect(first.rows[0]?.id).not.toBe(theirs.rows[0]?.id);

    const ids = first.rows.map((row) => row.id);
    expect(ids).not.toContain(`overdue_task:${earlier.output.id}`);
    expect(ids).not.toContain(`overdue_task:${later.output.id}`);
    expect((await read(mine.id)).rows.map((row) => row.id)).toEqual(ids);
    const filtered = await read(mine.id, {
      kind: ["member_hold"],
      limit: 1,
    });
    expect(filtered.rows.map((row) => row.id)).toEqual(
      first.rows
        .filter((row) => row.kind === "member_hold")
        .map((row) => row.id),
    );
    expect(filtered.total).toBe(1);
    expect(filtered.nextCursor).toBeNull();
    const [question] = (await needsYou(ctx.db, { memberPartyId: mine.id }))
      .items;
    const [keeper, released] = question?.actions ?? [];
    if (!keeper?.value || !keeper.subject || !released?.subject)
      throw new Error("Synthetic claimant group did not show both Accounts");
    await keepAccountAlias(
      ctx.db,
      ctx.actor,
      mine.id,
      keeper.value,
      parseEntityId(
        "financialAccount",
        keeper.subject.slice("financialAccount:".length),
      ),
    );
    expect((await read(mine.id)).counts.member_hold).toBe(0);
    const ownAccounts = await getDb(ctx.db)
      .select()
      .from(financialAccount)
      .where(eq(financialAccount.ledgerPartyId, mine.id));
    expect(ownAccounts).toHaveLength(2);
    expect(
      ownAccounts.map((account) => account.sourceAliases.length).sort(),
    ).toEqual([0, 1]);
    expect((await read(other.id)).counts.member_hold).toBe(1);
  });
});
