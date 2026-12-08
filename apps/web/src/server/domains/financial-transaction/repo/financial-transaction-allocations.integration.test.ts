import { buildActorContext } from "@cubby/schemas/context";
import {
  financialTransactionCreateInput,
  financialTransactionUpdateData,
} from "@cubby/schemas/financial-transaction";
import type {
  FinancialTransactionShortcode,
  LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { getDb } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { financialTransactionAllocation } from "~/server/db/schema";
import {
  deletePurchases,
  mergePurchases,
} from "~/server/domains/purchase/repo/purchase";
import { merchantVendorInferenceFor } from "~/server/domains/vendor/repo/merchant-vendor-inference";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/server/domains/vendor/repo/vendor";
import {
  readRecordWorkQueue,
  readWorkCauses,
} from "~/server/domains/work/service/work-queue-read";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { reconcileNow } from "~/server/kernel/api";
import { rowKey } from "~/server/kernel/declare";
import { markKeys } from "~/server/kernel/testing/mark-keys.fixtures";

import { allocationIntegrityDefectSql } from "./financial-allocation-integrity";
import {
  financialTransactionScaffold,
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
    const first = await mkTransaction(accounts[0]!.id, {
      merchant: "  SYNTHETIC   MARKET  ",
      allocations: [{ purchaseId: purchases[0]!.output.id, amount: -16.76 }],
    });
    const second = await mkTransaction(accounts[1]!.id, {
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
    const unattended = await mkTransaction(accounts[1]!.id, {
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
            confirmsMerchant: false,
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

  it("SUMS both slices when merging two purchases that share one transaction", async () => {
    // The regression this test exists for: copying the images/product-links
    // `onConflictDoNothing` onto this edge would silently drop one slice, losing
    // money-shaped evidence and breaking the sum invariant.
    const owner = await createRepoEntity(ctx, "ledgerParty", {
      kind: "member",
      name: "Synthetic private owner",
    });
    const other = await createRepoEntity(ctx, "ledgerParty", {
      kind: "member",
      name: "Synthetic other member",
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
    const transactionId = await resolveOrThrow(
      ctx.db,
      "financialTransaction",
      txn.id,
    );
    // A legacy split can predate the guarded writer.
    await withKernelApply(null, async () => {
      await getDb(ctx.db)
        .update(financialTransactionAllocation)
        .set({ amountMinor: -1000n })
        .where(eq(financialTransactionAllocation.transactionId, transactionId));
    });
    await markKeys(
      ctx.db,
      [rowKey("FinancialTransaction", transactionId)],
      "synthetic legacy split",
    );
    const scope = {
      kind: "bankEvent",
      key: `work:financialTransaction:${transactionId}`,
    };
    await reconcileNow(ctx.db, [scope]);
    const work = async (partyId: LedgerPartyId) =>
      (
        await readRecordWorkQueue(ctx.db, {
          id: txn.id,
          memberPartyId: partyId,
          memberOnly: true,
        })
      ).items.filter(
        (row) => row.key === `financialTransactionAllocationDefects:${txn.id}`,
      );
    expect(await work(owner.entityId)).toHaveLength(1);
    const cause =
      "financialTransactionAllocationDefects/bankEvent/decision/agent_work";
    const causeRead = {
      input: {
        executor: "agent",
        order: "oldest",
        reason: ["financialTransactionAllocationDefects"],
        limit: 25,
      },
      memberPartyId: owner.entityId,
      memberOnly: true,
      recordsOnly: true,
    } satisfies Parameters<typeof readWorkCauses>[1];
    const budget = { statements: 6, parameters: 100 };
    const summary = await expectStatementBudget(
      () => readWorkCauses(ctx.db, causeRead),
      budget,
    );
    expect(summary.causes.find((item) => item.key === cause)?.count).toBe(1);
    const causePage = await expectStatementBudget(
      () =>
        readWorkCauses(ctx.db, {
          ...causeRead,
          input: { ...causeRead.input, cause },
        }),
      budget,
    );
    expect(causePage.items.map((row) => row.id)).toEqual([txn.id]);
    expect(await work(other.entityId)).toEqual([]);
    expect((await allocationsOf(txn.id))?.amount).toBe(txn.amount);
    await update(txn.id, {
      allocations: [{ purchaseId: b.id, amount: -16.76 }],
    });
    await reconcileNow(ctx.db, [scope]);
    expect(await work(owner.entityId)).toEqual([]);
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
