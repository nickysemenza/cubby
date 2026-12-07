import {
  type LedgerPartyShortcode,
  type ProductId,
  type ProductShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/shared";
import { and, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { buildEntity } from "tooling/factories/build";
import { raceUniqueInsert, TEST_ACTOR, withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { amountFromColumns } from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import {
  expense,
  financialAccount,
  inventoryEntry,
  purchase,
  product,
  vendorAccount,
} from "~/server/db/schema";
import {
  createExpense,
  readExpenseById,
} from "~/server/domains/expense/repo/crud";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { insertPurchaseEventRows } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import {
  createInventoryEntry,
  deleteInventoryEntries,
} from "~/server/domains/inventory/repo/crud";
import {
  loadEffectiveInventoryOwnershipById,
  computeProductOwners,
  productOwnerFilterSql,
} from "~/server/domains/inventory/repo/ownership";
import {
  confirmInventoryExpenseBeneficiary,
  confirmInventoryOwnership,
  setInventoryOwnership,
} from "~/server/domains/inventory/repo/ownership-mutations";
import {
  createLedgerParty,
  updateLedgerParty,
} from "~/server/domains/ledger-party/repo/ledger-party";
import { attachPurchaseProducts } from "~/server/domains/purchase/repo/purchase-products";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createLocationFixture,
  createProductFixture,
  listInventoryFixture,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { applyInventoryOwnershipInTransaction } from "./ownership-mutations";

describe("inventory ownership mutations", () => {
  const ctx = withTestDb();

  const productIdsByOwner = async (
    db: typeof ctx.db,
    values: readonly string[],
    presence?: "has" | "none",
  ) =>
    (
      await getDb(db)
        .select({ id: product.id })
        .from(product)
        .where(
          and(notDeleted(product), productOwnerFilterSql(values, presence)),
        )
    ).map((row) => row.id);

  const createSubject = async (name: string, value = 1) => {
    const [product, location] = await Promise.all([
      createProductFixture(
        ctx.db,
        makeProductInput({ name: `${name} product` }),
        TEST_ACTOR,
      ),
      createLocationFixture(
        ctx.db,
        makeLocationInput({ name: `${name} location` }),
        TEST_ACTOR,
      ),
    ]);
    const entry = await createInventoryEntry(
      ctx.db,
      {
        productId: product.entityId,
        locationId: location.entityId,
        amount: { value, unit: "each" },
      },
      TEST_ACTOR,
    );
    const entryId = await resolveLiveShortcode(ctx.db, entry.id, "inventory");
    if (!entryId) throw new Error(`Could not resolve ${entry.id}`);
    return {
      product,
      location,
      entryId: parseEntityId("inventory", entryId),
    };
  };

  const addPurchase = async (args: {
    label: string;
    date?: string;
    links?: ProductId[];
    lines: Array<{
      name: string;
      ownerId: LedgerPartyShortcode | null;
      productId: ProductShortcode | null;
      cost?: number;
      productQuantity?: number | null;
      future?: boolean;
    }>;
  }) => {
    const vendorId = await findOrCreateVendor(
      ctx.db,
      `Ownership vendor ${args.label}`,
    );
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId,
      date: args.date ?? "2026-09-01",
      displayLabel: args.label,
    });
    if (args.links?.length) {
      await attachPurchaseProducts(ctx.db, purchase.id, args.links, TEST_ACTOR);
    }
    const expenses = [];
    for (const line of args.lines) {
      expenses.push(
        await createExpense(
          ctx.db,
          buildEntity(
            "expense",
            makeExpenseInput({
              name: line.name,
              purchaseId: parseShortcodeFor("purchase", purchase.shortcode),
              productId: line.productId,
              cost: line.cost ?? 100,
              productQuantity: line.productQuantity ?? null,
              future: line.future ?? false,
              beneficiaries: [{ partyId: line.ownerId, weight: 1 }],
            }),
          ),
          TEST_ACTOR,
        ),
      );
    }
    return { purchase, expenses };
  };

  // Replacement itemization can persist the ledger's implicit unknown shares.
  // Those rows must not suppress account defaults or change financial history.
  it.each(["vendor", "payment"] as const)(
    "inherits %s account ownership through unattributed expenses for stocked and unstocked products",
    async (source) => {
      const owner = await createLedgerParty(
        ctx.db,
        { name: "Unknown attribution owner", kind: "member", notes: null },
        TEST_ACTOR,
      );
      const subject = await createSubject("Unknown attribution");
      const unstocked = await createProductFixture(
        ctx.db,
        makeProductInput({ name: "Unknown attribution unstocked product" }),
        TEST_ACTOR,
      );
      const acquired = await addPurchase({
        label: "unknown attribution acquisition",
        lines: [subject.product, unstocked].map((product) => ({
          name: "Unattributed acquisition line",
          ownerId: null,
          productId: product.id,
        })),
      });
      const dbc = getDb(ctx.db);
      const account = await insertWithShortcode(ctx.db, "vendorAccount", {
        vendorId: acquired.purchase.vendorId,
        ledgerPartyId: owner.entityId,
        inventoryOwnerDefaultEnabled: false,
      });
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { vendorAccountId: account.id },
        eq(purchase.id, acquired.purchase.id),
      );
      const paymentAccount = await insertWithShortcode(
        ctx.db,
        "financialAccount",
        {
          name: "Unknown attribution payment account",
          identity: { kind: "cash" },
          ledgerPartyId: owner.entityId,
          inventoryOwnerDefaultEnabled: false,
        },
      );
      const payment = await insertWithShortcode(
        ctx.db,
        "financialTransaction",
        {
          accountId: paymentAccount.id,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(200),
          transactionDate: "2026-09-01",
          postedDate: "2026-09-01",
        },
      );
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: payment.id,
        purchaseId: acquired.purchase.id,
        amountMinor: moneyToMinor(200),
      });
      const before = await Promise.all(
        acquired.expenses.map((row) => readExpenseById(ctx.db, row.entityId)),
      );
      // Warming derived beneficiary results may enrich reads. Ownership
      // inference must preserve the stored Expense evidence and allocations.
      const storedExpenses = () =>
        Promise.all(
          acquired.expenses.map((row) =>
            dbc.select().from(expense).where(eq(expense.id, row.entityId)),
          ),
        );
      const storedBefore = await storedExpenses();
      expect(before.map((row) => row.beneficiaries)).toEqual([
        [{ partyId: null, weight: 1 }],
        [{ partyId: null, weight: 1 }],
      ]);
      expect(
        (await loadEffectiveInventoryOwnershipById(ctx.db, subject.entryId))
          ?.effectiveOwner,
      ).toBeNull();

      if (source === "vendor") {
        await dbc
          .update(vendorAccount)
          .set({ inventoryOwnerDefaultEnabled: true })
          .where(eq(vendorAccount.id, account.id));
      } else {
        await dbc
          .update(financialAccount)
          .set({ inventoryOwnerDefaultEnabled: true })
          .where(eq(financialAccount.id, paymentAccount.id));
      }
      const effective = await loadEffectiveInventoryOwnershipById(
        ctx.db,
        subject.entryId,
      );
      expect(effective?.effectiveOwner?.id).toBe(owner.output.id);
      expect(effective?.source).toBe(
        source === "vendor"
          ? "inherited_vendor_account"
          : "inherited_payment_account",
      );
      const productIds = [subject.product.entityId, unstocked.entityId];
      const owners = await computeProductOwners(ctx.db, productIds);
      for (const id of productIds) {
        expect(owners.get(id)).toEqual([
          {
            label:
              id === unstocked.entityId
                ? "Unknown attribution owner · from purchase"
                : "Unknown attribution owner",
            ref: { entityKind: "ledgerParty", entityId: owner.output.id },
            inherited: true,
          },
        ]);
      }
      await drainStoredDerived(ctx.db);
      expect(await productIdsByOwner(ctx.db, [owner.output.id])).toEqual(
        expect.arrayContaining(productIds),
      );
      const inventory = await listInventoryFixture(
        ctx.db,
        { ownerLedgerPartyId: [owner.output.id] },
        [],
        { pageIndex: 0, pageSize: 50 },
      );
      expect(inventory.data.map((row) => row.displayName)).toEqual([
        expect.stringContaining("Unknown attribution product"),
      ]);
      expect(await storedExpenses()).toEqual(storedBefore);
      expect(
        (
          await Promise.all(
            acquired.expenses.map((row) =>
              readExpenseById(ctx.db, row.entityId),
            ),
          )
        ).map((row) => row.beneficiaries),
      ).toEqual(before.map((row) => row.beneficiaries));
    },
  );

  it("serializes concurrent partial ownership transfers and conserves quantity", async () => {
    const [firstOwner, secondOwner, subject] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Concurrent first owner", kind: "member", notes: null },
        TEST_ACTOR,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Concurrent second owner", kind: "guest", notes: null },
        TEST_ACTOR,
      ),
      createSubject("Concurrent ownership", 10),
    ]);

    const { loser } = await raceUniqueInsert(ctx, {
      winner: async ({ releaseSignal, markWinnerReady }) =>
        await withTransaction(ctx.db, async (tx) => {
          const result = await applyInventoryOwnershipInTransaction(
            tx,
            subject.entryId,
            {
              ownershipMode: "explicit",
              ownerLedgerPartyId: firstOwner.entityId,
            },
            6,
            TEST_ACTOR,
          );
          markWinnerReady();
          await releaseSignal;
          return result;
        }),
      loser: async () => {
        try {
          await setInventoryOwnership(
            ctx.db,
            subject.entryId,
            { mode: "explicit", ownerId: secondOwner.output.id },
            6,
            TEST_ACTOR,
          );
          return { status: "fulfilled" as const };
        } catch (error) {
          return { status: "rejected" as const, error };
        }
      },
    });

    expect(loser).toMatchObject({
      status: "rejected",
      error: { reason: "CONSTRAINT_VIOLATION" },
    });
    const rows = await getRelationalDb(ctx.db).query.inventoryEntry.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              eq(inventoryEntry.productId, subject.product.entityId),
              notDeleted(inventoryEntry),
            ),
          ),
      },
    });
    expect(
      rows.reduce((total, row) => total + amountFromColumns(row).value, 0),
    ).toBe(10);
    expect(
      rows.map((row) => ({
        value: amountFromColumns(row).value,
        ownershipMode: row.ownershipMode,
        ownerLedgerPartyId: row.ownerLedgerPartyId,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          value: 4,
          ownershipMode: "inherit",
          ownerLedgerPartyId: null,
        },
        {
          value: 6,
          ownershipMode: "explicit",
          ownerLedgerPartyId: firstOwner.entityId,
        },
      ]),
    );
    expect(
      rows.some((row) => row.ownerLedgerPartyId === secondOwner.entityId),
    ).toBe(false);
  });

  it("deduplicates explicit purchase links and isolates product and purchase-level evidence", async () => {
    const [owner, otherOwner] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Primary buyer", kind: "member", notes: null },
        TEST_ACTOR,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Other buyer", kind: "guest", notes: null },
        TEST_ACTOR,
      ),
    ]);
    const [target, sparse, unrelated] = await Promise.all([
      createSubject("Target lines"),
      createSubject("Sparse link"),
      createProductFixture(
        ctx.db,
        makeProductInput({ name: "Unrelated order product" }),
        TEST_ACTOR,
      ),
    ]);
    const { expenses } = await addPurchase({
      label: "mixed acquisition",
      links: [target.product.entityId, sparse.product.entityId],
      lines: [
        {
          name: "target line one",
          ownerId: owner.output.id,
          productId: target.product.id,
        },
        {
          name: "target line two",
          ownerId: owner.output.id,
          productId: target.product.id,
        },
        {
          name: "purchase-level allocation",
          ownerId: owner.output.id,
          productId: null,
        },
        {
          name: "unrelated product line",
          ownerId: otherOwner.output.id,
          productId: unrelated.id,
        },
      ],
    });

    const [targetOwnership, sparseOwnership] = await Promise.all([
      loadEffectiveInventoryOwnershipById(ctx.db, target.entryId),
      loadEffectiveInventoryOwnershipById(ctx.db, sparse.entryId),
    ]);
    expect(targetOwnership).toMatchObject({
      source: "inherited_beneficiary",
      effectiveOwner: { id: owner.output.id },
    });
    expect(targetOwnership?.evidence?.expenseIds).toEqual(
      [expenses[0]!.output.id, expenses[1]!.output.id].sort(),
    );
    expect(sparseOwnership).toMatchObject({
      source: "inherited_beneficiary",
      effectiveOwner: { id: owner.output.id },
    });
    expect(sparseOwnership?.evidence?.expenseIds).toEqual([
      expenses[2]!.output.id,
    ]);
  });

  it("blocks inherited ownership after a second purchase while preserving a confirmed owner", async () => {
    const [firstOwner, secondOwner] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "First buyer", kind: "member", notes: null },
        TEST_ACTOR,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Second buyer", kind: "guest", notes: null },
        TEST_ACTOR,
      ),
    ]);
    const subject = await createSubject("Ambiguous purchase");
    await addPurchase({
      label: "first acquisition",
      lines: [
        {
          name: "first acquisition",
          ownerId: firstOwner.output.id,
          productId: subject.product.id,
        },
      ],
    });
    const inferred = await loadEffectiveInventoryOwnershipById(
      ctx.db,
      subject.entryId,
    );
    expect(inferred?.effectiveOwner?.id).toBe(firstOwner.output.id);
    expect(inferred?.source).toBe("inherited_beneficiary");
    await confirmInventoryOwnership(
      ctx.db,
      subject.entryId,
      inferred!.evidenceFingerprint,
      undefined,
      TEST_ACTOR,
    );
    await addPurchase({
      label: "second acquisition",
      lines: [
        {
          name: "second acquisition",
          ownerId: secondOwner.output.id,
          productId: subject.product.id,
        },
      ],
    });
    const secondLocation = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Ambiguous second location" }),
      TEST_ACTOR,
    );
    const inheritedEntry = await createInventoryEntry(
      ctx.db,
      {
        productId: subject.product.entityId,
        locationId: secondLocation.entityId,
        amount: { value: 1, unit: "each" },
      },
      TEST_ACTOR,
    );
    const inheritedId = await resolveLiveShortcode(
      ctx.db,
      inheritedEntry.id,
      "inventory",
    );
    if (!inheritedId) throw new Error("Could not resolve inherited entry");
    const [pinned, ambiguous] = await Promise.all([
      loadEffectiveInventoryOwnershipById(ctx.db, subject.entryId),
      loadEffectiveInventoryOwnershipById(
        ctx.db,
        parseEntityId("inventory", inheritedId),
      ),
    ]);
    expect(pinned).toMatchObject({
      source: "explicit",
      effectiveOwner: { id: firstOwner.output.id },
    });
    expect(ambiguous).toMatchObject({
      source: "unresolved",
      effectiveOwner: null,
      evidence: null,
    });
  });

  it("does not treat sales, refunds, or future lines as acquisitions", async () => {
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Exit beneficiary", kind: "member", notes: null },
      TEST_ACTOR,
    );
    const subject = await createSubject("Exit-only evidence");
    await addPurchase({
      label: "exit-only order",
      links: [subject.product.entityId],
      lines: [
        {
          name: "sale",
          ownerId: owner.output.id,
          productId: subject.product.id,
          cost: -50,
          productQuantity: -1,
        },
        {
          name: "refund",
          ownerId: owner.output.id,
          productId: subject.product.id,
          cost: -10,
          productQuantity: 0,
        },
        {
          name: "future replacement",
          ownerId: owner.output.id,
          productId: subject.product.id,
          future: true,
        },
      ],
    });

    expect(
      await loadEffectiveInventoryOwnershipById(ctx.db, subject.entryId),
    ).toMatchObject({
      source: "unresolved",
      effectiveOwner: null,
      evidence: null,
    });
  });

  it("keeps a confirmed Expense beneficiary after its inventory entry is removed", async () => {
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Durable beneficiary", kind: "member", notes: null },
      TEST_ACTOR,
    );
    const subject = await createSubject("Durable beneficiary");
    await setInventoryOwnership(
      ctx.db,
      subject.entryId,
      { mode: "explicit", ownerId: owner.output.id },
      undefined,
      TEST_ACTOR,
    );
    const createdExpense = await createExpense(
      ctx.db,
      buildEntity(
        "expense",
        makeExpenseInput({
          name: "Durable beneficiary expense",
          productId: subject.product.id,
          beneficiaries: [],
        }),
      ),
      TEST_ACTOR,
    );
    const ownership = await loadEffectiveInventoryOwnershipById(
      ctx.db,
      subject.entryId,
    );
    await confirmInventoryExpenseBeneficiary(
      ctx.db,
      subject.entryId,
      createdExpense.entityId,
      ownership!.evidenceFingerprint,
      TEST_ACTOR,
    );
    await deleteInventoryEntries(ctx.db, [subject.entryId], TEST_ACTOR);

    expect(
      (await readExpenseById(ctx.db, createdExpense.entityId)).beneficiaries,
    ).toEqual([{ partyId: owner.output.id, weight: 1 }]);
  });

  it("preserves the individual-owner invariant when a referenced party changes kind", async () => {
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Changing owner", kind: "member", notes: null },
      TEST_ACTOR,
    );
    const subject = await createSubject("Changing owner");
    await setInventoryOwnership(
      ctx.db,
      subject.entryId,
      { mode: "explicit", ownerId: owner.output.id },
      undefined,
      TEST_ACTOR,
    );

    await updateLedgerParty(
      ctx.db,
      owner.output.id,
      { kind: "guest" },
      TEST_ACTOR,
    );
    expect(
      await loadEffectiveInventoryOwnershipById(ctx.db, subject.entryId),
    ).toMatchObject({
      source: "explicit",
      effectiveOwner: { id: owner.output.id, kind: "guest" },
    });

    await expect(
      updateLedgerParty(
        ctx.db,
        owner.output.id,
        { kind: "household" },
        TEST_ACTOR,
      ),
    ).rejects.toThrow("singleton household ledger party cannot change kind");
    expect(
      await loadEffectiveInventoryOwnershipById(ctx.db, subject.entryId),
    ).toMatchObject({
      source: "explicit",
      effectiveOwner: { id: owner.output.id, kind: "guest" },
    });
  });
});
