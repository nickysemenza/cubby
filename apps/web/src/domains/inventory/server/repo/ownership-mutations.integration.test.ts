import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type LedgerPartyShortcode,
  type ProductId,
  type ProductShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import {
  raceUniqueInsert,
  TEST_ACTOR,
  withTestDb,
} from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  readExpenseById,
} from "~/domains/expense/server/repo/crud";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  createInventoryEntry,
  deleteInventoryEntries,
  updateInventoryEntry,
} from "~/domains/inventory/server/repo/crud";
import {
  loadEffectiveInventoryOwnershipById,
  loadInventoryOwnershipTraces,
  computeProductOwners,
  productOwnerFilterSql,
} from "~/domains/inventory/server/repo/ownership";
import {
  createLedgerParty,
  updateLedgerParty,
} from "~/domains/ledger-party/server/repo/ledger-party";
import { attachPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import { createTask, deleteTasks } from "~/domains/task/server/repo/crud";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { amountFromColumns } from "~/server/db/helpers/transform";
import {
  expense,
  financialAccount,
  inventoryEntry,
  inventoryTagTask,
  purchase,
  product,
  vendorAccount,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { getEntityGraph } from "~/server/generic/entity-graph/repo/entity-graph";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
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
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  emptyInventoryShelfCare,
  loadInventoryShelfCare,
  saveInventoryShelfCare,
} from "./inventory-shelf-care";
import {
  confirmInventoryExpenseBeneficiary,
  confirmInventoryOwnership,
  setInventoryOwnership,
} from "./ownership-mutations";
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
      entryShortcode: entry.id,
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
          ledgerPartyId: null,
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
          .set({ ledgerPartyId: owner.entityId })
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

  it("blocks payment ownership on shared card access, cardholder conflicts, void charges, and household accounts", async () => {
    const [memberA, memberB, household] = await Promise.all([
      createLedgerParty(
        ctx.db,
        { name: "Cardholder A", kind: "member", notes: null },
        TEST_ACTOR,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Cardholder B", kind: "member", notes: null },
        TEST_ACTOR,
      ),
      createLedgerParty(
        ctx.db,
        { name: "Shared Household", kind: "household", notes: null },
        TEST_ACTOR,
      ),
    ]);

    const resolveCase = async (args: {
      label: string;
      purchaseDate?: string | null;
      chargeDate?: string;
      account: {
        ledgerPartyId: typeof memberA.entityId;
        primaryCardholderId?: typeof memberA.entityId | null;
        primaryCardholderMode?: "inherit" | "explicit";
        authorizedUsers?: {
          ledgerPartyId: LedgerPartyShortcode;
          validFrom: string | null;
          validTo: string | null;
        }[];
      };
      status?: "posted" | "void";
    }) => {
      const subject = await createSubject(args.label);
      const acquired = await addPurchase({
        label: args.label,
        date: args.purchaseDate ?? "2026-09-01",
        lines: [
          { name: args.label, ownerId: null, productId: subject.product.id },
        ],
      });
      if (args.purchaseDate === null) {
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { date: null },
          eq(purchase.id, acquired.purchase.id),
        );
      }
      const paymentAccount = await insertWithShortcode(
        ctx.db,
        "financialAccount",
        {
          name: `${args.label} card`,
          identity: { kind: "credit_card", network: "visa" },
          ledgerPartyId: args.account.ledgerPartyId,
          primaryCardholderId: args.account.primaryCardholderId ?? null,
          primaryCardholderMode:
            args.account.primaryCardholderMode ?? "inherit",
          authorizedUsers: args.account.authorizedUsers ?? [],
        },
      );
      const paymentDate = args.chargeDate ?? "2026-09-01";
      const payment = await insertWithShortcode(
        ctx.db,
        "financialTransaction",
        {
          accountId: paymentAccount.id,
          kind: "purchase",
          status: args.status ?? "posted",
          amount: moneyToMinor(100),
          transactionDate: paymentDate,
          postedDate: paymentDate,
        },
      );
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: payment.id,
        purchaseId: acquired.purchase.id,
        amountMinor: moneyToMinor(100),
      });
      const traces = await loadInventoryOwnershipTraces(ctx.db, [
        {
          id: subject.entryId,
          productId: subject.product.entityId,
          ownershipMode: "inherit",
          ownerLedgerPartyId: null,
        },
      ]);
      return traces.get(subject.entryId)!;
    };

    const sharedAccess = await resolveCase({
      label: "Shared access card",
      account: {
        ledgerPartyId: memberA.entityId,
        authorizedUsers: [
          {
            ledgerPartyId: memberB.output.id,
            validFrom: "2026-09-01",
            validTo: "2026-09-01",
          },
        ],
      },
    });
    expect(sharedAccess.ownership.effectiveOwner).toBeNull();
    expect(sharedAccess.steps.at(-1)?.reason).toBe("payment_shared_access");

    const nullOrderDateWithHistory = await resolveCase({
      label: "Null order date with access history",
      purchaseDate: null,
      chargeDate: "2025-12-01",
      account: {
        ledgerPartyId: memberA.entityId,
        authorizedUsers: [
          {
            ledgerPartyId: memberB.output.id,
            validFrom: "2026-01-01",
            validTo: null,
          },
        ],
      },
    });
    expect(nullOrderDateWithHistory.ownership.effectiveOwner).toBeNull();
    expect(nullOrderDateWithHistory.steps.at(-1)?.reason).toBe(
      "payment_shared_access",
    );

    const beforeAuthorizedUser = await resolveCase({
      label: "Before authorized user period",
      purchaseDate: "2025-12-01",
      chargeDate: "2025-12-01",
      account: {
        ledgerPartyId: memberA.entityId,
        authorizedUsers: [
          {
            ledgerPartyId: memberB.output.id,
            validFrom: "2026-01-01",
            validTo: null,
          },
        ],
      },
    });
    expect(beforeAuthorizedUser.ownership.effectiveOwner?.id).toBe(
      memberA.output.id,
    );
    expect(beforeAuthorizedUser.steps.at(-1)?.reason).toBe("payment_agreement");

    const mismatchCardholder = await resolveCase({
      label: "Mismatched cardholder",
      account: {
        ledgerPartyId: memberA.entityId,
        primaryCardholderId: memberB.entityId,
        primaryCardholderMode: "explicit",
      },
    });
    expect(mismatchCardholder.ownership.effectiveOwner).toBeNull();
    expect(mismatchCardholder.steps.at(-1)?.reason).toBe(
      "payment_shared_access",
    );

    const voidCharge = await resolveCase({
      label: "Void charge",
      account: { ledgerPartyId: memberA.entityId },
      status: "void",
    });
    expect(voidCharge.ownership.effectiveOwner).toBeNull();
    expect(voidCharge.steps.at(-1)?.reason).toBe("payment_absent");

    const householdCard = await resolveCase({
      label: "Household card",
      account: {
        ledgerPartyId: household.entityId,
        authorizedUsers: [
          {
            ledgerPartyId: memberB.output.id,
            validFrom: "2026-01-01",
            validTo: null,
          },
        ],
      },
    });
    expect(householdCard.ownership.effectiveOwner).toBeNull();
    expect(householdCard.steps.at(-1)?.reason).toBe("payment_not_individual");
  });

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
    const rows = await getDb(ctx.db)
      .select()
      .from(inventoryEntry)
      .where(
        and(
          eq(inventoryEntry.productId, subject.product.entityId),
          notDeleted(inventoryEntry),
        ),
      );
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

  const createStockReminder = async (name: string) => {
    const dueDate = "2027-02-07";
    const task = await createTask(
      ctx.db,
      {
        name,
        status: "not_started",
        trade: "crafts",
        assigneeId: null,
        projectId: null,
        parentTaskId: null,
        subjectProductId: null,
        sortOrder: null,
        due: { start: dueDate, end: null },
      },
      TEST_ACTOR,
    );
    return {
      taskId: task.entityId,
      reminder: {
        id: parseShortcodeFor("task", task.output.id),
        tag: "Needs repair",
        dueDate,
        done: false,
      },
    };
  };

  it.each(["notes", "reminder"] as const)(
    "keeps household %s visible when inheritance cannot determine an owner",
    async (detail) => {
      const subject = await createSubject(`Household ${detail}`);
      const tag = "Needs repair";
      const reminder =
        detail === "reminder"
          ? (await createStockReminder("Repair a shared item")).reminder
          : null;
      const care = {
        ...emptyInventoryShelfCare,
        notes: detail === "notes" ? "Check the shared item's fit" : null,
        groups: [{ tags: [tag], quantity: 1 }],
        reminders: reminder ? [reminder] : [],
      };
      await expect(
        saveInventoryShelfCare(ctx.db, subject.entryId, care),
      ).rejects.toThrow("Confirm the stock owner");
      expect(
        (await loadInventoryShelfCare(ctx.db, [subject.entryId])).has(
          subject.entryId,
        ),
      ).toBe(false);

      await setInventoryOwnership(
        ctx.db,
        subject.entryId,
        { mode: "explicit", ownerId: null },
        undefined,
        TEST_ACTOR,
      );
      await saveInventoryShelfCare(ctx.db, subject.entryId, care);

      const inherit = () =>
        setInventoryOwnership(
          ctx.db,
          subject.entryId,
          { mode: "inherit" },
          undefined,
          TEST_ACTOR,
        );
      await expect(inherit()).rejects.toThrow("Confirm the stock owner");
      expect(
        await loadEffectiveInventoryOwnershipById(ctx.db, subject.entryId),
      ).toMatchObject({ source: "household", effectiveOwner: null });
      expect(
        (await loadInventoryShelfCare(ctx.db, [subject.entryId])).get(
          subject.entryId,
        ),
      ).toEqual(care);

      await saveInventoryShelfCare(ctx.db, subject.entryId, {
        ...care,
        notes: null,
        reminders: [],
      });
      await inherit();
      expect(
        await loadEffectiveInventoryOwnershipById(ctx.db, subject.entryId),
      ).toMatchObject({ source: "unresolved", effectiveOwner: null });
      expect(
        (await loadInventoryShelfCare(ctx.db, [subject.entryId])).get(
          subject.entryId,
        )?.groups,
      ).toEqual(care.groups);
    },
  );

  it("preserves an archived reminder until its tag is removed", async () => {
    const subject = await createSubject("Archived reminder");
    const { reminder, taskId } = await createStockReminder(
      "Repair a shared item",
    );
    const setOwnership = (
      selection: Parameters<typeof setInventoryOwnership>[2],
    ) =>
      setInventoryOwnership(
        ctx.db,
        subject.entryId,
        selection,
        undefined,
        TEST_ACTOR,
      );
    await setOwnership({ mode: "explicit", ownerId: null });
    const groups = [{ tags: [reminder.tag], quantity: 1 }];
    const save = (care: Parameters<typeof saveInventoryShelfCare>[2]) =>
      saveInventoryShelfCare(ctx.db, subject.entryId, care);
    await save({ ...emptyInventoryShelfCare, groups, reminders: [reminder] });
    await deleteTasks(ctx.db, [reminder.id], TEST_ACTOR);
    await expect(setOwnership({ mode: "inherit" })).rejects.toThrow(
      "Clear the archived reminder",
    );

    const notes = "Inspect the handle";
    await save({ ...emptyInventoryShelfCare, groups, notes });
    const replacement = await createStockReminder("Replacement reminder");
    await expect(
      save({
        ...emptyInventoryShelfCare,
        groups,
        reminders: [replacement.reminder],
      }),
    ).rejects.toThrow("Restore the archived task");
    const loadLinks = () =>
      getDb(ctx.db)
        .select({ taskId: inventoryTagTask.taskId })
        .from(inventoryTagTask)
        .where(eq(inventoryTagTask.inventoryEntryId, subject.entryId));
    expect(await loadLinks()).toEqual([{ taskId }]);

    await save({ ...emptyInventoryShelfCare, notes });
    expect(await loadLinks()).toEqual([]);
    expect(
      (await loadInventoryShelfCare(ctx.db, [subject.entryId])).get(
        subject.entryId,
      )?.notes,
    ).toBe(notes);
    await save(emptyInventoryShelfCare);
    await setOwnership({ mode: "inherit" });
  });

  it("refuses to put private care on inherited stock that resolves to the same owner", async () => {
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Synthetic stock owner", kind: "member", notes: null },
      TEST_ACTOR,
    );
    const subject = await createSubject("Confirmed stock", 2);
    await addPurchase({
      label: "Confirmed stock acquisition",
      lines: [
        {
          name: "Confirmed stock acquisition",
          ownerId: owner.output.id,
          productId: subject.product.id,
        },
      ],
    });
    const inferred = await loadEffectiveInventoryOwnershipById(
      ctx.db,
      subject.entryId,
    );
    expect(inferred).toMatchObject({
      source: "inherited_beneficiary",
      effectiveOwner: { id: owner.output.id },
    });
    await confirmInventoryOwnership(
      ctx.db,
      subject.entryId,
      inferred!.evidenceFingerprint,
      undefined,
      TEST_ACTOR,
    );
    const care = { ...emptyInventoryShelfCare, notes: "Synthetic stock notes" };
    await saveInventoryShelfCare(ctx.db, subject.entryId, care);
    await expect(
      updateInventoryEntry(
        ctx.db,
        subject.entryId,
        { ownershipMode: "inherit" },
        TEST_ACTOR,
      ),
    ).rejects.toThrow("Confirm the stock owner");

    const transfer = (quantity?: number) =>
      setInventoryOwnership(
        ctx.db,
        subject.entryId,
        { mode: "inherit" },
        quantity,
        TEST_ACTOR,
      );
    await expect(transfer(1)).rejects.toThrow("Confirm the stock owner");
    await createInventoryEntry(
      ctx.db,
      {
        productId: subject.product.entityId,
        locationId: subject.location.entityId,
        amount: { value: 1, unit: "each" },
      },
      TEST_ACTOR,
    );
    await expect(transfer()).rejects.toThrow("Confirm the stock owner");
    expect(
      await loadEffectiveInventoryOwnershipById(ctx.db, subject.entryId),
    ).toMatchObject({
      mode: "explicit",
      effectiveOwner: { id: owner.output.id },
    });
    expect(
      (await loadInventoryShelfCare(ctx.db, [subject.entryId])).get(
        subject.entryId,
      ),
    ).toEqual(care);
  });

  it("resolves acquisition purchase coherently across list, detail, filters, and explanation", async () => {
    const context = () =>
      entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: TEST_ACTOR.userId },
        }),
      );
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Synthetic Boots Owner", kind: "member", notes: null },
      TEST_ACTOR,
    );
    const [itemized, sparse, multi] = await Promise.all([
      createSubject("Acq itemized"),
      createSubject("Acq sparse"),
      createSubject("Acq multi"),
    ]);
    // Explicit owner on itemized entry — mirrors the production case where an
    // explicit owner must not hide the inferred single acquisition purchase.
    await setInventoryOwnership(
      ctx.db,
      itemized.entryId,
      { mode: "explicit", ownerId: owner.output.id },
      undefined,
      TEST_ACTOR,
    );
    const itemizedPurchase = await addPurchase({
      label: "itemized order",
      lines: [
        {
          name: "Synthetic boots line",
          ownerId: null,
          productId: itemized.product.id,
        },
      ],
    });
    const sparsePurchase = await addPurchase({
      label: "sparse lump-sum order",
      links: [sparse.product.entityId],
      lines: [
        {
          name: "Lump sum receipt total",
          ownerId: owner.output.id,
          productId: null,
        },
      ],
    });
    const multiPurchaseA = await addPurchase({
      label: "multi order A",
      lines: [
        {
          name: "Multi line A",
          ownerId: owner.output.id,
          productId: multi.product.id,
        },
      ],
    });
    await addPurchase({
      label: "multi order B",
      lines: [
        {
          name: "Multi line B",
          ownerId: owner.output.id,
          productId: multi.product.id,
        },
      ],
    });

    const itemizedCode = parseShortcodeFor(
      "inventory",
      itemized.entryShortcode,
    );
    const sparseCode = parseShortcodeFor("inventory", sparse.entryShortcode);
    const multiCode = parseShortcodeFor("inventory", multi.entryShortcode);
    const allIds = [itemizedCode, sparseCode, multiCode];
    const itemizedPurchaseCode = parseShortcodeFor(
      "purchase",
      itemizedPurchase.purchase.shortcode,
    );
    const sparsePurchaseCode = parseShortcodeFor(
      "purchase",
      sparsePurchase.purchase.shortcode,
    );
    const multiPurchaseACode = parseShortcodeFor(
      "purchase",
      multiPurchaseA.purchase.shortcode,
    );

    // Before ownership publication, unlinked entries report `missing` and count
    // as unresolved under the presence filter rather than falsely matching none.
    const pendingDetail = entityFieldEnvelopeSchemas.inventory.detail.parse(
      (
        await executeEntity(context(), {
          action: "get",
          entity: "inventory",
          id: itemizedCode,
          missing: "error",
        })
      ).item,
    );
    expect(pendingDetail.fields.sourcePurchaseId.result).toEqual({
      kind: "missing",
    });
    const pendingNone = await executeEntity(context(), {
      action: "list",
      entity: "inventory",
      filters: { ids: allIds, sourcePurchaseIdPresenceFilter: "none" },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(pendingNone.items).toEqual([]);
    expect(pendingNone.meta.unresolvedCount).toBe(3);

    // Drain ownership snapshots: itemized & sparse infer their single purchase,
    // while multi stays empty because two distinct acquisitions exist.
    await drainStoredDerived(ctx.db);

    const detail = entityFieldEnvelopeSchemas.inventory.detail.parse(
      (
        await executeEntity(context(), {
          action: "get",
          entity: "inventory",
          id: itemizedCode,
          missing: "error",
        })
      ).item,
    );
    expect(detail.fields.sourcePurchaseId).toMatchObject({
      current: { assignment: { kind: "inherit" } },
      result: {
        kind: "cached",
        decision: {
          outcome: { kind: "value", value: itemizedPurchaseCode },
          provenance: {
            kind: "inherited",
            source: { entityKind: "purchase", entityId: itemizedPurchaseCode },
          },
        },
      },
    });

    const selected = await (
      await listOperations("inventory")
    ).listFields(
      context(),
      {
        filters: { ids: allIds },
        pagination: { pageIndex: 0, pageSize: 10 },
      },
      ["id", "sourcePurchaseId", "ownerLedgerPartyId"],
    );
    for (const id of [sparseCode, multiCode]) {
      const expected = {
        current: { assignment: { kind: "inherit" } },
        result: {
          kind: "cached",
          decision: {
            outcome:
              id === sparseCode
                ? { kind: "value", value: owner.output.id }
                : { kind: "empty", reason: "unset" },
          },
        },
      };
      const row = selected.items.find((item) => item.id === id);
      expect(fieldEnvelopeFor(row!, "ownerLedgerPartyId")).toMatchObject(
        expected,
      );
      const read = await executeEntity(context(), {
        action: "get",
        entity: "inventory",
        id,
        missing: "error",
      });
      expect(
        entityFieldEnvelopeSchemas.inventory.detail.parse(read.item).fields
          .ownerLedgerPartyId,
      ).toMatchObject(expected);
    }
    const byId = new Map(
      selected.items.map((row) => [
        row.id,
        fieldEnvelopeFor(row, "sourcePurchaseId"),
      ]),
    );
    expect(fieldValueOf(byId.get(itemizedCode)!)).toBe(itemizedPurchaseCode);
    expect(fieldValueOf(byId.get(sparseCode)!)).toBe(sparsePurchaseCode);
    expect(fieldValueOf(byId.get(multiCode)!)).toBeNull();
    expect(byId.get(multiCode)?.result).toMatchObject({
      kind: "cached",
      decision: {
        outcome: { kind: "empty", reason: "unset" },
        provenance: null,
      },
    });

    const filteredByPurchase = await executeEntity(context(), {
      action: "list",
      entity: "inventory",
      filters: { ids: allIds, sourcePurchaseId: [itemizedPurchaseCode] },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(filteredByPurchase.items.map((row) => row.id)).toEqual([
      itemizedCode,
    ]);
    // A page counts its section by the relation and lists it by the filter, so both read the
    // same effective acquisition.
    const acquiredCount = async (purchaseId: string) =>
      (
        await getEntityGraph(ctx.db, {
          roots: [{ entityKind: "purchase", entityId: purchaseId }],
          relationshipKeys: ["inventory"],
          limit: 0,
        })
      ).branches[0]?.totalCount;
    expect(await acquiredCount(itemizedPurchaseCode)).toBe(1);
    expect(await acquiredCount(multiPurchaseACode)).toBe(0);
    const filteredHas = await executeEntity(context(), {
      action: "list",
      entity: "inventory",
      filters: { ids: allIds, sourcePurchaseIdPresenceFilter: "has" },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(filteredHas.items.map((row) => row.id).sort()).toEqual(
      [itemizedCode, sparseCode].sort(),
    );
    const filteredNone = await executeEntity(context(), {
      action: "list",
      entity: "inventory",
      filters: { ids: allIds, sourcePurchaseIdPresenceFilter: "none" },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(filteredNone.items.map((row) => row.id)).toEqual([multiCode]);
    expect(filteredNone.meta.unresolvedCount).toBe(0);

    // Explanation on an inferred entry reports the published acquisition evidence.
    const inferredExplanation = await explainField(context(), {
      entityKind: "inventory",
      entityId: itemizedCode,
      field: "sourcePurchaseId",
      surface: "detail",
    });
    expect(inferredExplanation.rule.id).toBe("inventory.acquisition-purchase");
    expect(inferredExplanation.publication).toEqual({ kind: "current" });
    expect(inferredExplanation.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entity: { entityKind: "purchase", entityId: itemizedPurchaseCode },
        }),
      ]),
    );

    // Explicitly linking a Purchase on the multi-acquisition entry takes effect
    // immediately across reads, filters, and live explanation with reset preview.
    await executeEntity(context(), {
      action: "update",
      entity: "inventory",
      id: multiCode,
      data: { sourcePurchaseId: multiPurchaseACode },
    });
    const linkedDetail = entityFieldEnvelopeSchemas.inventory.detail.parse(
      (
        await executeEntity(context(), {
          action: "get",
          entity: "inventory",
          id: multiCode,
          missing: "error",
        })
      ).item,
    );
    expect(linkedDetail.fields.sourcePurchaseId).toMatchObject({
      current: {
        assignment: { kind: "value", value: multiPurchaseACode },
        controls: { kind: "editable", reset: { kind: "available" } },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: multiPurchaseACode },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      },
    });
    const filteredLinked = await executeEntity(context(), {
      action: "list",
      entity: "inventory",
      filters: { ids: allIds, sourcePurchaseId: [multiPurchaseACode] },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(filteredLinked.items.map((row) => row.id)).toEqual([multiCode]);
    expect(await acquiredCount(multiPurchaseACode)).toBe(1);

    // An explicit link and an inferred one on the same purchase count together.
    await executeEntity(context(), {
      action: "update",
      entity: "inventory",
      id: multiCode,
      data: { sourcePurchaseId: itemizedPurchaseCode },
    });
    const both = await executeEntity(context(), {
      action: "list",
      entity: "inventory",
      filters: { sourcePurchaseId: [itemizedPurchaseCode] },
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(both.items.map((row) => row.id).sort()).toEqual(
      [itemizedCode, multiCode].sort(),
    );
    expect(await acquiredCount(itemizedPurchaseCode)).toBe(both.items.length);
    await executeEntity(context(), {
      action: "update",
      entity: "inventory",
      id: multiCode,
      data: { sourcePurchaseId: multiPurchaseACode },
    });

    const linkedExplanation = await explainField(context(), {
      entityKind: "inventory",
      entityId: multiCode,
      field: "sourcePurchaseId",
      surface: "detail",
    });
    expect(linkedExplanation.rule.id).toBe("inventory.acquisition-purchase");
    expect(linkedExplanation.resolutionEvidence?.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: "acquisition_purchase_linked",
          effect: "used",
        }),
        expect.objectContaining({
          reason: "acquisition_purchase_multiple",
          effect: "overridden",
        }),
      ]),
    );
    expect(linkedExplanation.envelope.current.controls).toMatchObject({
      kind: "editable",
      reset: {
        kind: "available",
        preview: {
          kind: "ready",
          result: {
            kind: "live",
            decision: { outcome: { kind: "empty", reason: "unset" } },
          },
        },
      },
    });
  });
});
