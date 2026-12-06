import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/shared";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { sourceOrderObservation } from "~/server/db/schema";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
} from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { loadEntityProvenanceGraph } from "~/server/generic/field-explanation/operations/entity-provenance-graph";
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
      price: 499,
    });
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
});
