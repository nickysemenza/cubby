import { eq } from "drizzle-orm";
import { taxonomyShortcode } from "tooling/test/product-category-fixtures";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createExpense } from "~/domains/expense/server/repo/crud";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  emailPurchaseLink,
  expense,
  needsYouQuestion,
  purchase,
} from "~/server/db/schema";
import {
  createImageFixture,
  createLocationFixture,
  createProductFixture,
  insertEntityAttachments,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { cookbookChecks } from "./checks/cookbook";
import { expenseChecks } from "./checks/expense";
import { financialAccountChecks } from "./checks/financial-account";
import { financialTransactionChecks } from "./checks/financial-transaction";
import { gardenEntryChecks } from "./checks/garden-entry";
import { ingredientChecks } from "./checks/ingredient";
import { inventoryChecks } from "./checks/inventory";
import { mealChecks } from "./checks/meal";
import { placeChecks } from "./checks/place";
import { productChecks } from "./checks/product";
import { projectChecks } from "./checks/project";
import { purchaseChecks } from "./checks/purchase";
import { recipeChecks } from "./checks/recipe";
import { taskChecks } from "./checks/task";
import { vendorChecks } from "./checks/vendor";

describe("Wave 2 entity quality check calibrations", () => {
  const ctx = withTestDb();

  it("enforces purchase_primary_evidence only when vendor expects evidence and tracks purchase_needs_you", async () => {
    const onlineVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Online Merchant",
      orderEvidence: "online_account",
    });
    const receiptVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Hardware Merchant",
      orderEvidence: "receipt_only",
    });
    const noReceiptVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Grocer",
      orderEvidence: "not_expected",
    });
    const onlinePurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: onlineVendor.id,
      date: "2026-04-02",
    });
    const receiptPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: receiptVendor.id,
      date: "2026-04-02",
    });
    const noReceiptPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: noReceiptVendor.id,
      date: "2026-04-02",
    });

    const initial = await purchaseChecks.evaluate(ctx.db, [
      onlinePurchase.id,
      receiptPurchase.id,
      noReceiptPurchase.id,
    ]);
    const byId = new Map(initial.map((r) => [r.id, r.checks]));
    expect(byId.get(onlinePurchase.id)?.purchase_primary_evidence).toBe("gap");
    expect(byId.get(receiptPurchase.id)?.purchase_primary_evidence).toBe("gap");
    expect(byId.get(noReceiptPurchase.id)?.purchase_primary_evidence).toBe(
      "not_applicable",
    );
    expect(byId.get(onlinePurchase.id)?.purchase_needs_you).toBe("pass");

    // Attaching a primary document satisfies purchase_primary_evidence.
    const doc = await createImageFixture(ctx.db, "wave2-receipt-doc");
    await insertEntityAttachments(ctx.db, {
      entityId: onlinePurchase.id,
      imageId: doc.id,
      documentKind: "receipt",
      sortOrder: 0,
    });
    // Opening a NeedsYouQuestion opens the defect gate; answering closes it.
    const [qRow] = await unwrapDb(ctx.db)
      .insert(needsYouQuestion)
      .values({
        dedupeKey: `wave2-test:${onlinePurchase.id}`,
        kind: "triage_decision",
        status: "open",
        urgency: "missing_fact",
        clusterKey: "wave2-test",
        prompt: "Synthetic question on purchase",
        primaryEntity: "purchase",
        primaryEntityId: onlinePurchase.id,
        primaryShortcode: onlinePurchase.shortcode,
        actions: [
          { id: "dismiss", label: "Dismiss", kind: "dismiss", payload: {} },
        ],
      })
      .returning({ id: needsYouQuestion.id });

    const withDocAndQ = (
      await purchaseChecks.evaluate(ctx.db, [onlinePurchase.id])
    )[0]!.checks;
    expect(withDocAndQ.purchase_primary_evidence).toBe("pass");
    expect(withDocAndQ.purchase_needs_you).toBe("gap");

    await unwrapDb(ctx.db)
      .update(needsYouQuestion)
      .set({ status: "answered" })
      .where(eq(needsYouQuestion.id, qRow!.id));
    await unwrapDb(ctx.db)
      .update(purchase)
      .set({ lifecycleDisposition: "cancelled" })
      .where(eq(purchase.id, receiptPurchase.id));

    const after = new Map(
      (
        await purchaseChecks.evaluate(ctx.db, [
          onlinePurchase.id,
          receiptPurchase.id,
        ])
      ).map((r) => [r.id, r.checks]),
    );
    expect(after.get(onlinePurchase.id)?.purchase_needs_you).toBe("pass");
    expect(after.get(receiptPurchase.id)?.purchase_primary_evidence).toBe(
      "not_applicable",
    );

    // A linked email satisfies purchase_primary_evidence, while a suggested link does not.
    const emailPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: onlineVendor.id,
      date: "2026-04-02",
    });
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Buyer",
      kind: "member",
    });
    const orderEmail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: member.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-order-msg",
      checksum: "a".repeat(64),
      status: "completed",
      subject: "Synthetic order confirmation",
      sender: "orders@synthetic.example.test",
    });
    await unwrapDb(ctx.db).insert(emailPurchaseLink).values({
      emailId: orderEmail.id,
      purchaseId: emailPurchase.id,
      kind: "suggested",
    });
    const suggestedCheck = (
      await purchaseChecks.evaluate(ctx.db, [emailPurchase.id])
    )[0]!.checks;
    expect(suggestedCheck.purchase_primary_evidence).toBe("gap");
    await unwrapDb(ctx.db)
      .update(emailPurchaseLink)
      .set({ kind: "linked" })
      .where(eq(emailPurchaseLink.purchaseId, emailPurchase.id));
    const linkedCheck = (
      await purchaseChecks.evaluate(ctx.db, [emailPurchase.id])
    )[0]!.checks;
    expect(linkedCheck.purchase_primary_evidence).toBe("pass");
  });

  it("checks expense_purchase and expense_quantity_sign across purchases, returns, concessions, and discards", async () => {
    const v = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Supply Store",
      orderEvidence: "not_expected",
    });
    const pur = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: v.id,
      date: "2026-04-02",
    });
    const prod = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Supply Item",
        categoryId: taxonomyShortcode("supplies"),
      }),
      TEST_ACTOR,
    );
    const standalone = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic standalone line",
        cost: 20,
        purchaseId: null,
        productId: prod.id,
        lineKind: "principal",
        productQuantity: 1,
      }),
      TEST_ACTOR,
    );
    const badNegQty = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic positive cost negative qty",
        cost: 20,
        purchaseId: pur.shortcode,
        productId: prod.id,
        lineKind: "principal",
        productQuantity: 1,
      }),
      TEST_ACTOR,
    );
    // Simulate a legacy row predating write-time quantity-sign validation.
    await unwrapDb(ctx.db)
      .update(expense)
      .set({ productQuantity: -2 })
      .where(eq(expense.id, badNegQty.entityId));
    const validReturn = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic return",
        cost: -20,
        purchaseId: pur.shortcode,
        productId: prod.id,
        lineKind: "principal",
        productQuantity: -1,
      }),
      TEST_ACTOR,
    );
    const validConcession = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic price adjustment",
        cost: -5,
        purchaseId: pur.shortcode,
        productId: prod.id,
        lineKind: "principal",
        productQuantity: 0,
      }),
      TEST_ACTOR,
    );
    const validDiscard = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic discard",
        cost: 0,
        purchaseId: null,
        productId: prod.id,
        lineKind: "principal",
        productQuantity: -1,
      }),
      TEST_ACTOR,
    );

    const results = new Map(
      (
        await expenseChecks.evaluate(ctx.db, [
          standalone.entityId,
          badNegQty.entityId,
          validReturn.entityId,
          validConcession.entityId,
          validDiscard.entityId,
        ])
      ).map((r) => [r.id, r.checks]),
    );
    expect(results.get(standalone.entityId)?.expense_purchase).toBe("gap");
    expect(results.get(standalone.entityId)?.expense_quantity_sign).toBe(
      "pass",
    );
    expect(results.get(badNegQty.entityId)?.expense_purchase).toBe("pass");
    expect(results.get(badNegQty.entityId)?.expense_quantity_sign).toBe("gap");
    expect(results.get(validReturn.entityId)?.expense_quantity_sign).toBe(
      "pass",
    );
    expect(results.get(validConcession.entityId)?.expense_quantity_sign).toBe(
      "pass",
    );
    expect(results.get(validDiscard.entityId)?.expense_purchase).toBe(
      "not_applicable",
    );
    expect(results.get(validDiscard.entityId)?.expense_quantity_sign).toBe(
      "pass",
    );
  });

  it("checks product_food_ingredient, NeedsYou gates on product/ingredient/transaction, and financial_transaction_date", async () => {
    const ing = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic Spice",
    });
    const foodNoIng = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Food Unlinked",
        categoryId: taxonomyShortcode("food"),
      }),
      TEST_ACTOR,
    );
    const foodWithIng = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Food Linked",
        categoryId: taxonomyShortcode("food"),
        ingredientId: ing.shortcode,
      }),
      TEST_ACTOR,
    );
    const nonFood = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Supply",
        categoryId: taxonomyShortcode("supplies"),
      }),
      TEST_ACTOR,
    );

    await unwrapDb(ctx.db)
      .insert(needsYouQuestion)
      .values({
        dedupeKey: `wave2-dup:${foodNoIng.entityId}`,
        kind: "duplicate_or_conflict",
        status: "open",
        urgency: "missing_fact",
        clusterKey: "wave2-dup",
        prompt: "Synthetic duplicate product",
        primaryEntity: "product",
        primaryEntityId: foodNoIng.entityId,
        primaryShortcode: foodNoIng.id,
        secondaryEntity: "ingredient",
        secondaryEntityId: ing.id,
        secondaryShortcode: ing.shortcode,
        actions: [
          { id: "dismiss", label: "Dismiss", kind: "dismiss", payload: {} },
        ],
      });

    const prodResults = new Map(
      (
        await productChecks.evaluate(ctx.db, [
          foodNoIng.entityId,
          foodWithIng.entityId,
          nonFood.entityId,
        ])
      ).map((r) => [r.id, r.checks]),
    );
    expect(prodResults.get(foodNoIng.entityId)?.product_food_ingredient).toBe(
      "gap",
    );
    expect(prodResults.get(foodNoIng.entityId)?.product_needs_you).toBe("gap");
    expect(prodResults.get(foodWithIng.entityId)?.product_food_ingredient).toBe(
      "pass",
    );
    expect(prodResults.get(foodWithIng.entityId)?.product_needs_you).toBe(
      "pass",
    );
    expect(prodResults.get(nonFood.entityId)?.product_food_ingredient).toBe(
      "not_applicable",
    );

    // Secondary reference opens the defect gate on Ingredient too.
    const ingResult = (await ingredientChecks.evaluate(ctx.db, [ing.id]))[0]!
      .checks;
    expect(ingResult.ingredient_needs_you).toBe("gap");

    // FinancialTransaction date + needs_you.
    const acct = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Checking",
      identity: { kind: "cash" },
    });
    const undatedTx = await insertFieldsFixture(
      ctx.db,
      "financialTransaction",
      {
        accountId: acct.id,
        kind: "purchase",
        status: "pending",
        amount: 1200n,
        postedDate: null,
        transactionDate: null,
      },
    );
    const datedTx = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: acct.id,
      kind: "purchase",
      status: "posted",
      amount: 1200n,
      postedDate: "2026-04-02",
    });
    const txResults = new Map(
      (
        await financialTransactionChecks.evaluate(ctx.db, [
          undatedTx.id,
          datedTx.id,
        ])
      ).map((r) => [r.id, r.checks]),
    );
    expect(txResults.get(undatedTx.id)?.financial_transaction_date).toBe("gap");
    expect(txResults.get(datedTx.id)?.financial_transaction_date).toBe("pass");
    expect(txResults.get(datedTx.id)?.financial_transaction_needs_you).toBe(
      "pass",
    );
  });

  it("calibrates meal, gardenEntry, inventory, task, project, financialAccount, cookbook, place, vendor, and recipe checks", async () => {
    // Meal: non-cooked empty meal is no longer not_assessed.
    const diningOut = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-04-02",
      name: "Synthetic Cafe",
      mealKind: "eating_out",
    });
    const mealRes = (await mealChecks.evaluate(ctx.db, [diningOut.id]))[0]!
      .checks;
    expect(mealRes.meal_contents).toBe("gap");

    // GardenEntry: blank note fails even with bed photo, passes with own photo.
    const bed = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic Bed" }),
      TEST_ACTOR,
    );
    const bedPhoto = await createImageFixture(ctx.db, "wave2-bed-photo");
    await insertEntityAttachments(ctx.db, {
      entityId: bed.entityId,
      imageId: bedPhoto.id,
      sortOrder: 0,
    });
    const blankNote = await insertFieldsFixture(ctx.db, "gardenEntry", {
      locationId: bed.entityId,
      observedOn: "2026-04-02",
      kind: "note",
      notes: null,
    });
    const photoNote = await insertFieldsFixture(ctx.db, "gardenEntry", {
      locationId: bed.entityId,
      observedOn: "2026-04-02",
      kind: "note",
      notes: null,
    });
    const entryPhoto = await createImageFixture(ctx.db, "wave2-entry-photo");
    await insertEntityAttachments(ctx.db, {
      entityId: photoNote.id,
      imageId: entryPhoto.id,
      sortOrder: 0,
    });
    const geResults = new Map(
      (
        await gardenEntryChecks.evaluate(ctx.db, [blankNote.id, photoNote.id])
      ).map((r) => [r.id, r.checks]),
    );
    expect(geResults.get(blankNote.id)?.garden_entry_note).toBe("gap");
    expect(geResults.get(photoNote.id)?.garden_entry_note).toBe("pass");

    // Inventory: stockTracked scoping + gift acquisitionOrigin exemption.
    const trackedProd = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Tracked Item",
        stockTracked: true,
        acquisitionOrigin: "purchased",
      }),
      TEST_ACTOR,
    );
    const untrackedGift = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Gift Item",
        stockTracked: false,
        acquisitionOrigin: "gift",
      }),
      TEST_ACTOR,
    );
    const trackedInv = await insertFieldsFixture(ctx.db, "inventory", {
      productId: trackedProd.entityId,
      locationId: bed.entityId,
      amountValue: 1,
      amountUnit: "each",
      placement: "stock",
      verifiedAt: null,
    });
    const giftInv = await insertFieldsFixture(ctx.db, "inventory", {
      productId: untrackedGift.entityId,
      locationId: bed.entityId,
      amountValue: 1,
      amountUnit: "each",
      placement: "stock",
      verifiedAt: null,
    });
    const invResults = new Map(
      (await inventoryChecks.evaluate(ctx.db, [trackedInv.id, giftInv.id])).map(
        (r) => [r.id, r.checks],
      ),
    );
    expect(invResults.get(trackedInv.id)?.inventory_verified).toBe("gap");
    expect(invResults.get(trackedInv.id)?.inventory_source).toBe("gap");
    expect(invResults.get(giftInv.id)?.inventory_verified).toBe(
      "not_applicable",
    );
    expect(invResults.get(giftInv.id)?.inventory_source).toBe("not_applicable");

    // Recording an acquiring expense on the Product satisfies inventory_source without pinning sourceExpenseId.
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic tracked purchase",
        cost: 25,
        productId: trackedProd.id,
        lineKind: "principal",
        productQuantity: 1,
      }),
      TEST_ACTOR,
    );
    const invAfterAcq = (
      await inventoryChecks.evaluate(ctx.db, [trackedInv.id])
    )[0]!.checks;
    expect(invAfterAcq.inventory_source).toBe("pass");

    // Task lifecycle + Project end date + FinancialAccount provider + Cookbook product + Place geo + Vendor capture routing + Recipe servings.
    const badTask = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic Inconsistent Task",
      status: "not_started",
      completedOn: "2026-04-02",
    });
    const doneProject = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic Done Project",
      kind: "household",
      status: "done",
      startDate: "2026-04-01",
      endDate: null,
    });
    const cashAcct = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Cash",
      identity: { kind: "cash" },
      providerVendorId: null,
    });
    const cardAcct = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "credit_card", network: "visa" },
      providerVendorId: null,
    });
    const book = await insertFieldsFixture(ctx.db, "cookbook", {
      name: "Synthetic Cookbook",
      sourceLabel: "synthetic.epub",
      rawJson: {
        contract: "v1",
        source: {
          label: "synthetic.epub",
          sha256: "0".repeat(64),
          title: "Synthetic Cookbook",
          authors: [],
          identifiers: [],
          subjects: [],
        },
        chapters: [],
        edges: [],
      },
      productId: null,
    });
    const venueNoGeo = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Venue",
      kind: "venue",
      city: "Portland",
      address: null,
      latitude: null,
      longitude: null,
    });
    const otherPlace = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Park",
      kind: "other",
      city: "Portland",
      address: null,
    });
    const onlineNoRoute = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Online Unrouted",
      orderEvidence: "online_account",
      browserDomains: [],
      orderEmailSenders: [],
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: onlineNoRoute.id,
      date: "2026-04-02",
    });
    const recipeNoServings = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic Soup",
      servings: null,
      yield: null,
    });

    const [taskRes, projRes, acctRes, bookRes, placeRes, venRes, recRes] =
      await Promise.all([
        taskChecks.evaluate(ctx.db, [badTask.id]),
        projectChecks.evaluate(ctx.db, [doneProject.id]),
        financialAccountChecks.evaluate(ctx.db, [cashAcct.id, cardAcct.id]),
        cookbookChecks.evaluate(ctx.db, [book.id]),
        placeChecks.evaluate(ctx.db, [venueNoGeo.id, otherPlace.id]),
        vendorChecks.evaluate(ctx.db, [onlineNoRoute.id]),
        recipeChecks.evaluate(ctx.db, [recipeNoServings.id]),
      ]);
    expect(taskRes[0]!.checks.task_lifecycle).toBe("gap");
    expect(projRes[0]!.checks.project_end_date).toBe("gap");
    const acctMap = new Map(acctRes.map((r) => [r.id, r.checks]));
    expect(acctMap.get(cashAcct.id)?.financial_account_provider).toBe(
      "not_applicable",
    );
    expect(acctMap.get(cardAcct.id)?.financial_account_provider).toBe("gap");
    expect(bookRes[0]!.checks.cookbook_product).toBe("gap");
    const placeMap = new Map(placeRes.map((r) => [r.id, r.checks]));
    expect(placeMap.get(venueNoGeo.id)?.place_address_geo).toBe("gap");
    expect(placeMap.get(otherPlace.id)?.place_address_geo).toBe(
      "not_applicable",
    );
    expect(venRes[0]!.checks.vendor_capture_routing).toBe("gap");
    expect(recRes[0]!.checks.recipe_servings).toBe("gap");
  });
});
