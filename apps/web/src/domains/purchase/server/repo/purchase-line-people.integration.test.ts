import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { buildEntity } from "tooling/factories/build";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  readExpenseById,
} from "~/domains/expense/server/repo/crud";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { makeExpenseInput } from "~/server/testing/repo.fixtures";

import {
  readPurchaseLinePeople,
  setPurchaseLinePerson,
  undoPurchaseLinePerson,
} from "./purchase-line-people";

describe("who a purchase's lines are for", () => {
  const ctx = withTestDb();

  it("fills only open lines, refuses a recorded one, and undoes exactly", async () => {
    const [ownerId, otherId] = await Promise.all(
      ["Synthetic owner", "Synthetic other"].map(
        async (name) =>
          (
            await createLedgerParty(
              ctx.db,
              { name, kind: "member", notes: null },
              TEST_ACTOR,
            )
          ).output.id,
      ),
    );
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: await findOrCreateVendor(ctx.db, "Synthetic vendor"),
      date: "2026-09-01",
      displayLabel: "Synthetic order",
    });
    const purchaseCode = parseShortcodeFor("purchase", purchase.shortcode);
    const purchaseId = parseEntityId("purchase", purchase.id);
    const line = (name: string, partyId: typeof ownerId | null) =>
      createExpense(
        ctx.db,
        buildEntity(
          "expense",
          makeExpenseInput({
            name,
            purchaseId: purchaseCode,
            cost: 10,
            beneficiaries: [{ partyId: partyId ?? null, weight: 1 }],
          }),
        ),
        TEST_ACTOR,
      );
    const first = await line("First", null);
    const second = await line("Second", null);
    const taken = await line("Taken", otherId);
    const shares = async () =>
      Promise.all(
        [first, second, taken].map(
          async ({ entityId }) =>
            (await readExpenseById(ctx.db, entityId)).beneficiaries,
        ),
      );
    const before = await shares();
    const plan = await readPurchaseLinePeople(ctx.db, purchaseId);
    expect(
      plan.lines.filter(({ open }) => open).map(({ name }) => name),
    ).toEqual(expect.arrayContaining(["First", "Second"]));
    const write = (codes: (typeof first.output.id)[]) =>
      setPurchaseLinePerson(
        ctx.db,
        purchaseId,
        {
          purchaseId: purchaseCode,
          partyId: ownerId!,
          expenseIds: codes,
          fingerprint: plan.fingerprint,
        },
        TEST_ACTOR,
      );
    await expect(write([first.output.id, taken.output.id])).rejects.toThrow(
      /already says who/,
    );
    expect(await shares()).toEqual(before);

    const { undo } = await write([first.output.id, second.output.id]);
    const after = await readPurchaseLinePeople(ctx.db, purchaseId);
    expect(
      new Set(
        after.lines.map(({ expenseId, open }) => [expenseId, open].join(":")),
      ),
    ).toEqual(
      new Set([first, second, taken].map(({ output }) => `${output.id}:false`)),
    );
    expect(await shares()).toEqual([
      [expect.objectContaining({ partyId: ownerId, weight: 1 })],
      [expect.objectContaining({ partyId: ownerId, weight: 1 })],
      before[2],
    ]);
    // The reviewed state is spent, so repeating the same save is refused.
    await expect(write([first.output.id])).rejects.toThrow(/changed since/);

    await undoPurchaseLinePerson(ctx.db, purchaseId, undo, TEST_ACTOR);
    expect(await shares()).toEqual(before);
    const restored = await readPurchaseLinePeople(ctx.db, purchaseId);
    expect(
      restored.lines.filter(({ open }) => open).map(({ name }) => name),
    ).toHaveLength(2);
    await expect(
      undoPurchaseLinePerson(ctx.db, purchaseId, undo, TEST_ACTOR),
    ).rejects.toThrow(/changed since/);
  });
});
