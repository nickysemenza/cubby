import {
  type LedgerPartyId,
  type LedgerPartyShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { EditInventoryShelfInput } from "@cubby/schemas/inventory-shelf";
import { buildEntity } from "tooling/factories/build";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  readExpenseById,
  updateExpenses,
} from "~/domains/expense/server/repo/crud";
import { insertInventoryEntry } from "~/domains/inventory/server/repo/crud";
import { loadInventoryShelfCare } from "~/domains/inventory/server/repo/inventory-shelf-care";
import {
  editInventoryShelf,
  undoInventoryShelf,
} from "~/domains/inventory/server/repo/inventory-shelf-write";
import { loadInventoryShelfVersions } from "~/domains/inventory/server/repo/inventory-shelf-write-state";
import {
  computeProductOwners,
  loadEffectiveInventoryOwnershipById,
} from "~/domains/inventory/server/repo/ownership";
import { confirmInventoryOwnership } from "~/domains/inventory/server/repo/ownership-mutations";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import {
  readPurchaseLinePeople,
  setPurchaseLinePerson,
  undoPurchaseLinePerson,
} from "~/domains/purchase/server/repo/purchase-line-people";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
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

  it("requires confirmed stock ownership for personal notes and reminders and keeps that care through purchase-line edits", async () => {
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic account owner",
      kind: "member",
      userId: TEST_ACTOR.userId,
    });
    const other = await person("Synthetic next owner");
    const subject = await bought("Synthetic coat", null, 2, owner.id);
    const [entry, inheritedEntry] = subject.entries;
    if (!entry || !inheritedEntry)
      throw new Error("Expected two stock entries.");

    const inventoryId = parseShortcodeFor("inventory", entry.shortcode);
    const inherited = await loadEffectiveInventoryOwnershipById(
      ctx.db,
      entry.id,
    );
    if (!inherited) throw new Error("Expected ownership evidence.");
    expect(inherited).toMatchObject({
      mode: "inherit",
      effectiveOwner: { id: owner.shortcode },
    });
    const edit = async (change: EditInventoryShelfInput["change"]) => {
      const version = (
        await loadInventoryShelfVersions(ctx.db, [entry.id])
      ).get(entry.id);
      if (!version) throw new Error("Expected a stock version.");
      return editInventoryShelf(ctx.db, TEST_ACTOR, {
        inventoryId,
        requestId: crypto.randomUUID(),
        version,
        change,
      });
    };
    const undo = (undoToken: string) =>
      undoInventoryShelf(ctx.db, TEST_ACTOR, {
        undoToken,
        requestId: crypto.randomUUID(),
      });
    const readCare = async () =>
      (await loadInventoryShelfCare(ctx.db, [entry.id])).get(entry.id);
    const tags: EditInventoryShelfInput["change"] = {
      kind: "tags",
      groups: [{ tags: ["Needs tailoring"], quantity: 1 }],
    };
    const notes = { kind: "notes", notes: "Synthetic fit notes" } as const;
    const reminder = {
      kind: "reminder",
      tag: "Needs tailoring",
      dueDate: "2030-02-07",
    } as const;
    const tagging = await edit(tags);
    await expect(edit(notes)).rejects.toThrow("Confirm ownership");
    await expect(edit(reminder)).rejects.toThrow("Confirm ownership");
    await undo(tagging.undoToken);
    expect(await readCare()).toBeUndefined();

    await confirmInventoryOwnership(
      ctx.db,
      entry.id,
      inherited.evidenceFingerprint,
      undefined,
      TEST_ACTOR,
    );
    await edit(tags);
    const savedNote = await edit(notes);
    await undo(savedNote.undoToken);
    expect(await readCare()).toMatchObject({ notes: null });
    await edit(notes);
    await edit(reminder);
    const care = await readCare();
    expect(care).toMatchObject({
      notes: notes.notes,
      reminders: [{ tag: reminder.tag, dueDate: reminder.dueDate }],
    });

    await expect(
      setProductOwner(
        ctx.db,
        subject.productId,
        {
          productId: subject.code,
          ownerId: other,
          writeTo: "stock",
          entryIds: [inventoryId],
          fingerprint: (await subject.plan()).fingerprint,
        },
        TEST_ACTOR,
      ),
    ).rejects.toThrow("before changing this stock’s owner");

    const original = await subject.beneficiaries();
    const changed = await setPurchaseLinePerson(
      ctx.db,
      subject.purchaseId,
      {
        purchaseId: parseShortcodeFor("purchase", subject.order),
        partyId: other,
        expenseIds: [subject.line.output.id],
        fingerprint: (await readPurchaseLinePeople(ctx.db, subject.purchaseId))
          .fingerprint,
      },
      TEST_ACTOR,
    );
    expect(
      await loadEffectiveInventoryOwnershipById(ctx.db, inheritedEntry.id),
    ).toMatchObject({
      mode: "inherit",
      effectiveOwner: { id: other },
    });
    expect(
      await loadEffectiveInventoryOwnershipById(ctx.db, entry.id),
    ).toMatchObject({
      mode: "explicit",
      effectiveOwner: { id: owner.shortcode },
    });
    expect(await readCare()).toEqual(care);

    await undoPurchaseLinePerson(
      ctx.db,
      subject.purchaseId,
      changed.undo,
      TEST_ACTOR,
    );
    expect(await subject.beneficiaries()).toEqual(original);
    expect(
      await loadEffectiveInventoryOwnershipById(ctx.db, inheritedEntry.id),
    ).toMatchObject({
      mode: "inherit",
      effectiveOwner: { id: owner.shortcode },
    });
    expect(await readCare()).toEqual(care);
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
