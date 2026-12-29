import {
  type LedgerPartyId,
  type LedgerPartyShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { buildEntity } from "tooling/factories/build";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  readExpenseById,
  updateExpenses,
} from "~/domains/expense/server/repo/crud";
import { insertInventoryEntry } from "~/domains/inventory/server/repo/crud";
import {
  emptyInventoryShelfCare,
  loadInventoryShelfCare,
  saveInventoryShelfCare,
} from "~/domains/inventory/server/repo/inventory-shelf-care";
import { computeProductOwners } from "~/domains/inventory/server/repo/ownership";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import {
  readPurchaseLinePeople,
  setPurchaseLinePerson,
} from "~/domains/purchase/server/repo/purchase-line-people";
import { createTask, deleteTasks } from "~/domains/task/server/repo/crud";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  productSellersReport,
  productStockSummary,
} from "~/server/generic/entity-report/repo/summary";
import {
  createLocationFixture,
  createProductFixture,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  readProductOwnerPlan,
  setProductOwner,
  undoProductOwner,
} from "./product-owner";

describe("a product's owner", () => {
  const ctx = withTestDb();

  const person = async (name: string) =>
    (
      await createLedgerParty(
        ctx.db,
        { name, kind: "member", notes: null },
        TEST_ACTOR,
      )
    ).output.id;

  /** One product bought on one line and shelved in `places` places. */
  const bought = async (
    label: string,
    beneficiary: LedgerPartyShortcode | null,
    places = 1,
    vendorOwner?: LedgerPartyId,
  ) => {
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({ name: `${label} product` }),
      TEST_ACTOR,
    );
    const vendorId = await findOrCreateVendor(ctx.db, `${label} vendor`);
    const vendorAccount = vendorOwner
      ? await insertWithShortcode(ctx.db, "vendorAccount", {
          vendorId,
          ledgerPartyId: vendorOwner,
          inventoryOwnerDefaultEnabled: true,
        })
      : null;
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId,
      vendorAccountId: vendorAccount?.id,
      date: "2026-09-01",
      displayLabel: label,
    });
    const line = await createExpense(
      ctx.db,
      buildEntity(
        "expense",
        makeExpenseInput({
          name: `${label} line`,
          purchaseId: parseShortcodeFor("purchase", purchase.shortcode),
          productId: product.id,
          cost: 100,
          beneficiaries: [{ partyId: beneficiary, weight: 1 }],
        }),
      ),
      TEST_ACTOR,
    );
    const entries = [];
    for (let index = 0; index < places; index += 1) {
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: `${label} shelf ${index}` }),
        TEST_ACTOR,
      );
      entries.push(
        await insertInventoryEntry(
          ctx.db,
          {
            productId: product.entityId,
            locationId: location.entityId,
            amount: { value: 1, unit: "each" },
          },
          TEST_ACTOR,
        ),
      );
    }
    const productId = parseEntityId("product", product.entityId);
    return {
      productId,
      code: product.id,
      order: purchase.shortcode,
      purchaseId: purchase.id,
      entries,
      line,
      plan: () => readProductOwnerPlan(ctx.db, productId),
      owners: async () =>
        (await computeProductOwners(ctx.db, [productId]))
          .get(productId)
          ?.map(({ label }) => label),
      beneficiaries: async () =>
        (await readExpenseById(ctx.db, line.entityId)).beneficiaries,
    };
  };

  async function remind(
    subject: Awaited<ReturnType<typeof bought>>,
    assigneeId: LedgerPartyShortcode,
  ) {
    const entry = subject.entries.at(-1);
    if (!entry) throw new Error("Expected synthetic stock");
    const dueDate = "2030-02-07";
    const task = await createTask(
      ctx.db,
      {
        name: "Alter synthetic coat",
        status: "not_started",
        trade: "crafts",
        assigneeId,
        projectId: null,
        parentTaskId: null,
        subjectProductId: null,
        sortOrder: null,
        due: { start: dueDate, end: null },
      },
      TEST_ACTOR,
    );
    const reminder = {
      id: parseShortcodeFor("task", task.output.id),
      tag: "Needs tailoring",
      dueDate,
      done: false,
    };
    await withTransactionDatabase(ctx.db, (db) =>
      saveInventoryShelfCare(db, entry.id, {
        ...emptyInventoryShelfCare,
        groups: [{ tags: [reminder.tag], quantity: 1 }],
        reminders: [reminder],
      }),
    );
    return {
      reminder,
      read: async () =>
        (await loadInventoryShelfCare(ctx.db, [entry.id])).get(entry.id)
          ?.reminders[0],
      clear: () => deleteTasks(ctx.db, [reminder.id], TEST_ACTOR),
    };
  }

  it("preserves the seller, purchase and storage identities on a bought product", async () => {
    const subject = await bought("Shelved", null);
    const sellers = await productSellersReport(ctx.db, subject.productId);
    expect(sellers).toMatchObject([
      {
        kind: "records",
        rows: [
          { entity: "vendor", id: expect.any(String), title: "Shelved vendor" },
        ],
      },
      { kind: "records", rows: [{ entity: "purchase", id: subject.order }] },
    ]);
    const stock = await productStockSummary(
      ctx.db,
      subject.code,
      subject.productId,
    );
    expect(stock.find((block) => block.kind === "records")?.rows).toMatchObject(
      [
        {
          entity: "location",
          id: expect.any(String),
          title: "Shelved shelf 0",
        },
      ],
    );
  });

  it("records the owner on the purchase line, and undo restores the exact shares", async () => {
    const ownerId = await person("Synthetic owner");
    const subject = await bought("Plain", null, 2);
    const before = await subject.beneficiaries();
    const plan = await subject.plan();
    expect(plan.purchaseLine?.expenseId).toBe(subject.line.output.id);
    const { undo } = await setProductOwner(
      ctx.db,
      subject.productId,
      {
        productId: subject.code,
        ownerId,
        writeTo: "purchaseLine",
        fingerprint: plan.fingerprint,
      },
      TEST_ACTOR,
    );
    expect(await subject.owners()).toEqual(["Synthetic owner"]);
    expect(await subject.beneficiaries()).toMatchObject([
      { partyId: ownerId, weight: 1 },
    ]);
    if (!undo) throw new Error("Expected an undo");
    await undoProductOwner(ctx.db, subject.productId, undo, TEST_ACTOR);
    expect(await subject.beneficiaries()).toEqual(before);
    expect(await subject.owners()).toEqual(["Unknown"]);
  });

  it("protects private notes and linked tasks during purchase-line ownership changes and undo", async () => {
    const owner = await createLedgerParty(
      ctx.db,
      { name: "Synthetic account owner", kind: "member", notes: null },
      TEST_ACTOR,
    );
    const other = await person("Synthetic next owner");
    const subject = await bought("Synthetic coat", null, 2, owner.entityId);
    const original = await subject.beneficiaries();
    expect(await subject.owners()).toEqual(["Synthetic account owner"]);
    const setOwner = async (ownerId: LedgerPartyShortcode) =>
      setProductOwner(
        ctx.db,
        subject.productId,
        {
          productId: subject.code,
          ownerId,
          writeTo: "purchaseLine",
          fingerprint: (await subject.plan()).fingerprint,
        },
        TEST_ACTOR,
      );
    const hold = /before changing this stock’s owner/;
    const first = await remind(subject, owner.output.id);
    await expect(setOwner(other)).rejects.toThrow(hold);
    await expect(
      setPurchaseLinePerson(
        ctx.db,
        subject.purchaseId,
        {
          purchaseId: parseShortcodeFor("purchase", subject.order),
          partyId: other,
          expenseIds: [subject.line.output.id],
          fingerprint: (
            await readPurchaseLinePeople(ctx.db, subject.purchaseId)
          ).fingerprint,
        },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(hold);
    expect(await subject.beneficiaries()).toEqual(original);
    expect(await subject.owners()).toEqual(["Synthetic account owner"]);
    expect(await first.read()).toEqual(first.reminder);

    const same = await setOwner(owner.output.id);
    if (!same.undo) throw new Error("Expected an undo for the new beneficiary");
    await undoProductOwner(ctx.db, subject.productId, same.undo, TEST_ACTOR);
    expect(await first.read()).toEqual(first.reminder);
    await first.clear();

    const entry = subject.entries.at(-1);
    if (!entry) throw new Error("Expected synthetic stock");
    const savedCare = (await loadInventoryShelfCare(ctx.db, [entry.id])).get(
      entry.id,
    );
    if (!savedCare) throw new Error("Expected saved stock tags");
    await withTransactionDatabase(ctx.db, (db) =>
      saveInventoryShelfCare(db, entry.id, {
        ...savedCare,
        notes: "Private stock notes",
      }),
    );
    await expect(setOwner(other)).rejects.toThrow(hold);
    expect(await subject.beneficiaries()).toEqual(original);
    await withTransactionDatabase(ctx.db, (db) =>
      saveInventoryShelfCare(db, entry.id, savedCare),
    );

    const { undo } = await setOwner(other);
    if (!undo) throw new Error("Expected an undo for the new owner");
    const second = await remind(subject, other);
    await expect(
      undoProductOwner(ctx.db, subject.productId, undo, TEST_ACTOR),
    ).rejects.toThrow(hold);
    expect(await subject.owners()).toEqual(["Synthetic next owner"]);
    expect(await subject.beneficiaries()).toMatchObject([{ partyId: other }]);
    expect(await second.read()).toEqual(second.reminder);
    await second.clear();
    await undoProductOwner(ctx.db, subject.productId, undo, TEST_ACTOR);
    expect(await subject.beneficiaries()).toEqual(original);
    expect(await subject.owners()).toEqual(["Synthetic account owner"]);
  });

  it("refuses an undo once someone saved the same line again", async () => {
    const ownerId = await person("Synthetic owner");
    const subject = await bought("Resaved", null);
    const { undo } = await setProductOwner(
      ctx.db,
      subject.productId,
      {
        productId: subject.code,
        ownerId,
        writeTo: "purchaseLine",
        fingerprint: (await subject.plan()).fingerprint,
      },
      TEST_ACTOR,
    );
    await updateExpenses(
      ctx.db,
      [
        {
          id: subject.line.output.id,
          data: { beneficiaries: [{ partyId: ownerId, weight: 2 }] },
        },
      ],
      TEST_ACTOR,
    );
    if (!undo) throw new Error("Expected an undo");
    await expect(
      undoProductOwner(ctx.db, subject.productId, undo, TEST_ACTOR),
    ).rejects.toThrow(/changed since/);
    expect(await subject.owners()).toEqual(["Synthetic owner"]);
  });

  it("never replaces a beneficiary somebody recorded", async () => {
    const recorded = await person("Synthetic recorded");
    const other = await person("Synthetic other");
    const subject = await bought("Recorded", recorded);
    await expect(
      setProductOwner(
        ctx.db,
        subject.productId,
        {
          productId: subject.code,
          ownerId: other,
          writeTo: "purchaseLine",
          fingerprint: (await subject.plan()).fingerprint,
        },
        TEST_ACTOR,
      ),
    ).rejects.toThrow(/already counts toward/);
    expect(await subject.owners()).toEqual(["Synthetic recorded"]);
  });

  it("marks chosen stock without touching spending, and undo returns it to inheriting", async () => {
    const recorded = await person("Synthetic buyer");
    const next = await person("Synthetic next");
    const subject = await bought("Handed on", recorded, 2);
    const plan = await subject.plan();
    const [entry] = plan.entries;
    if (!entry) throw new Error("Expected stock");
    const { undo } = await setProductOwner(
      ctx.db,
      subject.productId,
      {
        productId: subject.code,
        ownerId: next,
        writeTo: "stock",
        entryIds: [entry.id],
        fingerprint: plan.fingerprint,
      },
      TEST_ACTOR,
    );
    expect(await subject.owners()).toEqual([
      "Synthetic buyer",
      "Synthetic next",
    ]);
    expect(await subject.beneficiaries()).toMatchObject([
      { partyId: recorded },
    ]);
    // Mixed stock can no longer be settled by the purchase line.
    expect((await subject.plan()).purchaseLine).toBeNull();
    if (!undo) throw new Error("Expected an undo");
    await undoProductOwner(ctx.db, subject.productId, undo, TEST_ACTOR);
    expect(await subject.owners()).toEqual(["Synthetic buyer"]);
    expect((await subject.plan()).entries.map(({ mode }) => mode)).toEqual([
      "inherit",
      "inherit",
    ]);
  });
});
