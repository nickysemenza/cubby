import { buildActorContext } from "@cubby/schemas/context";
import {
  financialTransactionCreateInput,
  financialTransactionUpdateData,
} from "@cubby/schemas/financial-transaction";
import type { FinancialTransactionShortcode } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  deletePurchases,
  mergePurchases,
  updatePurchase,
} from "~/domains/purchase/server/repo/purchase";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { getDb } from "~/server/db/helpers/core";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { allocationIntegrityDefectSql } from "./financial-allocation-integrity";
import {
  financialTransactionScaffold,
  readPurchasePaymentState,
  updateFinancialTransaction,
} from "./financial-transaction";

/**
 * The write path for one card line settling several Purchases.
 *
 * The case throughout is the real one: a single -$16.76 Home Depot card credit
 * covering a return receipt that spanned two orders.
 */

const page = { pageIndex: 0, pageSize: 100 };
type TransactionOverrides = Partial<
  z.input<typeof financialTransactionCreateInput>
>;
type TransactionUpdateInput = z.input<typeof financialTransactionUpdateData>;

describe("settlement allocations — write path", () => {
  const ctx = withTestDb();

  const mkAccount = async (name = "Visa", ledgerPartyId?: string) =>
    (
      await createRepoEntity(ctx, "financialAccount", {
        name,
        ledgerPartyId,
        identity: {
          kind: "credit_card",

          network: "visa",
        },
        cardNumbers: [
          {
            last4: "2125",
            kind: "primary",
            validFrom: null,
            validTo: null,
            note: null,
          },
        ],
      })
    ).output;

  const mkPurchase = async (orderId: string | null = null) => {
    const vendorId = await findOrCreateVendor(ctx.db, "Home Depot");
    const vendor = await readVendorById(ctx.db, vendorId);
    return (
      await createRepoEntity(ctx, "purchase", {
        vendorId: vendor.id,
        date: "2026-08-10",
        orderId,
      })
    ).output;
  };

  const mkTransaction = async (
    accountId: string,
    overrides: TransactionOverrides = {},
  ) =>
    (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId,
        kind: "refund",
        status: "posted",
        postedDate: "2026-08-10",
        amount: -16.76,
        ...overrides,
      })
    ).output;

  const update = (
    id: FinancialTransactionShortcode,
    data: TransactionUpdateInput,
  ) =>
    updateFinancialTransaction(
      ctx.db,
      id,
      financialTransactionUpdateData.parse(data),
      ctx.actor,
    );

  const defects = () =>
    getDb(ctx.db).execute(
      sql`
    SELECT ft.id FROM "FinancialTransaction" ft
    WHERE ft."deletedAt" IS NULL AND ${allocationIntegrityDefectSql("ft")}
  `,
      "objects",
    );

  const allocationsOf = async (id: FinancialTransactionShortcode) => {
    const { data: items } = await financialTransactionScaffold.read(ctx.db, {
      filters: {},
      sorts: [],
      pagination: page,
    });
    return items.find((row) => row.id === id);
  };

  it("saves the same payment of a purchase by hand only once", async () => {
    const card = await mkAccount();
    const { id: purchaseId } = await mkPurchase();
    const pay = (overrides: TransactionOverrides = {}) =>
      mkTransaction(card.id, {
        kind: "purchase",
        amount: 20,
        merchant: "Synthetic market",
        purchaseId,
        ...overrides,
      });
    const stored = async () => {
      const { rows } = await getDb(ctx.db).execute<{ id: string }>(
        sql`SELECT id FROM "FinancialTransaction" WHERE "deletedAt" IS NULL`,
      );
      return rows.length;
    };
    const saved = await Promise.allSettled([pay(), pay()]);
    expect(saved.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    await expect(pay()).rejects.toThrow("already has this payment");
    expect(await stored()).toBe(1);
    await pay({ notes: "Second of two equal payments" });
    await pay({ purchaseId: (await mkPurchase()).id });
    await pay({ purchaseId: undefined });
    await pay({ purchaseId: undefined });
    expect(await stored()).toBe(5);
    // A payment that was taken off the purchase does not count.
    const other = { purchaseId: (await mkPurchase()).id };
    const { id } = await pay(other);
    await update(id, { allocations: [] });
    await pay(other);
    expect(await stored()).toBe(7);
  });

  it.each(["void", "expected"] as const)(
    "saves a payment by hand after an equal one that is %s",
    async (status) => {
      const card = await mkAccount();
      const { id: purchaseId } = await mkPurchase();
      const payment = { kind: "purchase", amount: 20, purchaseId } as const;
      await mkTransaction(card.id, { ...payment, status });
      expect(await mkTransaction(card.id, payment)).toMatchObject({
        status: "posted",
      });
    },
  );

  it("refuses a hand-entered payment when the Purchase changed after the form opened", async () => {
    const card = await mkAccount();
    const { id: purchaseId } = await mkPurchase();
    const stored = async () => {
      const { rows } = await getDb(ctx.db).execute<{ id: string }>(
        sql`SELECT id FROM "FinancialTransaction" WHERE "deletedAt" IS NULL`,
      );
      return rows.length;
    };

    // 1. Adding another different payment invalidates the opening revision.
    const opening = await readPurchasePaymentState(ctx.db, purchaseId);
    expect(opening).toMatchObject({
      purchaseId,
      paymentCount: 0,
      paymentTotal: 0,
    });
    await mkTransaction(card.id, {
      kind: "purchase",
      amount: 15,
      merchant: "Synthetic market",
      purchaseId,
    });
    await expect(
      mkTransaction(card.id, {
        kind: "purchase",
        amount: 25,
        merchant: "Synthetic market",
        notes: "Second payment",
        purchaseId,
        expectedPurchaseRevision: opening.revision,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RECORD_EDIT_STALE",
    });
    expect(await stored()).toBe(1);

    // 2. Refreshing the Purchase revision allows a legitimate distinct payment,
    // while an identical payment is still refused (#6031).
    const afterFirstPayment = await readPurchasePaymentState(
      ctx.db,
      purchaseId,
    );
    expect(afterFirstPayment.revision).not.toBe(opening.revision);
    expect(afterFirstPayment).toMatchObject({
      paymentCount: 1,
      paymentTotal: 15,
    });
    await expect(
      mkTransaction(card.id, {
        kind: "purchase",
        amount: 15,
        merchant: "Synthetic market",
        purchaseId,
        expectedPurchaseRevision: afterFirstPayment.revision,
      }),
    ).rejects.toThrow("already has this payment");
    expect(await stored()).toBe(1);

    await mkTransaction(card.id, {
      kind: "purchase",
      amount: 25,
      merchant: "Synthetic market",
      notes: "Second payment",
      purchaseId,
      expectedPurchaseRevision: afterFirstPayment.revision,
    });
    expect(await stored()).toBe(2);

    // 3. Editing Purchase fields (statedTotal/date) invalidates the opening revision.
    const beforeFieldEdit = await readPurchasePaymentState(ctx.db, purchaseId);
    await updatePurchase(
      ctx.db,
      purchaseId,
      { statedTotal: 40, date: "2026-08-12" },
      ctx.actor,
    );
    await expect(
      mkTransaction(card.id, {
        kind: "purchase",
        amount: 5,
        merchant: "Synthetic market",
        notes: "Adjustment",
        purchaseId,
        expectedPurchaseRevision: beforeFieldEdit.revision,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RECORD_EDIT_STALE",
    });
    expect(await stored()).toBe(2);

    // 4. Adding an Expense on the Purchase also invalidates the opening revision.
    const beforeExpense = await readPurchasePaymentState(ctx.db, purchaseId);
    expect(beforeExpense).toMatchObject({
      date: "2026-08-12",
      statedTotal: 40,
      expenseCount: 0,
    });
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic item",
      cost: 40,
      date: "2026-08-12",
      trade: "other",
      purchaseId,
    });
    await expect(
      mkTransaction(card.id, {
        kind: "purchase",
        amount: 5,
        merchant: "Synthetic market",
        notes: "After expense",
        purchaseId,
        expectedPurchaseRevision: beforeExpense.revision,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RECORD_EDIT_STALE",
    });
    expect(await stored()).toBe(2);

    // 5. Two concurrent forms opened at the same revision with different payments:
    // exactly one succeeds and the second is refused with RECORD_EDIT_STALE.
    const concurrentOpening = await readPurchasePaymentState(
      ctx.db,
      purchaseId,
    );
    const race = await Promise.allSettled([
      mkTransaction(card.id, {
        kind: "purchase",
        amount: 10,
        merchant: "Synthetic market",
        notes: "Concurrent payment A",
        purchaseId,
        expectedPurchaseRevision: concurrentOpening.revision,
      }),
      mkTransaction(card.id, {
        kind: "purchase",
        amount: 12,
        merchant: "Synthetic market",
        notes: "Concurrent payment B",
        purchaseId,
        expectedPurchaseRevision: concurrentOpening.revision,
      }),
    ]);
    expect(race.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const rejected = race.find((entry) => entry.status === "rejected");
    expect(rejected?.reason).toMatchObject({
      code: "CONFLICT",
      reason: "RECORD_EDIT_STALE",
    });
    expect(await stored()).toBe(3);

    // 6. Soft-deleting the Purchase after the form opened also refuses with CONFLICT.
    const { id: doomedPurchaseId } = await mkPurchase();
    const doomedOpening = await readPurchasePaymentState(
      ctx.db,
      doomedPurchaseId,
    );
    await deletePurchases(ctx.db, [doomedPurchaseId], ctx.actor);
    await expect(
      mkTransaction(card.id, {
        kind: "purchase",
        amount: 10,
        merchant: "Synthetic market",
        purchaseId: doomedPurchaseId,
        expectedPurchaseRevision: doomedOpening.revision,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "RECORD_EDIT_STALE",
    });
  });

  it("derives global labels from confirmations without reinforcing inferred MCP allocations", async () => {
    const accounts = await Promise.all([
      mkAccount("Synthetic card A"),
      mkAccount("Synthetic card B"),
    ]);
    const vendors = await Promise.all(
      ["Synthetic market", "Synthetic processor"].map((name) =>
        createRepoEntity(ctx, "vendor", { name }),
      ),
    );
    const purchases = await Promise.all(
      vendors.map((vendor) =>
        createRepoEntity(ctx, "purchase", {
          vendorId: vendor.output.id,
          date: "2026-08-10",
        }),
      ),
    );
    const first = await mkTransaction(accounts[0].id, {
      merchant: "  SYNTHETIC   MARKET  ",
      allocations: [{ purchaseId: purchases[0]!.output.id, amount: -16.76 }],
    });
    const second = await mkTransaction(accounts[1].id, {
      merchant: "synthetic market",
    });
    const mcpActor = buildActorContext(ctx.actor.userId, "mcp");
    await updateFinancialTransaction(
      ctx.db,
      second.id,
      financialTransactionUpdateData.parse({
        allocations: [
          {
            purchaseId: purchases[1]!.output.id,
            amount: -16.76,
            confirmsMerchant: false,
          },
        ],
      }),
      mcpActor,
    );
    const unattended = await mkTransaction(accounts[1].id, {
      merchant: "synthetic market",
    });
    await updateFinancialTransaction(
      ctx.db,
      first.id,
      financialTransactionUpdateData.parse({
        allocations: [
          {
            purchaseId: purchases[0]!.output.id,
            amount: -16.76,
          },
        ],
      }),
      buildActorContext(ctx.actor.userId, "system"),
    );
    await updateFinancialTransaction(
      ctx.db,
      unattended.id,
      financialTransactionUpdateData.parse({
        allocations: [{ purchaseId: purchases[1]!.output.id, amount: -16.76 }],
      }),
      buildActorContext(ctx.actor.userId, "system"),
    );
    const identified = await merchantVendorInferenceFor(
      ctx.db,
      "Synthetic Market",
    );
    expect(identified).toMatchObject({
      status: "suggested",
      candidates: [
        { vendorId: vendors[0]!.output.id, supportingTransactionCount: 1 },
      ],
    });
    const ids = await Promise.all(
      vendors.map((vendor) =>
        resolveOrThrow(ctx.db, "vendor", vendor.output.id),
      ),
    );
    expect((await readVendorById(ctx.db, ids[0]!)).statementLabels).toEqual([
      "synthetic market",
    ]);
    expect((await readVendorById(ctx.db, ids[1]!)).statementLabels).toEqual([]);
    expect(
      (await merchantVendorInferenceFor(ctx.db, "synthetic market suffix"))
        .status,
    ).toBe("none");
    // An unrelated amount edit must preserve the inferred allocation's authority.
    await update(second.id, { amount: -17 });
    expect(
      (await merchantVendorInferenceFor(ctx.db, "synthetic market")).status,
    ).toBe("suggested");
    await updateFinancialTransaction(
      ctx.db,
      second.id,
      financialTransactionUpdateData.parse({
        allocations: [{ purchaseId: purchases[1]!.output.id, amount: -17 }],
      }),
      mcpActor,
    );
    expect(
      (await merchantVendorInferenceFor(ctx.db, "synthetic market")).status,
    ).toBe("ambiguous");
    await update(first.id, { allocations: [] });
    expect(
      await merchantVendorInferenceFor(ctx.db, "synthetic market"),
    ).toMatchObject({
      status: "suggested",
      candidates: [{ vendorId: vendors[1]!.output.id }],
    });
    await update(second.id, { status: "void" });
    expect(
      (await merchantVendorInferenceFor(ctx.db, "synthetic market")).status,
    ).toBe("none");
    await update(first.id, {
      allocations: purchases.map((purchase) => ({
        purchaseId: purchase.output.id,
        amount: -8.38,
      })),
    });
    expect(
      (await merchantVendorInferenceFor(ctx.db, "synthetic market")).status,
    ).toBe("ambiguous");
  });

  it("splits one card credit across two purchases and nulls the mirror", async () => {
    const account = await mkAccount();
    const [a, b] = await Promise.all([mkPurchase("WN-A"), mkPurchase("WN-B")]);
    const txn = await mkTransaction(account.id);

    await update(txn.id, {
      allocations: [
        { purchaseId: a.id, amount: -8.96 },
        { purchaseId: b.id, amount: -7.8 },
      ],
    });

    // The mirror is NULL because there is no single purchase — that is truthful,
    // not "unsettled".
    expect((await allocationsOf(txn.id))?.purchaseId).toBeNull();
    expect(await defects()).toEqual([]);
  });

  it("finds a split transaction from BOTH purchases, which the mirror alone cannot", async () => {
    const account = await mkAccount();
    const [a, b] = await Promise.all([mkPurchase("WN-C"), mkPurchase("WN-D")]);
    const txn = await mkTransaction(account.id);
    await update(txn.id, {
      allocations: [
        { purchaseId: a.id, amount: -8.96 },
        { purchaseId: b.id, amount: -7.8 },
      ],
    });

    for (const purchaseId of [a.id, b.id]) {
      const { data: items } = await financialTransactionScaffold.read(ctx.db, {
        filters: { purchaseId },
        sorts: [],
        pagination: page,
      });
      expect(items.map((row) => row.id)).toContain(txn.id);
    }
  });

  it("refuses a set that does not sum to the amount, and one with mixed signs", async () => {
    const account = await mkAccount();
    const [a, b] = await Promise.all([mkPurchase("WN-E"), mkPurchase("WN-F")]);
    const txn = await mkTransaction(account.id);

    await expect(
      update(txn.id, {
        allocations: [
          { purchaseId: a.id, amount: -8.96 },
          { purchaseId: b.id, amount: -7.0 },
        ],
      }),
      // oxlint-disable-next-line vitest/require-to-throw-message -- The rejection itself is contractual; the exact message is intentionally not.
    ).rejects.toThrow();

    await expect(
      update(txn.id, {
        allocations: [
          { purchaseId: a.id, amount: -20 },
          { purchaseId: b.id, amount: 3.24 },
        ],
      }),
      // oxlint-disable-next-line vitest/require-to-throw-message -- The rejection itself is contractual; the exact message is intentionally not.
    ).rejects.toThrow();
  });

  it("carries a corrected amount onto a sole allocation, and refuses to guess for a split", async () => {
    const account = await mkAccount();
    const [a, b] = await Promise.all([mkPurchase("WN-G"), mkPurchase("WN-H")]);

    const single = await mkTransaction(account.id, {
      purchaseId: a.id,
      amount: -10,
    });
    await update(single.id, { amount: -12 });
    expect(await defects()).toEqual([]);

    const split = await mkTransaction(account.id);
    await update(split.id, {
      allocations: [
        { purchaseId: a.id, amount: -8.96 },
        { purchaseId: b.id, amount: -7.8 },
      ],
    });
    // Rescaling two evidence slices to fit a new total would be fabrication.
    await expect(update(split.id, { amount: -20 })).rejects.toThrow(
      /split across 2 purchases/,
    );
  });

  it("accepts net income splits and removes slices that cancel when purchases are merged", async () => {
    const account = await mkAccount();
    const proceeds = await mkPurchase();
    const offset = await mkPurchase();
    const charge = await mkPurchase();
    const allocations = [
      { purchaseId: proceeds.id, amount: -30 },
      { purchaseId: offset.id, amount: -5 },
      { purchaseId: charge.id, amount: 5 },
    ];
    expect(
      financialTransactionCreateInput.safeParse({
        accountId: account.id,
        kind: "income",
        status: "posted",
        postedDate: "2026-08-10",
        amount: -30,
        allocations: [allocations[0], { purchaseId: offset.id, amount: 0 }],
      }).success,
    ).toBe(false);
    const created = await mkTransaction(account.id, {
      kind: "income",
      amount: -30,
      allocations,
    });
    const updated = await mkTransaction(account.id, {
      kind: "income",
      amount: -30,
    });
    await update(updated.id, { allocations });
    for (const kind of ["refund", "adjustment"] as const)
      await expect(update(updated.id, { kind })).rejects.toThrow(/same sign/);
    expect((await allocationsOf(updated.id))?.kind).toBe("income");
    expect(await defects()).toEqual([]);

    await mergePurchases(
      ctx.db,
      { keepId: offset.id, mergeIds: [charge.id] },
      ctx.actor,
    );

    for (const txn of [created, updated]) {
      const after = await allocationsOf(txn.id);
      expect(after?.purchaseId).toBe(proceeds.id);
      expect(after?.allocations).toMatchObject([
        { purchaseId: proceeds.id, amount: -30 },
      ]);
    }
    expect(await defects()).toEqual([]);
  });

  it("SUMS both slices when merging two purchases that share one transaction", async () => {
    // The regression this test exists for: copying the images/product-links
    // `onConflictDoNothing` onto this edge would silently drop one slice, losing
    // money-shaped evidence and breaking the sum invariant.
    const owner = await createRepoEntity(ctx, "ledgerParty", {
      kind: "member",
      name: "Synthetic private owner",
    });
    const account = await mkAccount("Synthetic private card", owner.output.id);
    // Sequential: concurrent findOrCreateVendor calls can create two vendors.
    const a = await mkPurchase();
    const b = await mkPurchase();
    const txn = await mkTransaction(account.id);
    await update(txn.id, {
      allocations: [
        { purchaseId: a.id, amount: -8.96 },
        { purchaseId: b.id, amount: -7.8 },
      ],
    });

    await mergePurchases(ctx.db, { keepId: b.id, mergeIds: [a.id] }, ctx.actor);

    // One slice of the full amount survives, so the transaction is singly linked
    // again — and the mirror has moved NULL -> b, which a plain repoint of the
    // column could never have produced.
    const after = await allocationsOf(txn.id);
    expect(after?.purchaseId).toBe(b.id);
    expect(await defects()).toEqual([]);
  });

  it("moves a non-colliding slice onto the survivor", async () => {
    const account = await mkAccount();
    // Sequential: concurrent findOrCreateVendor calls can create two vendors.
    const a = await mkPurchase();
    const b = await mkPurchase();
    const txn = await mkTransaction(account.id, {
      purchaseId: a.id,
      amount: -25,
    });

    await mergePurchases(ctx.db, { keepId: b.id, mergeIds: [a.id] }, ctx.actor);

    expect((await allocationsOf(txn.id))?.purchaseId).toBe(b.id);
    expect(await defects()).toEqual([]);
  });

  it("drops every slice of an affected transaction when one of its purchases is deleted", async () => {
    const account = await mkAccount();
    const [a, b] = await Promise.all([mkPurchase("WN-M"), mkPurchase("WN-N")]);
    const txn = await mkTransaction(account.id);
    await update(txn.id, {
      allocations: [
        { purchaseId: a.id, amount: -8.96 },
        { purchaseId: b.id, amount: -7.8 },
      ],
    });

    await deletePurchases(
      ctx.db,
      [parseShortcodeFor("purchase", a.id)],
      ctx.actor,
    );

    // The sibling slice on b goes too: a partial set is not a legal state,
    // whereas zero allocations is legal and re-enterable.
    const after = await allocationsOf(txn.id);
    expect(after?.purchaseId).toBeNull();
    const { data: items } = await financialTransactionScaffold.read(ctx.db, {
      filters: { purchaseId: b.id },
      sorts: [],
      pagination: page,
    });
    expect(items.map((row) => row.id)).not.toContain(txn.id);
    expect(await defects()).toEqual([]);
  });
});
