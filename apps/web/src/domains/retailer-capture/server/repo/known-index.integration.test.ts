import type { LedgerPartyId, VendorId } from "@cubby/schemas/identifiers";
import {
  knownIndexHash,
  normalizeKnownUrl,
} from "@cubby/schemas/values/browser-domains";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { buildKnownIndex, knownIndexVersion } from "./known-index";

// Every member, Vendor, order number, and URL here is synthetic.
describe("buildKnownIndex", () => {
  const ctx = withTestDb();
  const orderPage = (
    ledgerPartyId: LedgerPartyId,
    vendorId: VendorId,
    orderId: string,
  ) => ({
    ledgerPartyId,
    vendorId,
    orderKey: `order:${orderId}`,
    detailUrl: `https://shop.example/orders/${orderId}`,
    verifiedAt: new Date(),
  });

  it("knows the member's own pages, and an ASIN only from an Amazon address", async () => {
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
    const account = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: shop.id,
    });
    await insert(db, "purchase", {
      displayLabel: "Synthetic order",
      date: "2026-12-01",
      vendorId: shop.id,
      vendorAccountId: account.id,
      orderId: "SYN-1",
    });
    await repositoryQueries(db)
      .insert(browserOrderLocator)
      .values([
        orderPage(party.id, shop.id, "SYN-1"),
        orderPage(other.id, shop.id, "SYN-2"),
      ]);
    const pages = [
      "https://www.amazon.com/dp/B0SYNMUG01",
      "https://shop.example/dp/B0SYNPOT02",
    ];
    for (const sourceUrl of pages)
      await insert(db, "recipe", { name: sourceUrl, sourceUrl });

    const { hashes } = await buildKnownIndex(db, {
      userId: actor.userId,
      ledgerPartyId: party.id,
    });
    const expected = await Promise.all(
      [
        ...[...pages, "https://shop.example/orders/SYN-1"].map(
          (url) => `url:${normalizeKnownUrl(url)}`,
        ),
        "asin:B0SYNMUG01",
      ].map(knownIndexHash),
    );
    expect(hashes).toEqual(expected.sort());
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
    const q = repositoryQueries(db);
    const add = (ledgerPartyId: LedgerPartyId, orderId: string) =>
      q
        .insert(browserOrderLocator)
        .values(orderPage(ledgerPartyId, shop.id, orderId));
    const version = () =>
      knownIndexVersion(db, {
        userId: actor.userId,
        ledgerPartyId: party.id,
      });
    const empty = await version();
    await add(party.id, "SYN-1");
    const added = await version();
    expect(added).not.toBe(empty);
    expect(await version()).toBe(added);
    await add(other.id, "SYN-2");
    expect(await version()).toBe(added);

    const own = eq(browserOrderLocator.ledgerPartyId, party.id);
    await q
      .update(browserOrderLocator)
      .set({ detailUrl: "https://shop.example/orders/SYN-3" })
      .where(own);
    expect(await version()).not.toBe(added);
    await q.delete(browserOrderLocator).where(own);
    expect(await version()).toBe(empty);

    await insert(db, "recipe", {
      name: "Synthetic recipe",
      sourceUrl: "https://recipes.example/one",
    });
    expect(await version()).not.toBe(empty);
  });
});
