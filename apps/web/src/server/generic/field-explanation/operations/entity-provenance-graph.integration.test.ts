import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { sourceOrderObservation } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { loadEntityProvenanceGraph } from "~/server/generic/field-explanation/operations/entity-provenance-graph";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { savePriceFixture } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

const RAW_UUID_REGEX =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe("entity provenance graph API", () => {
  const ctx = withTestDb();

  const context = (userId = ctx.actor.userId) =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId } }),
    );

  it("aggregates apparel facts, Purchaser/Funder/Beneficiary/Owner roles, redacts other member mail, avoids raw UUIDs, and paginates", async () => {
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Alex",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const otherUserId = testUserId("00000000-0000-4000-8000-000000000099");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic Jordan",
      email: "synthetic-jordan@example.com",
      emailVerified: true,
    });
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Jordan",
      kind: "member" as const,
      userId: otherUserId,
    });
    const home = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Residence",
      type: "house",
    });
    const closet = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Coat Closet",
      type: "room",
      parentId: home.id,
    });
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Outerwear Brand",
    });
    const productRow = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Storm Shell",
      brandId: brand.id,
      model: "STORM-V2",
      sizeSystem: "Alpha",
      size: "M",
      color: "Black",
      fit: "Regular",
      materialComposition: "3L Gore Shell",
      careInstructions: "Machine wash cold",
      season: "All-season",
    });
    await savePriceFixture(ctx.db, productRow, 499, ctx.actor);
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Joint Chase",
      ledgerPartyId: parseShortcodeFor("ledgerParty", memberA.shortcode),
    });
    const purchaseRow = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: brand.id,
      date: "2026-05-12",
      statedTotal: moneyToMinor(549),
      purchaserOverrideId: memberA.id,
    });
    const txRow = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(549),
      postedDate: "2026-05-12",
      merchant: "SYNTHETIC OUTERWEAR",
    });
    await createPurchaseEventRecord(ctx.db, "FinancialTransactionAllocation", {
      transactionId: txRow.id,
      purchaseId: purchaseRow.id,
      amountMinor: moneyToMinor(549),
    });
    const expenseRow = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Storm Shell",
      cost: moneyToMinor(549),
      date: "2026-05-12",
      lineKind: "principal",
      costType: "materials",
      productId: productRow.id,
      productQuantity: 1,
      purchaseId: purchaseRow.id,
    });
    await createPurchaseEventRecords(ctx.db, "ExpenseAttribution", [
      {
        expenseId: expenseRow.id,
        role: "funder",
        ledgerPartyId: memberA.id,
        weight: 50,
      },
      {
        expenseId: expenseRow.id,
        role: "funder",
        ledgerPartyId: memberB.id,
        weight: 50,
      },
      {
        expenseId: expenseRow.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 100,
      },
    ]);
    const invRow = await insertWithShortcode(ctx.db, "inventory", {
      productId: productRow.id,
      locationId: closet.id,
      amountValue: 1,
      amountUnit: "each",
      ownershipMode: "explicit",
      ownerLedgerPartyId: memberA.id,
      sourceExpenseId: expenseRow.id,
      sourcePurchaseId: purchaseRow.id,
    });

    // Seed a private email observation owned by memberB — must be redacted when memberA reads!
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        purchaseId: purchaseRow.id,
        vendorId: brand.id,
        ledgerPartyId: memberB.id,
        orderKey: "synthetic-private-mail-order",
        sourceKind: "mail_message",
        sourceExternalKey: "private-msg-999",
        checksum: "9".repeat(64),
        contentFingerprint: "8".repeat(64),
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: "synthetic-private-mail-order",
            orderedAt: "2026-05-12T12:00:00Z",
            merchant: "Synthetic Outerwear Brand",
            currency: "USD",
            printedGrandTotal: 549,
            lines: [],
            payments: [],
            allShipmentsDelivered: true,
          },
        }),
        productBindings: [],
      });

    // 1. Read Product provenance graph with small pageSize to verify cursor pagination!
    const page1 = await loadEntityProvenanceGraph(context(ctx.actor.userId), {
      entity: "product",
      id: parseShortcodeFor("product", productRow.shortcode),
      pageSize: 3,
    });
    expect(page1.subject.entityId).toBe(productRow.shortcode);
    expect(page1.summary.redactedSources).toBe(1);
    expect(page1.summary.tiers).toHaveLength(4);
    expect(page1.layers).toHaveLength(5);
    expect(page1.page.hasMore).toBe(true);
    expect(page1.page.nextCursor).toBeTruthy();

    // Verify all 4 role attribution layers!
    const roleMap = new Map(page1.roles.map((r) => [r.role, r]));
    expect(roleMap.get("purchaser")?.summary).toContain("Synthetic Alex");
    expect(roleMap.get("funder")?.summary).toContain("50%");
    expect(roleMap.get("funder")?.shares).toHaveLength(2);
    expect(roleMap.get("beneficiary")?.summary).toContain("Synthetic Alex");
    expect(roleMap.get("physical_owner")?.summary).toContain("Synthetic Alex");

    // Walk remaining pages via cursor
    const collectedIds = new Set(page1.facts.map((f) => f.id));
    let cursor = page1.page.nextCursor;
    while (cursor) {
      const next = await loadEntityProvenanceGraph(context(ctx.actor.userId), {
        entity: "product",
        id: parseShortcodeFor("product", productRow.shortcode),
        cursor,
        pageSize: 3,
      });
      for (const fact of next.facts) {
        expect(collectedIds.has(fact.id)).toBe(false);
        collectedIds.add(fact.id);
      }
      cursor = next.page.nextCursor;
    }
    expect(collectedIds.size).toBe(page1.page.totalFacts);
    expect(collectedIds.has("apparel-variant")).toBe(true);
    expect(collectedIds.has("apparel-care")).toBe(true);
    expect(collectedIds.has("unit-price")).toBe(true);

    // Never expose raw DB UUIDs anywhere in the serialized response!
    expect(JSON.stringify(page1)).not.toMatch(RAW_UUID_REGEX);

    // 2. Verify Inventory provenance exposes durable acquisition link + explicit owner precedence!
    const invGraph = await loadEntityProvenanceGraph(
      context(ctx.actor.userId),
      {
        entity: "inventory",
        id: parseShortcodeFor("inventory", invRow.shortcode),
        pageSize: 20,
      },
    );
    const acqFact = invGraph.facts.find((f) => f.id === "acquisition-link");
    expect(acqFact?.effectiveValue).toContain(expenseRow.shortcode);
    const ownerFact = invGraph.facts.find((f) => f.id === "owner");
    expect(ownerFact?.effectiveValue).toBe("Synthetic Alex");
    expect(ownerFact?.winningLayer).toBe("manual");
    expect(ownerFact?.whyField).toBe("ownerLedgerPartyId");
    expect(JSON.stringify(invGraph)).not.toMatch(RAW_UUID_REGEX);

    // 3. Verify Purchase provenance redacts memberB's mail for memberA, but shows it for memberB!
    const purchaseAsA = await loadEntityProvenanceGraph(
      context(ctx.actor.userId),
      {
        entity: "purchase",
        id: parseShortcodeFor("purchase", purchaseRow.shortcode),
        pageSize: 20,
      },
    );
    expect(purchaseAsA.summary.redactedSources).toBe(1);
    expect(purchaseAsA.facts.some((f) => f.id === "source-observations")).toBe(
      false,
    );

    const purchaseAsB = await loadEntityProvenanceGraph(context(otherUserId), {
      entity: "purchase",
      id: parseShortcodeFor("purchase", purchaseRow.shortcode),
      pageSize: 20,
    });
    expect(purchaseAsB.summary.redactedSources).toBe(0);
    expect(purchaseAsB.facts.some((f) => f.id === "source-observations")).toBe(
      true,
    );
  });

  it("computes exact multi-line Purchase party share dollar amounts and percentages and fails closed on non-mail/other-owner/userless observation owners", async () => {
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Alex",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const otherUserId = testUserId("00000000-0000-4000-8000-000000000098");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic Sam",
      email: "synthetic-sam@example.com",
      emailVerified: true,
    });
    const memberB = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Sam",
      kind: "member" as const,
      userId: otherUserId,
    });
    const userlessParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Guest",
      kind: "guest" as const,
      userId: null,
    });
    const vendorRow = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Multi-Line Retailer",
    });

    // Case 1: Two lines ($100 + $50) both 100% for Party A -> $150 (15000 minor), 100%.
    const purchaseSameParty = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorRow.id,
      date: "2026-06-01",
      statedTotal: moneyToMinor(150),
    });
    const expA1 = await insertWithShortcode(ctx.db, "expense", {
      name: "Line 1 ($100)",
      cost: moneyToMinor(100),
      date: "2026-06-01",
      lineKind: "principal",
      costType: "materials",
      purchaseId: purchaseSameParty.id,
    });
    const expA2 = await insertWithShortcode(ctx.db, "expense", {
      name: "Line 2 ($50)",
      cost: moneyToMinor(50),
      date: "2026-06-01",
      lineKind: "principal",
      costType: "materials",
      purchaseId: purchaseSameParty.id,
    });
    await createPurchaseEventRecords(ctx.db, "ExpenseAttribution", [
      {
        expenseId: expA1.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 100,
      },
      {
        expenseId: expA2.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 100,
      },
    ]);

    const samePartyGraph = await loadEntityProvenanceGraph(
      context(ctx.actor.userId),
      {
        entity: "purchase",
        id: parseShortcodeFor("purchase", purchaseSameParty.shortcode),
        pageSize: 20,
      },
    );
    const samePartyBeneficiary = samePartyGraph.roles.find(
      (r) => r.role === "beneficiary",
    );
    expect(samePartyBeneficiary?.shares).toEqual([
      expect.objectContaining({
        partyName: "Synthetic Alex",
        amountMinor: 15000,
        sharePercent: 100,
      }),
    ]);

    // Case 2: $100 Party A + $10 Party B -> 90.9% / 9.1% and exact amounts ($100 / $10).
    // Also verify settlement transactions across two cards ($100 A + $10 B) use exact amounts.
    const cardA = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Card A",
      ledgerPartyId: parseShortcodeFor("ledgerParty", memberA.shortcode),
    });
    const cardB = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Card B",
      ledgerPartyId: parseShortcodeFor("ledgerParty", memberB.shortcode),
    });
    const purchaseSplit = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorRow.id,
      date: "2026-06-02",
      statedTotal: moneyToMinor(110),
    });
    const txA = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: cardA.entityId,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(100),
      postedDate: "2026-06-02",
      merchant: "SYNTHETIC RETAILER",
    });
    const txB = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: cardB.entityId,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(10),
      postedDate: "2026-06-02",
      merchant: "SYNTHETIC RETAILER",
    });
    await createPurchaseEventRecord(ctx.db, "FinancialTransactionAllocation", {
      transactionId: txA.id,
      purchaseId: purchaseSplit.id,
      amountMinor: moneyToMinor(100),
    });
    await createPurchaseEventRecord(ctx.db, "FinancialTransactionAllocation", {
      transactionId: txB.id,
      purchaseId: purchaseSplit.id,
      amountMinor: moneyToMinor(10),
    });
    const expSplitA = await insertWithShortcode(ctx.db, "expense", {
      name: "Line A ($100)",
      cost: moneyToMinor(100),
      date: "2026-06-02",
      lineKind: "principal",
      costType: "materials",
      purchaseId: purchaseSplit.id,
    });
    const expSplitB = await insertWithShortcode(ctx.db, "expense", {
      name: "Line B ($10)",
      cost: moneyToMinor(10),
      date: "2026-06-02",
      lineKind: "principal",
      costType: "materials",
      purchaseId: purchaseSplit.id,
    });
    await createPurchaseEventRecords(ctx.db, "ExpenseAttribution", [
      {
        expenseId: expSplitA.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 100,
      },
      {
        expenseId: expSplitB.id,
        role: "beneficiary",
        ledgerPartyId: memberB.id,
        weight: 100,
      },
    ]);

    // Seed non-mail vendor_export observations owned by another member AND by a userless party.
    // Both must fail closed (redacted) when read by memberA.
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values([
        {
          purchaseId: purchaseSplit.id,
          vendorId: vendorRow.id,
          ledgerPartyId: memberB.id,
          orderKey: "synthetic-nonmail-other-member",
          sourceKind: "vendor_export",
          sourceExternalKey: "export-other-member-1",
          checksum: "1".repeat(64),
          contentFingerprint: "2".repeat(64),
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: "synthetic-nonmail-other-member",
              orderedAt: "2026-06-02T12:00:00Z",
              merchant: "Synthetic Multi-Line Retailer",
              currency: "USD",
              printedGrandTotal: 110,
              lines: [],
              payments: [],
              allShipmentsDelivered: true,
            },
          }),
          productBindings: [],
        },
        {
          purchaseId: purchaseSplit.id,
          vendorId: vendorRow.id,
          ledgerPartyId: userlessParty.id,
          orderKey: "synthetic-nonmail-userless",
          sourceKind: "vendor_export",
          sourceExternalKey: "export-userless-2",
          checksum: "3".repeat(64),
          contentFingerprint: "4".repeat(64),
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: "synthetic-nonmail-userless",
              orderedAt: "2026-06-02T12:00:00Z",
              merchant: "Synthetic Multi-Line Retailer",
              currency: "USD",
              printedGrandTotal: 110,
              lines: [],
              payments: [],
              allShipmentsDelivered: true,
            },
          }),
          productBindings: [],
        },
      ]);

    const splitGraph = await loadEntityProvenanceGraph(
      context(ctx.actor.userId),
      {
        entity: "purchase",
        id: parseShortcodeFor("purchase", purchaseSplit.shortcode),
        pageSize: 20,
      },
    );
    const splitBeneficiary = splitGraph.roles.find(
      (r) => r.role === "beneficiary",
    );
    expect(splitBeneficiary?.shares).toEqual([
      expect.objectContaining({
        partyName: "Synthetic Alex",
        amountMinor: 10000,
        sharePercent: 90.9,
      }),
      expect.objectContaining({
        partyName: "Synthetic Sam",
        amountMinor: 1000,
        sharePercent: 9.1,
      }),
    ]);
    const splitFunder = splitGraph.roles.find((r) => r.role === "funder");
    expect(splitFunder?.shares).toEqual([
      expect.objectContaining({
        partyName: "Synthetic Alex",
        amountMinor: 10000,
        sharePercent: 90.9,
      }),
      expect.objectContaining({
        partyName: "Synthetic Sam",
        amountMinor: 1000,
        sharePercent: 9.1,
      }),
    ]);
    expect(splitGraph.summary.redactedSources).toBe(2);
    expect(splitGraph.facts.some((f) => f.id === "source-observations")).toBe(
      false,
    );
  });

  it("populates inventory and purchase provenance roles from an inferred single acquisition when sourcePurchaseId is null", async () => {
    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Casey",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });
    const closet = await insertWithShortcode(ctx.db, "location", {
      name: "Synthetic Guest Closet",
      type: "room",
    });
    const vendorRow = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Bootmaker",
    });
    const productRow = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Work Boot",
      brandId: vendorRow.id,
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Visa",
      ledgerPartyId: parseShortcodeFor("ledgerParty", memberA.shortcode),
    });
    const purchaseRow = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendorRow.id,
      date: "2026-06-15",
      statedTotal: moneyToMinor(180),
      purchaserOverrideId: memberA.id,
    });
    const txRow = await insertWithShortcode(ctx.db, "financialTransaction", {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(180),
      postedDate: "2026-06-15",
      merchant: "SYNTHETIC BOOTMAKER",
    });
    await createPurchaseEventRecord(ctx.db, "FinancialTransactionAllocation", {
      transactionId: txRow.id,
      purchaseId: purchaseRow.id,
      amountMinor: moneyToMinor(180),
    });
    const expenseRow = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Work Boot",
      cost: moneyToMinor(180),
      date: "2026-06-15",
      lineKind: "principal",
      costType: "materials",
      productId: productRow.id,
      productQuantity: 1,
      purchaseId: purchaseRow.id,
    });
    await createPurchaseEventRecords(ctx.db, "ExpenseAttribution", [
      {
        expenseId: expenseRow.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 100,
      },
    ]);
    // Unlinked InventoryEntry (sourceExpenseId = null, sourcePurchaseId = null)
    const invRow = await insertWithShortcode(ctx.db, "inventory", {
      productId: productRow.id,
      locationId: closet.id,
      amountValue: 1,
      amountUnit: "each",
      ownershipMode: "explicit",
      ownerLedgerPartyId: memberA.id,
    });

    const invGraph = await loadEntityProvenanceGraph(
      context(ctx.actor.userId),
      {
        entity: "inventory",
        id: parseShortcodeFor("inventory", invRow.shortcode),
        pageSize: 20,
      },
    );
    const acqFact = invGraph.facts.find((f) => f.id === "acquisition-link");
    expect(acqFact?.effectiveValue).toBe(purchaseRow.shortcode);
    expect(acqFact?.whyField).toBe("sourcePurchaseId");
    expect(acqFact?.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: purchaseRow.shortcode,
          status: "won",
          reason: "Inferred from the only recorded acquisition",
          entityRef: {
            entityKind: "purchase",
            entityId: purchaseRow.shortcode,
          },
        }),
      ]),
    );
    const roleMap = new Map(invGraph.roles.map((r) => [r.role, r]));
    expect(roleMap.get("purchaser")?.summary).toContain("Synthetic Casey");
    expect(roleMap.get("funder")?.summary).toContain("Synthetic Casey");
    expect(roleMap.get("beneficiary")?.summary).toContain("Synthetic Casey");
    expect(roleMap.get("physical_owner")?.summary).toBe("Synthetic Casey");
    expect(JSON.stringify(invGraph)).not.toMatch(RAW_UUID_REGEX);

    await drainStoredDerived(ctx.db);
    const purchaseGraph = await loadEntityProvenanceGraph(
      context(ctx.actor.userId),
      {
        entity: "purchase",
        id: parseShortcodeFor("purchase", purchaseRow.shortcode),
        pageSize: 20,
      },
    );
    const copiesFact = purchaseGraph.facts.find(
      (f) => f.id === "physical-copies",
    );
    expect(copiesFact?.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: "Inferred from the only recorded acquisition",
          entityRef: { entityKind: "inventory", entityId: invRow.shortcode },
        }),
      ]),
    );
    expect(
      purchaseGraph.roles.find((r) => r.role === "physical_owner")?.summary,
    ).toContain("Synthetic Casey");
  });
});
