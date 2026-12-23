import {
  knownIndexHash,
  knownOrderAccountSentinelKey,
  knownOrderIndexKey,
  normalizeKnownUrl,
} from "@cubby/schemas/values/browser-domains";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { externalSource } from "~/server/db/external-identifier-tables";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, vendorAccount } from "~/server/db/schema";

import { buildKnownIndex, knownIndexVersion } from "./known-index";

// Every member, Vendor, order number, and URL here is synthetic.
describe("buildKnownIndex", () => {
  const ctx = withTestDb();

  it("includes normalized member-scoped order hashes and excludes deleted or foreign orders", async () => {
    const { db, actor } = ctx;
    const memberParty = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic primary member",
    });
    const otherParty = await insert(db, "ledgerParty", {
      kind: "member",
      name: "Synthetic other member",
    });
    const shop = await insert(db, "vendor", {
      name: "Synthetic shop",
      browserDomains: ["shop.example"],
    });
    const closedShop = await insert(db, "vendor", {
      name: "Synthetic closed shop",
      browserDomains: ["closed.example"],
    });
    const memberAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: memberParty.id,
      vendorId: shop.id,
    });
    const deletedAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: memberParty.id,
      vendorId: closedShop.id,
    });
    const otherAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: otherParty.id,
      vendorId: shop.id,
    });

    await insert(db, "purchase", {
      displayLabel: "Live labeled order",
      date: "2026-12-01",
      vendorId: shop.id,
      vendorAccountId: memberAccount.id,
      orderId: "Order ID: #syn-1001-2",
    });
    await insert(db, "purchase", {
      displayLabel: "Live plain order",
      date: "2026-12-02",
      vendorId: shop.id,
      vendorAccountId: memberAccount.id,
      orderId: "#syn-2002",
    });
    const deletedPurchase = await insert(db, "purchase", {
      displayLabel: "Deleted order",
      date: "2026-12-03",
      vendorId: shop.id,
      vendorAccountId: memberAccount.id,
      orderId: "SYN-DELETED-1",
    });
    await repositoryQueries(db)
      .update(purchase)
      .set({ deletedAt: new Date("2026-12-04T00:00:00Z") })
      .where(eq(purchase.id, deletedPurchase.id));

    await insert(db, "purchase", {
      displayLabel: "Deleted account order",
      date: "2026-12-03",
      vendorId: closedShop.id,
      vendorAccountId: deletedAccount.id,
      orderId: "SYN-DEL-ACCT-1",
    });
    await repositoryQueries(db)
      .update(vendorAccount)
      .set({ deletedAt: new Date("2026-12-04T00:00:00Z") })
      .where(eq(vendorAccount.id, deletedAccount.id));

    await insert(db, "purchase", {
      displayLabel: "Foreign member order",
      date: "2026-12-03",
      vendorId: shop.id,
      vendorAccountId: otherAccount.id,
      orderId: "SYN-FOREIGN-1",
    });

    const index = await buildKnownIndex(db, {
      userId: actor.userId,
      ledgerPartyId: memberParty.id,
    });
    const hashes = new Set(index.hashes);

    const labeledKey = knownOrderIndexKey(
      memberAccount.shortcode,
      "SYN-1001-2",
    );
    const plainKey = knownOrderIndexKey(memberAccount.shortcode, "syn-2002");
    const deletedKey = knownOrderIndexKey(
      memberAccount.shortcode,
      "SYN-DELETED-1",
    );
    const deletedAccountKey = knownOrderIndexKey(
      deletedAccount.shortcode,
      "SYN-DEL-ACCT-1",
    );
    const foreignKey = knownOrderIndexKey(
      otherAccount.shortcode,
      "SYN-FOREIGN-1",
    );
    const foreignUnderMemberAccountKey = knownOrderIndexKey(
      memberAccount.shortcode,
      "SYN-FOREIGN-1",
    );

    expect(labeledKey).toBe(`order:${memberAccount.shortcode}:SYN-1001-2`);
    expect(plainKey).toBe(`order:${memberAccount.shortcode}:SYN-2002`);
    expect(hashes.has(await knownIndexHash(labeledKey!))).toBe(true);
    expect(hashes.has(await knownIndexHash(plainKey!))).toBe(true);
    expect(
      hashes.has(
        await knownIndexHash(
          knownOrderAccountSentinelKey(memberAccount.shortcode)!,
        ),
      ),
    ).toBe(true);
    expect(
      hashes.has(
        await knownIndexHash(
          knownOrderAccountSentinelKey(deletedAccount.shortcode)!,
        ),
      ),
    ).toBe(false);
    expect(
      hashes.has(
        await knownIndexHash(
          knownOrderAccountSentinelKey(otherAccount.shortcode)!,
        ),
      ),
    ).toBe(false);
    expect(hashes.has(await knownIndexHash(deletedKey!))).toBe(false);
    expect(hashes.has(await knownIndexHash(deletedAccountKey!))).toBe(false);
    expect(hashes.has(await knownIndexHash(foreignKey!))).toBe(false);
    expect(
      hashes.has(await knownIndexHash(foreignUnderMemberAccountKey!)),
    ).toBe(false);
  });

  it("inserts order hashes before other sources so the cap never drops them", async () => {
    const { db, actor } = ctx;
    const memberParty = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic priority member",
    });
    const shop = await insert(db, "vendor", {
      name: "Synthetic bulk shop",
      browserDomains: ["bulk.example"],
    });
    const memberAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: memberParty.id,
      vendorId: shop.id,
    });
    const item = await insert(db, "product", {
      name: "Synthetic catalog item",
    });

    await insert(db, "purchase", {
      displayLabel: "Priority order",
      date: "2026-12-01",
      vendorId: shop.id,
      vendorAccountId: memberAccount.id,
      orderId: "PRIORITY-ORDER-1",
    });

    const q = repositoryQueries(db);
    const extEntityKind = "product";
    const extSource = "synthetic-catalog";
    const extKind = "asin";
    await q
      .insert(externalSource)
      .values({ slug: extSource, label: "Synthetic Catalog" })
      .onConflictDoNothing();
    // 6,000 external IDs (asin + url = 12,000 keys)
    await q.execute(sql`
      INSERT INTO "EntityExternalId" ("entityId", "entityKind", "source", "kind", "externalId", "url", "isPrimary")
      SELECT ${item.id}::uuid, ${extEntityKind}, ${extSource}, ${extKind},
        'B0' || lpad(n::text, 8, '0'),
        'https://catalog.example/item/' || n,
        false
      FROM generate_series(1, 6000) AS n
    `);
    // 6,000 product evidence URLs (6,000 keys)
    await q.execute(sql`
      INSERT INTO "BrowserProductEvidence" ("ledgerPartyId", "vendorId", "productId", "url")
      SELECT ${memberParty.id}::uuid, ${shop.id}::uuid, ${item.id}::uuid,
        'https://evidence.example/item/' || n
      FROM generate_series(1, 6000) AS n
    `);
    // 2,001 order locator URLs (newest first; total keys = 1 + 12,000 + 6,000 + 2,001 = 20,002)
    await q.execute(sql`
      INSERT INTO "BrowserOrderLocator" ("ledgerPartyId", "vendorId", "orderKey", "detailUrl", "verifiedAt", "updatedAt")
      SELECT ${memberParty.id}::uuid, ${shop.id}::uuid,
        'order:LOC-' || n,
        'https://locators.example/orders/' || n,
        now(),
        now() - (n || ' seconds')::interval
      FROM generate_series(1, 2001) AS n
    `);

    const index = await buildKnownIndex(db, {
      userId: actor.userId,
      ledgerPartyId: memberParty.id,
    });
    const hashes = new Set(index.hashes);

    const priorityKey = knownOrderIndexKey(
      memberAccount.shortcode,
      "PRIORITY-ORDER-1",
    );
    const evictedUrl = normalizeKnownUrl(
      "https://locators.example/orders/2001",
    );
    expect(index.hashes).toHaveLength(20_000);
    expect(hashes.has(await knownIndexHash(priorityKey!))).toBe(true);
    expect(
      hashes.has(
        await knownIndexHash(
          knownOrderAccountSentinelKey(memberAccount.shortcode)!,
        ),
      ),
    ).toBe(true);
    expect(hashes.has(await knownIndexHash(`url:${evictedUrl}`))).toBe(false);
  });

  it("changes version exactly when the member's index rows change", async () => {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const other = await insert(db, "ledgerParty", {
      kind: "member",
      name: "Synthetic other member",
    });
    const shop = await insert(db, "vendor", { name: "Synthetic shop" });
    const order = async (ledgerPartyId: typeof party.id, orderId: string) => {
      const account = await insert(db, "vendorAccount", {
        ledgerPartyId,
        vendorId: shop.id,
      });
      return insert(db, "purchase", {
        displayLabel: "Synthetic order",
        date: "2026-12-01",
        vendorId: shop.id,
        vendorAccountId: account.id,
        orderId,
      });
    };
    const version = () =>
      knownIndexVersion(db, {
        userId: actor.userId,
        ledgerPartyId: party.id,
      });
    const empty = await version();
    const own = await order(party.id, "SYN-1");
    const added = await version();
    expect(added).not.toBe(empty);
    expect(await version()).toBe(added);
    await order(other.id, "SYN-2");
    expect(await version()).toBe(added);

    const edit = (values: { orderId?: string; deletedAt?: Date }) =>
      repositoryQueries(db)
        .update(purchase)
        .set(values)
        .where(eq(purchase.id, own.id));
    await edit({ orderId: "SYN-3" });
    const renamed = await version();
    expect(renamed).not.toBe(added);
    await edit({ deletedAt: new Date("2026-12-04T00:00:00Z") });
    expect(await version()).toBe(empty);

    await insert(db, "recipe", {
      name: "Synthetic recipe",
      sourceUrl: "https://recipes.example/one",
    });
    expect(await version()).not.toBe(empty);
  });
});
