import { parseEntityId } from "@cubby/schemas/identifiers";
import { ledgerSourceClaimInput } from "@cubby/schemas/ledger-transfer-fields";
import { createRepoEntity } from "tooling/factories/repo";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, it, expect } from "vite-plus/test";

import { unwrapDb } from "~/server/db/helpers/core";
import { ledgerSourceClaim } from "~/server/db/schema";

import { replaceLedgerSourceClaimSets } from "./ledger-source-claim";
describe("source claim sets", () => {
  const ctx = withTestDb();
  const seed = async (n: number) => {
    const items = [];
    for (let i = 0; i < n; i++) {
      const row = await createRepoEntity(ctx, "expense", {
        trade: "other",
        cost: 10,
      });
      items.push({
        shortcode: row.output.id,
        owner: {
          expenseId: parseEntityId("expense", row.entityId),
          targetAmount: 10,
        },
        claims: [
          ledgerSourceClaimInput.parse({
            source: "synthetic-provider",
            providerId: "row-" + i,
            normalizedEvidence: {
              amount: 10,
              occurredOn: "2026-08-20",
              description: "Synthetic",
              context: null,
              disambiguator: null,
            },
            reconciliation: { decision: "amounts_match" },
          }),
        ],
      });
    }
    return items;
  };
  const save = (items: Awaited<ReturnType<typeof seed>>) =>
    unwrapDb(ctx.db).transaction((tx) =>
      replaceLedgerSourceClaimSets(tx, items),
    );
  it.each([3, 16])("bounds statements for %i owners", async (n) => {
    const items = await seed(n);
    await expectStatementBudget(() => save(items), {
      statements: 8,
      parameters: 8,
    });
    expect(
      await unwrapDb(ctx.db).select().from(ledgerSourceClaim),
    ).toHaveLength(n);
  });

  it("names the second claimant and rolls back all new reservations", async () => {
    const items = await seed(3);
    const [first, second, third] = items;
    await expect(
      save([
        first!,
        { ...second!, claims: first!.claims },
        { ...third!, owner: { ...third!.owner, targetAmount: 11 } },
      ]),
    ).rejects.toThrow(second!.shortcode);
    expect(
      await unwrapDb(ctx.db).select().from(ledgerSourceClaim),
    ).toHaveLength(0);
  });
  it("only allows the next owner to claim a released identity, preserving its row", async () => {
    const items = await seed(2);
    const first = items[0]!,
      second = items[1]!;
    await save([first]);
    const rows = () => unwrapDb(ctx.db).select().from(ledgerSourceClaim);
    const before = await rows();
    const take = { ...second, claims: first.claims };
    const clear = { ...first, claims: [] };
    await expect(save([take, clear])).rejects.toThrow("already attached");
    expect(await rows()).toEqual(before);
    await save([clear, take]);
    expect(await rows()).toMatchObject([
      { id: before[0]!.id, expenseId: second.owner.expenseId, deletedAt: null },
    ]);
  });

  it("preserves bigint minor precision and skips patching unchanged claims", async () => {
    const exactAmount = 999_999_999_999.99;
    const expectedMinor = 99_999_999_999_999n;
    const row = await createRepoEntity(ctx, "expense", {
      trade: "other",
      cost: exactAmount,
    });
    const item = {
      shortcode: row.output.id,
      owner: {
        expenseId: parseEntityId("expense", row.entityId),
        targetAmount: exactAmount,
      },
      claims: [
        ledgerSourceClaimInput.parse({
          source: "synthetic-provider",
          providerId: "bigint-row-1",
          normalizedEvidence: {
            amount: exactAmount,
            occurredOn: "2026-08-20",
            description: "Synthetic bigint precision",
            context: null,
            disambiguator: null,
          },
          reconciliation: { decision: "amounts_match" },
        }),
      ],
    };

    await save([item]);
    const [before] = await unwrapDb(ctx.db).select().from(ledgerSourceClaim);
    expect(before?.targetAmountMinor).toBe(expectedMinor);

    await new Promise((resolve) => setTimeout(resolve, 10));
    await expectStatementBudget(() => save([item]), {
      statements: 6,
      parameters: 5,
    });
    const [after] = await unwrapDb(ctx.db).select().from(ledgerSourceClaim);
    expect(after).toMatchObject({
      id: before!.id,
      targetAmountMinor: expectedMinor,
      updatedAt: before!.updatedAt,
      deletedAt: null,
    });
  });
});
