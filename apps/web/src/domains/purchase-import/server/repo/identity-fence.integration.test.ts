import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { type ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createProvenProduct } from "~/domains/product/server/repo/crud";
import { orderBookingInput } from "~/domains/purchase-money/server/policy/order-booking";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  senderWebsiteVendors,
  senderProofVendor,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  email as emailTable,
  entityExternalId,
  externalSource,
  expense,
  importSourceClaim,
  importSourceProduct,
  inventoryEntry,
  product,
  purchase,
  sourceOrderObservation,
  vendor as vendorTable,
} from "~/server/db/schema";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import {
  createProductFixture,
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { commitPurchaseImport } from "../operations/import-orders";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  prepareMemberImport,
  retainedMailFixture,
  type MemberImportOrder,
} from "../operations/order-import.fixtures";
import {
  learnPurchaseProductExternalId,
  PurchaseProductExternalIdCollisionError,
} from "./external-id-learning";
import { ensureReceiptLineProducts } from "./receipt-product-auto-create";
import {
  learnAcceptedSenders,
  setSenderAttribution,
} from "./sender-attribution";

const checksum = (digit: string) => digit.repeat(64);

// A no-ID original erases a known order id or splits from its reviewed
// Purchase; two identical no-ID orders through Vendor aliases collapse into
// one; an unfamiliar Vendor is created twice; a Product or Vendor removed
// after prepare still receives a Purchase, Expenses, or source bindings.
describe("member prepare and commit identity fences", () => {
  const ctx = withTestDb();

  const candidate = (
    orderId: string | null,
    amount = 10,
    title = "Synthetic annual service",
  ): ExtractedOrderCandidate => ({
    orderId,
    orderedAt: "2026-10-01T12:00:00Z",
    merchant: "Synthetic service merchant",
    currency: "USD",
    printedGrandTotal: amount,
    lines: [{ title, amount, quantity: 1, lineKind: "principal" }],
    payments: [],
    allShipmentsDelivered: true,
  });
  const source = {
    kind: "receipt_photo" as const,
    externalKey: "synthetic:identity-fence",
    checksum: checksum("a"),
  };

  it("converges a fresh no-ID original on the existing Purchase without erasing its order identity", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "ORDER-ONE",
    });
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "no-id-original",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "no-id-original",
          vendorId: vendor.shortcode,
          targetPurchaseId: existing.shortcode,
          source,
          extraction: { status: "ready", candidate: candidate(null) },
        },
      ],
    });
    expect(committed.items[0]?.purchaseId).toBe(existing.shortcode);
    const rows = await getDb(ctx.db).select().from(purchase);
    expect(rows.map(({ orderId }) => orderId)).toEqual(["ORDER-ONE"]);
    expect(await getDb(ctx.db).select().from(product)).toEqual([]);
  });

  it("refuses identical no-ID orders reached through different aliases of the same Vendor", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    await expect(
      prepareMemberImport(ctx.db, ctx.actor, {
        key: "no-id-aliases",
        orders: [
          {
            stableOrderId: "by-id",
            vendorId: vendor.shortcode,
            source,
            extraction: { status: "ready", candidate: candidate(null) },
          },
          {
            stableOrderId: "by-name",
            vendor: { name: vendor.name },
            source,
            extraction: { status: "ready", candidate: candidate(null) },
          },
        ],
      }),
    ).rejects.toThrow(/same Vendor and order id/);
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);
    expect(await getDb(ctx.db).select().from(purchase)).toEqual([]);
    expect(await getDb(ctx.db).select().from(importSourceClaim)).toEqual([]);
  });

  it("creates one unfamiliar Vendor for two distinct orders and no physical service Products", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "unfamiliar-vendor",
      defaultTrade: "other",
      orders: ["ORDER-ONE", "ORDER-TWO"].map((orderId, index) => ({
        stableOrderId: orderId.toLowerCase(),
        vendor: { name: "Synthetic unfamiliar merchant" },
        source,
        extraction: {
          status: "ready" as const,
          candidate: candidate(orderId, 10 + index * 10),
        },
      })),
    });
    expect(new Set(committed.items.map((item) => item.purchaseId)).size).toBe(
      2,
    );
    expect(
      await getDb(ctx.db)
        .select({ id: vendorTable.id })
        .from(vendorTable)
        .where(eq(vendorTable.name, "Synthetic unfamiliar merchant")),
    ).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(product)).toEqual([]);
  });

  async function preparedProductOrder() {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const selected = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic copper instrument" }),
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, selected.entityId));
    const order: MemberImportOrder = {
      stableOrderId: "selected-product",
      vendorId: vendor.shortcode,
      source,
      extraction: {
        status: "ready",
        candidate: candidate(
          "SYNTHETIC-REUSE",
          24,
          "Synthetic copper instrument",
        ),
      },
      resolutions: [
        {
          kind: "existing",
          productId: parseShortcodeFor("product", row!.shortcode),
        },
      ],
    };
    const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "selected-product",
      orders: [order],
      defaultTrade: "other",
    });
    return { vendor, selected, preparation };
  }

  async function expectNothingWritten() {
    expect(await getDb(ctx.db).select().from(purchase)).toEqual([]);
    expect(await getDb(ctx.db).select().from(expense)).toEqual([]);
    expect(await getDb(ctx.db).select().from(importSourceClaim)).toEqual([]);
    expect(await getDb(ctx.db).select().from(importSourceProduct)).toEqual([]);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual([]);
  }

  it("refuses a Product deleted after prepare before committing Purchase, expenses, or source bindings", async () => {
    const { selected, preparation } = await preparedProductOrder();
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, selected.entityId));
    await expect(preparation.commit()).rejects.toThrow(/Product/);
    await expectNothingWritten();
  });

  it("refuses a Vendor deleted after prepare before committing Purchase, expenses, or source bindings", async () => {
    const { vendor, preparation } = await preparedProductOrder();
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ deletedAt: new Date() })
      .where(eq(vendorTable.id, vendor.id));
    await expect(preparation.commit()).rejects.toThrow(/deleted or merged/);
    await expectNothingWritten();
  });

  const storeName = "The Synthetic Hardware Store";

  async function senderVendor() {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Hardware",
      orderEmailSenders: ["orders@hardware.example"],
    });
    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "ORDER-ONE",
    });
    return { party, vendor, existing };
  }

  const orderMail = (
    ledgerPartyId: Parameters<typeof retainedMailFixture>[1]["ledgerPartyId"],
    sender: string,
  ) =>
    retainedMailFixture(ctx.db, {
      ledgerPartyId,
      messageId: `synthetic-${sender.length}`,
      checksum: checksum("c"),
      sender,
    });

  const vendorRows = () =>
    getDb(ctx.db)
      .select({
        id: vendorTable.id,
        name: vendorTable.name,
        aliases: vendorTable.aliases,
      })
      .from(vendorTable)
      // Every case starts from memberImportWorld()'s own unrelated Vendor.
      .where(
        and(
          ne(vendorTable.name, "Synthetic service merchant"),
          isNull(vendorTable.systemKey),
        ),
      );

  it("converges an order Email on the Vendor its exact sender proves and learns the merchant name", async () => {
    const { party, vendor, existing } = await senderVendor();
    const mail = await orderMail(
      party.id,
      `"${storeName}" <Orders@Hardware.example>`,
    );
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "sender-proof",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "sender-proof",
          vendor: { name: storeName },
          source: mailSource(mail),
          extraction: { status: "ready", candidate: candidate("ORDER-ONE") },
        },
      ],
    });
    expect(committed.items[0]?.purchaseId).toBe(existing.shortcode);
    expect(await vendorRows()).toEqual([
      { id: vendor.id, name: vendor.name, aliases: [storeName] },
    ]);
    const [research] = await getDb(ctx.db)
      .select({ notes: vendorTable.notes })
      .from(vendorTable)
      .where(eq(vendorTable.id, vendor.id));
    expect(research?.notes).toContain("orders@hardware.example");
    expect(
      await getDb(ctx.db)
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(eq(auditLog.entityId, vendor.id)),
    ).toEqual(
      expect.arrayContaining([
        { changes: expect.objectContaining({ notes: expect.anything() }) },
      ]),
    );
  });

  it("finds a Vendor by an exact alias apart from letter case", async () => {
    const { vendor, existing } = await senderVendor();
    await getDb(ctx.db)
      .update(vendorTable)
      .set({ aliases: [storeName] })
      .where(eq(vendorTable.id, vendor.id));
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "alias",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "alias",
          vendor: { name: `  ${storeName.toLowerCase()} ` },
          source,
          extraction: { status: "ready", candidate: candidate("ORDER-ONE") },
        },
      ],
    });
    expect(committed.items[0]?.purchaseId).toBe(existing.shortcode);
    expect((await vendorRows()).map(({ id }) => id)).toEqual([vendor.id]);
  });

  it("does not treat another address at a sender's domain as Sender proof", async () => {
    const { party, vendor } = await senderVendor();
    const mail = await orderMail(party.id, "promotions@hardware.example");
    await memberImport(ctx.db, ctx.actor, {
      key: "shared-domain",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "shared-domain",
          vendor: {
            name: "Synthetic Hardware Outlet",
            // The outlet writes from its own site, so the mail proves its buyer.
            website: "https://hardware.example",
            distinctFrom: [
              {
                vendorId: vendor.shortcode,
                url: "https://outlet.example/about",
                quote: "The outlet is a separately owned clearance store.",
              },
            ],
          },
          source: mailSource(mail),
          extraction: { status: "ready", candidate: candidate("ORDER-ONE") },
        },
      ],
    });
    const rows = await vendorRows();
    expect(rows).toHaveLength(2);
    expect(rows.find(({ id }) => id === vendor.id)?.aliases).toEqual([]);
  });

  // Failures: an order named by a short merchant name from an address at an
  // existing Vendor's own website domain creates a duplicate Vendor; a shared
  // storefront or relay domain picks some Vendor hosted there; a near-named
  // new Vendor is created beside an existing one without a reviewed decision.
  describe("Vendor create-or-match", () => {
    const guestServices = () =>
      insertWithShortcode(ctx.db, "vendor", {
        name: "Example Guest Services",
        website: "https://example.test",
      });
    const prepareNamed = (
      key: string,
      mail: Awaited<ReturnType<typeof orderMail>>,
      vendor: MemberImportOrder["vendor"],
    ) =>
      prepareMemberImport(ctx.db, ctx.actor, {
        key,
        orders: [
          {
            stableOrderId: key,
            vendor,
            source: mailSource(mail),
            extraction: { status: "ready", candidate: candidate("ORDER-ONE") },
          },
        ],
      });

    it("reuses the one Vendor whose website domain sent the order", async () => {
      const { party } = await memberImportWorld(ctx.db, ctx.actor);
      const existing = await guestServices();
      const mail = await orderMail(party.id, "Example <guest@example.test>");
      const prepared = await prepareNamed("website-domain", mail, {
        name: "Example",
      });
      expect(prepared.prepared.orders[0]?.vendorCandidates).toEqual([
        expect.objectContaining({
          vendorId: existing.shortcode,
          websiteDomainMatch: true,
        }),
      ]);
      expect(await vendorRows()).toEqual([
        { id: existing.id, name: existing.name, aliases: ["Example"] },
      ]);
    });

    it.each(["paypal.com", "order.online"])(
      "never matches the shared platform %s, even with an exact sender configured",
      async (domain) => {
        const { party } = await memberImportWorld(ctx.db, ctx.actor);
        const platform = await insertWithShortcode(ctx.db, "vendor", {
          name: "Alpha Pottery",
          website: `https://${domain}/stores/alpha`,
          orderEmailSenders: [
            domain === "order.online"
              ? "noreply@order.online"
              : "service@paypal.com",
          ],
        });
        await insertWithShortcode(ctx.db, "vendor", {
          name: "Beta Candles",
          website: "https://beta-candles.myshopify.com",
        });
        const mail = await orderMail(
          party.id,
          domain === "order.online"
            ? "noreply@order.online"
            : "service@paypal.com",
        );
        await prepareNamed("shared-storefront", mail, { name: "Gamma Goods" });
        expect((await vendorRows()).map(({ name }) => name).sort()).toEqual([
          "Alpha Pottery",
          "Beta Candles",
          "Gamma Goods",
        ]);
        expect(
          (await vendorRows()).every(({ aliases }) => aliases.length === 0),
        ).toBe(true);
        // An older sender-proof policy could already have polluted this alias.
        await getDb(ctx.db)
          .update(vendorTable)
          .set({ website: null, aliases: ["Delta Bistro"] })
          .where(eq(vendorTable.id, platform.id));
        await expect(
          prepareNamed("historical-platform-alias", mail, {
            name: "Delta Bistro",
          }),
        ).rejects.toThrow("historical Vendor alias");
      },
    );

    it("learns distinct exact addresses on a shared domain, quarantines conflicts and preserves exclusions and booked money", async () => {
      const { party, vendor: alpha } = await memberImportWorld(
        ctx.db,
        ctx.actor,
      );
      const { output: beta, entityId: betaId } = await createRepoEntity(
        ctx,
        "vendor",
        {
          name: "Synthetic Second Seller",
          website: "https://second-seller.example.test",
        },
      );
      const first = "store+100001@t.shopifyemail.com";
      const second = "store+200002@t.shopifyemail.com";
      const importReceipt = async (
        key: string,
        sender: string | null,
        vendorId: string,
      ) => {
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: party.id,
          messageId: key,
          checksum: checksum("d"),
          sender,
          orderKeys: [key.toUpperCase()],
        });
        if (!sender?.includes("@") || sender.endsWith("@gmail.com")) {
          const [row] = await getDb(ctx.db)
            .select({ id: emailTable.id, checksum: emailTable.checksum })
            .from(emailTable)
            .where(eq(emailTable.orderMailId, mail.id));
          // The member answers the purchaser question for unsigned or forwarded mail.
          await appendDecisionFixtures(ctx.db, ctx.actor, [
            {
              channel: "assignment",
              kind: "set",
              subject: `email:${row!.id}`,
              field: "purchaser",
              value: { partyId: party.id, checksum: row!.checksum },
            },
          ]);
        }
        await memberImport(ctx.db, ctx.actor, {
          key,
          orders: [
            {
              stableOrderId: key,
              vendorId: parseShortcodeFor("vendor", vendorId),
              source: mailSource(mail),
              extraction: { status: "ready", candidate: candidate(key) },
            },
          ],
        });
      };
      await importReceipt("first-store", first, alpha.shortcode);
      await importReceipt("second-store", second, beta.id);
      await importReceipt("missing-sender", null, alpha.shortcode);
      expect(
        (await readSenderAttributions(ctx.db)).every(
          (row) => typeof row.sender === "string",
        ),
      ).toBe(true);
      await importReceipt(
        "malformed-sender",
        "malformed sender",
        alpha.shortcode,
      );
      expect(
        (await readSenderAttributions(ctx.db)).some(
          (row) => row.sender === "malformed sender",
        ),
      ).toBe(false);

      expect((await senderProofVendor(ctx.db, first))?.vendor.id).toBe(
        alpha.id,
      );
      expect((await senderProofVendor(ctx.db, second))?.vendor.id).toBe(betaId);
      // Existing accepted proof can bootstrap a sender from the current page.
      await getDb(ctx.db)
        .update(vendorTable)
        .set({ orderEmailSenders: [], orderEmailSenderPolicies: {} })
        .where(eq(vendorTable.id, betaId));
      const page = await readSenderAttributions(ctx.db, [second]);
      expect(page).toMatchObject([{ state: "unmapped", evidenceCount: 1 }]);
      expect(
        await withTransaction(ctx.db, (tx) =>
          learnAcceptedSenders(tx, ctx.actor, page),
        ),
      ).toEqual([second]);
      expect((await senderProofVendor(ctx.db, second))?.vendor.id).toBe(betaId);
      const paymentSender = "notices@synthetic-issuer.example";
      await importReceipt("synthetic-platform-order", paymentSender, beta.id);
      await withTransaction(ctx.db, async (tx) =>
        learnAcceptedSenders(
          tx,
          ctx.actor,
          await readSenderAttributions(tx, [paymentSender]),
        ),
      );
      expect((await senderProofVendor(ctx.db, paymentSender))?.vendor.id).toBe(
        betaId,
      );
      expect(await senderWebsiteVendors(ctx.db, paymentSender)).toEqual([]);
      const shared = [
        "noreply@toasttab.com",
        "orders@order.online",
        "receipts@messaging.squareup.com",
        "synthetic.forwarder@gmail.com",
        "synthetic.forwarder+orders@gmail.com",
      ];
      for (const [index, sender] of shared.entries())
        await importReceipt(`shared-${index}`, sender, beta.id);
      const unlearned = await readSenderAttributions(ctx.db, shared);
      expect(unlearned).toHaveLength(shared.length);
      for (const row of unlearned)
        expect(row).toMatchObject({
          state: "unmapped",
          vendors: [],
          evidenceCount: 1,
        });
      expect(
        await withTransaction(ctx.db, (tx) =>
          learnAcceptedSenders(tx, ctx.actor, unlearned),
        ),
      ).toEqual([]);
      // A member still can add one, and keeps it.
      const [added] = shared;
      await withTransaction(ctx.db, (tx) =>
        setSenderAttribution(
          tx,
          { sender: added!, vendorId: beta.id, expectedVendorIds: [] },
          ctx.actor,
        ),
      );
      expect((await senderProofVendor(ctx.db, added!))?.vendor.id).toBe(betaId);
      const issuer = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Payment Issuer",
        website: "https://synthetic-issuer.example",
      });
      expect(await senderWebsiteVendors(ctx.db, paymentSender)).toMatchObject([
        { id: issuer.id },
      ]);
      await importReceipt("contradictory-seller", first, beta.id);
      expect(await senderProofVendor(ctx.db, first)).toBeNull();
      expect((await readSenderAttributions(ctx.db, [first]))[0]).toMatchObject({
        state: "disputed",
        evidenceCount: 2,
      });
      const before = {
        purchases: await getDb(ctx.db)
          .select()
          .from(purchase)
          .orderBy(purchase.id),
        expenses: await getDb(ctx.db)
          .select()
          .from(expense)
          .orderBy(expense.id),
      };
      await withTransaction(ctx.db, (tx) =>
        setSenderAttribution(
          tx,
          { sender: second, vendorId: null, expectedVendorIds: [beta.id] },
          ctx.actor,
        ),
      );
      const conflicted = await readSenderAttributions(ctx.db, [first, second]);
      expect(conflicted.map(({ state }) => state)).toEqual([
        "disputed",
        "excluded",
      ]);
      await withDatabaseOperationMetrics(async (metrics) => {
        expect(await learnAcceptedSenders(ctx.db, ctx.actor, [])).toEqual([]);
        expect(
          await learnAcceptedSenders(ctx.db, ctx.actor, conflicted),
        ).toEqual([]);
        expect(metrics.queryCount).toBe(0);
      });
      await withTransaction(ctx.db, (tx) =>
        learnAcceptedSenders(tx, ctx.actor),
      );
      expect((await readSenderAttributions(ctx.db, [second]))[0]?.state).toBe(
        "excluded",
      );
      expect(await senderProofVendor(ctx.db, second)).toBeNull();
      expect(
        await getDb(ctx.db).select().from(purchase).orderBy(purchase.id),
      ).toEqual(before.purchases);
      expect(
        await getDb(ctx.db).select().from(expense).orderBy(expense.id),
      ).toEqual(before.expenses);
      expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual([]);
      await withTransaction(ctx.db, (tx) =>
        setSenderAttribution(
          tx,
          { sender: second, vendorId: beta.id, expectedVendorIds: [] },
          ctx.actor,
        ),
      );
      expect((await senderProofVendor(ctx.db, second))?.vendor.id).toBe(betaId);
      const competing = await Promise.allSettled(
        [alpha.shortcode, beta.id].map((vendorId) =>
          withTransaction(ctx.db, (tx) =>
            setSenderAttribution(
              tx,
              {
                sender: "receipts@synthetic-race.example",
                vendorId: parseShortcodeFor("vendor", vendorId),
                expectedVendorIds: [],
              },
              ctx.actor,
            ),
          ),
        ),
      );
      expect(competing.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(
        (
          await readSenderAttributions(ctx.db, [
            "receipts@synthetic-race.example",
          ])
        )[0]?.vendors,
      ).toHaveLength(1);
      await expect(
        withTransaction(ctx.db, (tx) =>
          setSenderAttribution(
            tx,
            {
              sender: second,
              vendorId: alpha.shortcode,
              expectedVendorIds: [],
            },
            ctx.actor,
          ),
        ),
      ).rejects.toThrow("changed");
    });

    it("detects a conflicting vendor beyond the 20-row evidence preview and preserves distinct evidenceCount", async () => {
      const { party, vendor: alpha } = await memberImportWorld(
        ctx.db,
        ctx.actor,
      );
      const { output: beta, entityId: betaId } = await createRepoEntity(
        ctx,
        "vendor",
        {
          name: "Synthetic Overflow Conflict Seller",
          website: "https://overflow-conflict.example.test",
        },
      );
      const sender = "orders@high-volume.example";
      const q = getDb(ctx.db);
      const mails: Array<{
        id: typeof emailTable.$inferSelect.id;
        shortcode: string;
        checksum: string;
      }> = [];
      for (let index = 0; index < 21; index++) {
        const retained = await retainedMailFixture(ctx.db, {
          ledgerPartyId: party.id,
          messageId: `high-volume-${index}`,
          checksum: checksum("e"),
          sender: `"High Volume" <${sender.toUpperCase()}>`,
        });
        const [emailRow] = await q
          .select({
            id: emailTable.id,
            shortcode: emailTable.shortcode,
            checksum: emailTable.checksum,
          })
          .from(emailTable)
          .where(eq(emailTable.orderMailId, retained.id));
        mails.push({
          id: emailRow!.id,
          shortcode: emailRow!.shortcode,
          checksum: emailRow!.checksum,
        });
      }
      // Sort by email.shortcode ascending so index 20 is guaranteed to fall
      // after the 20-row preview ordered by (emailId, purchaseId, ...).
      mails.sort((left, right) =>
        left.shortcode < right.shortcode
          ? -1
          : left.shortcode > right.shortcode
            ? 1
            : 0,
      );

      let conflictPurchaseId: typeof purchase.$inferSelect.id | null = null;
      let firstAlphaPurchaseId: typeof purchase.$inferSelect.id | null = null;
      for (let index = 0; index < mails.length; index++) {
        const mail = mails[index]!;
        const isConflict = index === 20;
        const sellerId = isConflict ? betaId : alpha.id;
        const created = await insertWithShortcode(ctx.db, "purchase", {
          vendorId: sellerId,
          orderId: `HV-ORDER-${index}`,
          purchaserOverrideId: party.id,
        });
        if (index === 0) firstAlphaPurchaseId = created.id;
        if (isConflict) conflictPurchaseId = created.id;
        await q.insert(sourceOrderObservation).values({
          ledgerPartyId: party.id,
          emailId: mail.id,
          purchaseId: created.id,
          vendorId: sellerId,
          orderKey: `hv-order-${index}`,
          sourceKind: "email",
          sourceExternalKey: `hv-mail-${index}`,
          checksum: mail.checksum,
          contentFingerprint: checksum("f"),
          productBindings: [],
          extraction: {
            status: "ready",
            candidate: candidate(`HV-ORDER-${index}`),
          },
        });
      }
      // A second observation for the same (email, purchase) must not inflate
      // the distinct 5-column evidenceCount.
      await q.insert(sourceOrderObservation).values({
        ledgerPartyId: party.id,
        emailId: mails[0]!.id,
        purchaseId: firstAlphaPurchaseId!,
        vendorId: alpha.id,
        orderKey: "hv-order-0-duplicate",
        sourceKind: "email",
        sourceExternalKey: "hv-mail-0-dup",
        checksum: mails[0]!.checksum,
        contentFingerprint: checksum("1"),
        productBindings: [],
        extraction: {
          status: "ready",
          candidate: candidate("HV-ORDER-0"),
        },
      });

      const scopedShared = await readSenderAttributions(ctx.db, [sender]);
      const unscopedShared = (await readSenderAttributions(ctx.db)).find(
        (row) => row.sender === sender,
      );
      for (const attribution of [scopedShared[0], unscopedShared]) {
        expect(attribution).toMatchObject({
          sender,
          state: "shared",
          vendorId: null,
          evidenceCount: 21,
        });
        expect(attribution?.evidence).toHaveLength(20);
        // Confirm the conflicting vendor fell strictly outside the preview.
        expect(
          attribution?.evidence.every(
            (item) => item.vendorId === alpha.shortcode,
          ),
        ).toBe(true);
        expect(
          attribution?.evidence.some((item) => item.vendorId === beta.id),
        ).toBe(false);
      }
      expect(
        await withTransaction(ctx.db, (tx) =>
          learnAcceptedSenders(tx, ctx.actor, scopedShared),
        ),
      ).toEqual([]);

      // Assigning alpha as owner must still report disputed despite alpha
      // occupying all 20 preview rows, including under SERIALIZABLE isolation.
      await q
        .update(vendorTable)
        .set({
          orderEmailSenders: [sender],
          orderEmailSenderPolicies: { [sender]: "confirmed" },
        })
        .where(eq(vendorTable.id, alpha.id));
      const [serializableDisputed] = await withTransaction(
        ctx.db,
        async (tx) => {
          await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL SERIALIZABLE`);
          return readSenderAttributions(tx, [sender]);
        },
      );
      const unscopedDisputed = (await readSenderAttributions(ctx.db)).find(
        (row) => row.sender === sender,
      );
      for (const attribution of [serializableDisputed, unscopedDisputed]) {
        expect(attribution).toMatchObject({
          sender,
          state: "disputed",
          origin: "member",
          vendorId: null,
          evidenceCount: 21,
        });
        expect(attribution?.evidence).toHaveLength(20);
        expect(
          attribution?.evidence.every(
            (item) => item.vendorId === alpha.shortcode,
          ),
        ).toBe(true);
      }

      // Soft-deleting the 21st conflicting purchase resolves the dispute.
      await q
        .update(purchase)
        .set({ deletedAt: new Date() })
        .where(eq(purchase.id, conflictPurchaseId!));
      const [resolved] = await readSenderAttributions(ctx.db, [sender]);
      expect(resolved).toMatchObject({
        sender,
        state: "verified",
        origin: "member",
        vendorId: alpha.shortcode,
        evidenceCount: 20,
      });
      expect(resolved?.evidence).toHaveLength(20);
    });

    it("refuses a new Vendor beside a similar name until it is marked distinct", async () => {
      const { party } = await memberImportWorld(ctx.db, ctx.actor);
      const existing = await guestServices();
      const mail = await orderMail(party.id, "desk@other-host.example");
      await expect(
        prepareNamed("similar-name", mail, { name: "Example" }),
      ).rejects.toThrow(new RegExp(`${existing.shortcode}.*distinctFrom`));
      expect(await vendorRows()).toHaveLength(1);

      await prepareNamed("similar-name-distinct", mail, {
        name: "Example",
        distinctFrom: [
          {
            vendorId: existing.shortcode,
            url: "https://other-host.example/about",
            quote: "Example is an independent bakery, not a guest service.",
          },
        ],
      });
      const created = (await vendorRows()).find(
        ({ name }) => name === "Example",
      );
      expect(created).toBeDefined();
      const [research] = await getDb(ctx.db)
        .select({ notes: vendorTable.notes })
        .from(vendorTable)
        .where(eq(vendorTable.id, created!.id));
      expect(research?.notes).toContain("https://other-host.example/about");
      expect(research?.notes).toContain(
        "Example is an independent bakery, not a guest service.",
      );
    });
  });

  it("refuses to learn a merchant name another Vendor already answers to", async () => {
    const { party, vendor } = await senderVendor();
    const other = await insertWithShortcode(ctx.db, "vendor", {
      name: storeName,
    });
    const mail = await orderMail(party.id, "orders@hardware.example");
    await expect(
      prepareMemberImport(ctx.db, ctx.actor, {
        key: "sender-name-conflict",
        orders: [
          {
            stableOrderId: "sender-name-conflict",
            vendor: { name: storeName },
            source: mailSource(mail),
            extraction: { status: "ready", candidate: candidate("ORDER-ONE") },
          },
        ],
      }),
    ).rejects.toThrow(new RegExp(other.shortcode));
    expect(
      (await vendorRows()).find(({ id }) => id === vendor.id)?.aliases,
    ).toEqual([]);
  });

  it("refuses a merchant name that is an alias of two Vendors", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    for (const name of ["Synthetic Hardware East", "Synthetic Hardware West"])
      await insertWithShortcode(ctx.db, "vendor", {
        name,
        aliases: [storeName],
      });
    await expect(
      prepareMemberImport(ctx.db, ctx.actor, {
        key: "ambiguous-alias",
        orders: [
          {
            stableOrderId: "ambiguous-alias",
            vendor: { name: storeName },
            source,
            extraction: { status: "ready", candidate: candidate("ORDER-ONE") },
          },
        ],
      }),
    ).rejects.toThrow(/VEN-.*VEN-/);
  });

  async function existingProduct(input: {
    name: string;
    brandId: Awaited<ReturnType<typeof findOrCreateVendor>> | null;
    aliases?: string[];
    size?: string;
    model?: string;
  }) {
    const created = await createProductIdentityFixture(
      ctx.db,
      makeProductInput(input),
      ctx.actor,
    );
    const [row] = await getDb(ctx.db)
      .select({ id: product.id, shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, created.entityId));
    if (!row) throw new Error("Product fixture was not created");
    return row;
  }

  const productOrder = (
    vendorId: MemberImportOrder["vendorId"],
    line: Pick<
      ExtractedOrderCandidate["lines"][number],
      "title" | "sku" | "size" | "costType"
    >,
    resolution: NonNullable<MemberImportOrder["resolutions"]>[number],
  ): MemberImportOrder => ({
    stableOrderId: "new-product",
    vendorId,
    source,
    extraction: {
      status: "ready",
      candidate: {
        ...candidate("SYNTHETIC-NEW", 24),
        lines: [{ ...line, amount: 24, quantity: 1, lineKind: "principal" }],
      },
    },
    resolutions: [resolution],
  });

  const liveProductIds = async () =>
    (await getDb(ctx.db).select({ id: product.id }).from(product))
      .map(({ id }) => id)
      .sort();

  it.each([
    { matched: "name", title: "  synthetic COPPER instrument " },
    { matched: "alias", title: "Synthetic brass gauge" },
  ])(
    "refuses an explicit new Product that would fork an exact $matched identity",
    async ({ title }) => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const existing = await existingProduct({
        name: "Synthetic copper instrument",
        brandId: await findOrCreateVendor(ctx.db, "Synthetic works"),
        aliases: ["Synthetic brass gauge"],
      });
      const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
        key: "exact-name-fork",
        defaultTrade: "other",
        orders: [productOrder(vendor.shortcode, { title }, { kind: "new" })],
      });
      expect(
        preparation.prepared.orders[0]?.lines[0]?.candidates[0],
      ).toMatchObject({ productId: existing.shortcode, exactNameMatch: true });
      await expect(preparation.commit()).rejects.toThrow(
        new RegExp(existing.shortcode),
      );
      await expectNothingWritten();
      expect(await liveProductIds()).toEqual([existing.id]);
    },
  );

  // A photo title and catalog title can differ while describing the same variant.
  it("requires review of a strong live descriptive candidate before creating a Product", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const existing = await existingProduct({
      name: "Synthetic Works linen camp shirt — Green, M",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic Works"),
    });
    const line = {
      title: "Synthetic Works embroidered linen camp shirt — Light green, M",
    };
    const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "descriptive-fork",
      defaultTrade: "other",
      orders: [productOrder(vendor.shortcode, line, { kind: "new" })],
    });
    expect(preparation.prepared.orders[0]?.lines[0]?.candidates).toContainEqual(
      expect.objectContaining({
        productId: existing.shortcode,
        matchReason: expect.stringContaining("Review"),
      }),
    );
    await expect(preparation.commit()).rejects.toThrow(/distinctFrom/);
    await expectNothingWritten();
    expect(await liveProductIds()).toEqual([existing.id]);
    const reviewed = await memberImport(ctx.db, ctx.actor, {
      key: "descriptive-distinct",
      defaultTrade: "other",
      orders: [
        productOrder(vendor.shortcode, line, {
          kind: "new",
          distinctFrom: [
            {
              productId: parseShortcodeFor("product", existing.shortcode),
              url: "https://example.com/shirt",
              quote:
                "The ordered shirt has embroidery; the existing shirt is plain.",
            },
          ],
        }),
      ],
    });
    expect(reviewed.committed.items[0]?.outcome).toBe("created");
    expect(await liveProductIds()).toHaveLength(2);
  });

  // A new size waits for a member as if it were a duplicate, or a
  // line that never states its size forks the Product it describes.
  describe("package size", () => {
    type Existing = Omit<Parameters<typeof existingProduct>[0], "brandId"> & {
      brand?: string;
    };
    const acme = async ({ brand = "Acme", ...existing }: Existing) =>
      existingProduct({
        ...existing,
        brandId: await findOrCreateVendor(ctx.db, brand),
      });
    const prepareLine = async (line: { title: string; size?: string }) => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      return prepareMemberImport(ctx.db, ctx.actor, {
        key: "package",
        defaultTrade: "other",
        orders: [
          productOrder(
            vendor.shortcode,
            { ...line, sku: "SYN-PACKAGE", costType: "materials" },
            { kind: "new" },
          ),
        ],
      });
    };

    it.each<{
      difference: string;
      existing: Existing;
      line: { title: string; size?: string };
    }>([
      {
        difference: "size in both titles",
        existing: { name: "Acme Citric Acid 15 lb" },
        line: { title: "Acme Citric Acid 5 lb" },
      },
      {
        difference: "size in the line's own field and the Product's own field",
        existing: { name: "Acme Citric Acid Powder", size: "15 lb" },
        line: { title: "Acme Citric Acid Fine Powder", size: "5 lb" },
      },
      {
        difference: "size beside a shared style number",
        existing: { name: "Acme CA100 Citric Acid 15 lb", model: "CA100" },
        line: { title: "Acme CA100 Citric Acid 5 lb" },
      },
      {
        difference: "weight, 8 or 16 oz",
        existing: { name: "Acme Oat Bars 8 oz" },
        line: { title: "Acme Oat Bars 16 oz" },
      },
      {
        difference: "weight, 5.3 or 24 oz",
        existing: { name: "Acme Oat Pudding 5.3 oz" },
        line: { title: "Acme Oat Pudding 24 oz" },
      },
      {
        difference: "weight, 2 or 5 lb",
        existing: { name: "Acme Rolled Barley Flakes 2 lb" },
        line: { title: "Acme Rolled Barley Flakes 5 lb" },
      },
      {
        difference: "count, 12 or 18",
        existing: { name: "Acme Beeswax Tea Candles 12 ct" },
        line: { title: "Acme Beeswax Tea Candles 18 CT" },
      },
      {
        difference: "count of one size, 32 or 64",
        existing: { name: "Acme Yard Sacks 30 Gal (32-Count)" },
        line: { title: "Acme Yard Sacks 30 Gal (64-Count)" },
      },
    ])(
      "creates a Product without review for a different $difference",
      async ({ existing, line }) => {
        const held = await acme(existing);
        const { prepared, commitInput } = await prepareLine(line);
        expect(prepared.orders[0]?.lines[0]).toMatchObject({
          requiresProductResolution: false,
          candidates: [],
        });
        const committed = await commitPurchaseImport(
          ctx.db,
          { ...commitInput, resolutions: [] },
          ctx.actor,
        );
        expect(committed.items[0]?.outcome).toBe("created");
        expect(await liveProductIds()).toHaveLength(2);
        expect(await liveProductIds()).toContain(held.id);
      },
    );

    it.each<{
      reason: string;
      existing: Existing;
      line: { title: string; size?: string };
    }>([
      {
        reason: "the line states no size",
        existing: { name: "Acme Citric Acid 15 lb" },
        line: { title: "Acme Citric Acid Powder" },
      },
      {
        reason: "the Product states no size",
        existing: { name: "Acme Citric Acid Powder" },
        line: { title: "Acme Citric Acid 5 lb" },
      },
      {
        reason: "the sizes are equal in other units",
        existing: { name: "Acme Citric Acid 5 lb" },
        line: { title: "Acme Citric Acid Powder 80 oz" },
      },
      {
        reason: "an alias states the line's size",
        existing: {
          name: "Acme Citric Acid 15 lb",
          aliases: ["Acme Citric Acid Powder 5 lb"],
        },
        line: { title: "Acme Citric Acid 5 lb" },
      },
      {
        reason: "the name is exact though the size fields differ",
        existing: { name: "Acme Citric Acid", size: "15 lb" },
        line: { title: "Acme Citric Acid", size: "5 lb" },
      },
      {
        reason: "an alias is exact though the name states another size",
        existing: {
          name: "Acme Citric Acid 15 lb",
          aliases: ["Acme Citric Acid 5 lb"],
        },
        line: { title: "Acme Citric Acid 5 lb" },
      },
      {
        reason: "a multipack states one unit",
        existing: { name: "Acme Oat Bars, 12 oz" },
        line: { title: "Acme Oat Bars 6-2 oz" },
      },
      {
        reason: "one side weighs the pair and the other each",
        existing: { name: "Acme Pepper Spread 10.8 oz/2pk" },
        line: { title: "Acme Pepper Spread 5.4 oz/2pk" },
      },
      {
        reason: "the weights multiply to one total",
        existing: { name: "Acme Fruit Leathers (0.5 oz, 5-Pack)" },
        line: { title: "Acme Fruit Leathers 2.5 oz" },
      },
      {
        reason: "the contents equal the count",
        existing: { name: "Acme Paper Napkins (200 Count)" },
        line: { title: "Acme Paper Napkins 1 Pack, 200 Sheets" },
      },
      {
        reason: "the count sits in a pack of one",
        existing: { name: "Acme Paper Towels (8 Pack)" },
        line: { title: "Acme Paper Towels 8 Count (Pack of 1)" },
      },
      {
        reason: "the packs multiply to the count",
        existing: { name: "Acme Paper Towels (8 Pack)" },
        line: { title: "Acme Paper Towels 4 Packs of 2 = 8 Rolls" },
      },
      {
        reason: "the count is a stated total",
        existing: { name: "Acme Cork Coasters 24 ct" },
        line: { title: "Acme Cork Coasters 24 Total (2 Packs of 12)" },
      },
      {
        reason: "the weights are 5 and 5.3 oz",
        existing: { name: "Acme Pepper Spread 5 oz" },
        line: { title: "Acme Pepper Spread 5.3 oz" },
      },
      {
        reason: "the weights are 10.1 and 11 oz",
        existing: { name: "Acme Pretzel Twists 10.1 oz" },
        line: { title: "Acme Pretzel Twists 11 oz" },
      },
      {
        reason: "the weights are 13 and 14 oz",
        existing: { name: "Acme Black Beans 14 oz" },
        line: { title: "Acme Black Beans 13 oz" },
      },
      {
        reason: "the weights are 8 and 8.68 oz",
        existing: { name: "Acme Rice Crackers 8.68 oz" },
        line: { title: "Acme Rice Crackers 8 oz" },
      },
      {
        reason: "one side writes the size as a fraction",
        existing: { name: "Acme Water Jug 1.5 gal" },
        line: { title: "Acme Water Jug 1-1/2 Gal" },
      },
      {
        reason: "the line's only weight is a nutrition claim",
        existing: { name: "Acme Lentil Crackers 12 oz" },
        line: { title: "Acme Lentil Crackers 11g of Protein" },
      },
      {
        reason: "a part number precedes CT",
        existing: { name: "Acme Lamp Wicks 730519 CT" },
        line: { title: "Acme Lamp Wicks 5-pack" },
      },
      {
        reason: "only the flavor differs",
        existing: { name: "Acme Protein Powder Vanilla" },
        line: { title: "Acme Protein Powder Chocolate" },
      },
    ])(
      "still refuses a new Product when $reason",
      async ({ existing, line }) => {
        const held = await acme(existing);
        const preparation = await prepareLine(line);
        expect(preparation.prepared.orders[0]?.lines[0]).toMatchObject({
          requiresProductResolution: true,
          candidates: [expect.objectContaining({ productId: held.shortcode })],
        });
        await expect(preparation.commit()).rejects.toThrow(
          new RegExp(held.shortcode),
        );
        await expectNothingWritten();
        expect(await liveProductIds()).toEqual([held.id]);
      },
    );

    it("creates only the different size from a structured receipt", async () => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      await acme({ name: "Acme Citric Acid Powder", size: "15 lb" });
      const receipt = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: "SYNTHETIC-RECEIPT",
      });
      const [target] = await getDb(ctx.db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.shortcode, receipt.shortcode));
      const booking = orderBookingInput(
        fromPartial<Parameters<typeof orderBookingInput>[0]>({
          sourceKind: "vendor_export",
          productBindings: [],
          extraction: {
            status: "ready",
            candidate: {
              ...candidate("SYNTHETIC-RECEIPT", 20),
              lines: [
                { size: "5 lb", sku: "SYN-5" },
                { size: "15 lb", sku: "SYN-15" },
                { sku: "SYN-NONE" },
              ].map((fields, index) => ({
                ...fields,
                title: `Acme Citric Acid Powder lot ${"ABC"[index]}`,
                amount: index === 0 ? 10 : 5,
                quantity: 1,
                lineKind: "principal" as const,
              })),
            },
          },
        }),
        { purchaseDate: null, receivedAt: null },
      );
      const created = await withTransaction(ctx.db, (tx) =>
        ensureReceiptLineProducts(databaseForTransaction(tx), {
          purchaseId: target!.id,
          vendorId: vendor.id,
          booking,
          existingMatches: new Map(),
          blockedLineIndexes: new Set(),
          actor: ctx.actor,
        }),
      );
      expect([...created.keys()]).toEqual([0]);
    });

    it("lets a photo create a different size but not an unstated one", async () => {
      const held = await acme({ name: "Acme Citric Acid 15 lb" });
      const fromPhoto = (size: string | null) =>
        withTransaction(ctx.db, (tx) =>
          createProvenProduct(
            tx,
            { name: "Acme Citric Acid Powder", size },
            { kind: "photo" },
            ctx.actor,
          ),
        );
      await expect(fromPhoto(null)).rejects.toMatchObject({
        existingProductIds: [held.shortcode],
      });
      expect((await fromPhoto("5 lb")).size).toBe("5 lb");
    });
  });

  async function identifierOwner() {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const owner = await existingProduct({
      name: "Synthetic steel fitting",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic works"),
    });
    await withTransaction(ctx.db, async (tx) => {
      await tx.insert(externalSource).values({
        slug: "synthetic-merchant",
        label: "Synthetic merchant catalog",
        vendorId: vendor.id,
        issuer: true,
      });
      await tx.insert(entityExternalId).values({
        entityId: owner.id,
        entityKind: "product" as const,
        source: "synthetic-merchant",
        kind: "retailer_sku",
        externalId: "SYN-1001",
        isPrimary: true,
      });
    });
    return { vendor, owner };
  }

  it("refuses an explicit new Product whose line identifier another Product owns, even when marked distinct", async () => {
    const { vendor, owner } = await identifierOwner();
    const line = { title: "Synthetic fitting, relisted", sku: "SYN-1001" };
    const resolutions: Array<
      [string, NonNullable<MemberImportOrder["resolutions"]>[number]]
    > = [
      ["identifier-fork", { kind: "new" }],
      [
        "identifier-fork-distinct",
        {
          kind: "new" as const,
          distinctFrom: [
            {
              productId: parseShortcodeFor("product", owner.shortcode),
              url: "https://example.com/listing/fitting",
              quote: "Relisted under a new title.",
            },
          ],
        },
      ],
    ];
    for (const [key, resolution] of resolutions) {
      const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
        key,
        defaultTrade: "other",
        orders: [productOrder(vendor.shortcode, line, resolution)],
      });
      await expect(preparation.commit()).rejects.toThrow(
        new RegExp(`${owner.shortcode}.*SYN-1001|SYN-1001.*${owner.shortcode}`),
      );
      await expectNothingWritten();
      expect(await liveProductIds()).toEqual([owner.id]);
    }
  });

  it("refuses an explicit new Product whose SKU is a barcode another Product owns", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const owner = await existingProduct({
      name: "Synthetic labeled fitting",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic works"),
    });
    await withTransaction(ctx.db, async (tx) => {
      await ensureExternalSources(tx, ["gtin"]);
      await tx.insert(entityExternalId).values({
        entityId: owner.id,
        entityKind: "product" as const,
        source: "gtin",
        kind: "gtin_14",
        externalId: "00012345678905",
        isPrimary: true,
      });
    });
    const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "barcode-fork",
      defaultTrade: "other",
      orders: [
        productOrder(
          vendor.shortcode,
          { title: "Fitting from a receipt", sku: "012345678905" },
          { kind: "new" },
        ),
      ],
    });
    expect(
      preparation.prepared.orders[0]?.lines[0]?.candidates[0],
    ).toMatchObject({ productId: owner.shortcode, exactIdentifierMatch: true });
    await expect(preparation.commit()).rejects.toThrow(
      new RegExp(owner.shortcode),
    );
    await expectNothingWritten();
  });

  it.each([false, true])(
    "deduplicates new lines only when the identity agrees (distinct size: %s)",
    async (distinctSize) => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const order = productOrder(
        vendor.shortcode,
        { title: "Synthetic hose clamp" },
        { kind: "new" },
      );
      const [line] = order.extraction.candidate!.lines;
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key: "same-title",
        defaultTrade: "other",
        orders: [
          {
            ...order,
            extraction: {
              status: "ready",
              candidate: {
                ...order.extraction.candidate!,
                printedGrandTotal: 48,
                lines: distinctSize
                  ? [
                      { ...line!, size: "S", sku: "SYNTHETIC-S" },
                      { ...line!, size: "L", sku: "SYNTHETIC-L" },
                    ]
                  : [line!, line!],
              },
            },
            resolutions: [{ kind: "new" }, { kind: "new" }],
          },
        ],
      });
      expect(committed.items[0]?.purchaseId).toBeTruthy();
      expect(await liveProductIds()).toHaveLength(distinctSize ? 2 : 1);
    },
  );

  it("creates a Product beside an exact name match only with a sourced distinct-from decision", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const existing = await existingProduct({
      name: "Synthetic copper instrument",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic works"),
    });
    const quote = "Sold as a two-pack; the single unit is a separate listing.";
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "distinct-from",
      defaultTrade: "other",
      orders: [
        productOrder(
          vendor.shortcode,
          { title: "Synthetic Copper Instrument" },
          {
            kind: "new",
            distinctFrom: [
              {
                productId: parseShortcodeFor("product", existing.shortcode),
                url: "https://example.com/listing/two-pack",
                quote,
              },
            ],
          },
        ),
      ],
    });
    expect(committed.items[0]?.purchaseId).toBeTruthy();
    const created = (await liveProductIds()).filter((id) => id !== existing.id);
    expect(created).toHaveLength(1);
    const [research] = await getDb(ctx.db)
      .select({ notes: product.notes })
      .from(product)
      .where(eq(product.id, created[0]!));
    expect(research?.notes).toContain("https://example.com/listing/two-pack");
    expect(research?.notes).toContain(quote);
    expect(
      await getDb(ctx.db)
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(eq(auditLog.entityId, created[0]!)),
    ).toEqual(
      expect.arrayContaining([
        { changes: expect.objectContaining({ notes: expect.anything() }) },
      ]),
    );
  });

  it("refuses a distinct Product that would reuse the identical name instead of failing on the name index", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const existing = await existingProduct({
      name: "Synthetic copper instrument",
      brandId: null,
    });
    const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "identical-name",
      defaultTrade: "other",
      orders: [
        productOrder(
          vendor.shortcode,
          { title: "Synthetic copper instrument" },
          {
            kind: "new",
            distinctFrom: [
              {
                productId: parseShortcodeFor("product", existing.shortcode),
                url: "https://example.com/listing/variant",
                quote: "A different variant sold under the same title.",
              },
            ],
          },
        ),
      ],
    });
    await expect(preparation.commit()).rejects.toThrow(
      new RegExp(`identical name.*${existing.shortcode}`),
    );
    await expectNothingWritten();
  });
});

describe("purchase import learned product identifiers", () => {
  const ctx = withTestDb();

  it("keeps one primary and learns later retailer identifiers as secondaries", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Example imported product" }),
      ctx.actor,
    );

    await withTransaction(ctx.db, async (tx) => {
      await learnPurchaseProductExternalId(tx, {
        productId: product.entityId,
        source: "example-vendor",
        kind: "retailer_sku",
        externalId: "SKU-ONE",
      });
      await learnPurchaseProductExternalId(tx, {
        productId: product.entityId,
        source: "example-vendor",
        kind: "retailer_sku",
        externalId: "SKU-TWO",
      });
    });

    const rows = await getDb(ctx.db)
      .select({
        externalId: entityExternalId.externalId,
        isPrimary: entityExternalId.isPrimary,
      })
      .from(entityExternalId)
      .where(
        and(
          eq(entityExternalId.entityId, product.entityId),
          eq(entityExternalId.source, "example-vendor"),
          eq(entityExternalId.kind, "retailer_sku"),
          notDeleted(entityExternalId),
        ),
      )
      .orderBy(entityExternalId.externalId);

    expect(rows).toEqual([
      { externalId: "SKU-ONE", isPrimary: true },
      { externalId: "SKU-TWO", isPrimary: false },
    ]);
  });

  it("replays an exact identifier and refuses a different product owner", async () => {
    const first = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "First product" }),
      ctx.actor,
    );
    const second = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Second product" }),
      ctx.actor,
    );

    await withTransaction(ctx.db, (tx) =>
      learnPurchaseProductExternalId(tx, {
        productId: first.entityId,
        source: "example-vendor",
        kind: "retailer_sku",
        externalId: "SHARED-SKU",
      }),
    );

    await expect(
      withTransaction(ctx.db, (tx) =>
        learnPurchaseProductExternalId(tx, {
          productId: first.entityId,
          source: "example-vendor",
          kind: "retailer_sku",
          externalId: "SHARED-SKU",
        }),
      ),
    ).resolves.toBeDefined();

    await expect(
      withTransaction(ctx.db, (tx) =>
        learnPurchaseProductExternalId(tx, {
          productId: second.entityId,
          source: "example-vendor",
          kind: "retailer_sku",
          externalId: "SHARED-SKU",
        }),
      ),
    ).rejects.toBeInstanceOf(PurchaseProductExternalIdCollisionError);
  });
});
