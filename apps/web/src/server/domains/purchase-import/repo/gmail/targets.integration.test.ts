/**
 * A member can receive a recognized retailer order before setting up browser
 * sync. Gmail bootstrap must still search that Vendor's known senders. A
 * member who never connected Google is not a target: a scheduled pass for
 * them could only fail.
 */
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { resolveVendorNames } from "~/server/domains/vendor/repo/vendor";

import { readMailCoverage } from "./mail-coverage";
import { listGmailSyncTargets } from "./targets";

describe("Gmail sync targets", () => {
  const ctx = withTestDb();

  it("includes configured Vendor senders without a browser VendorAccount", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic mail member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: "synthetic-google-subject",
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Example Outfitters",
      website: "https://shop.example-outfitters.test/orders",
      orderEmailSenders: ["orders@example-outfitters.test"],
    });

    const targets = await listGmailSyncTargets(ctx.db);

    expect(targets).toContainEqual({
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: "synthetic-google-subject",
      // Literal sender and website-domain searches; never the Vendor name.
      scopedQueries: [
        {
          key: `vendor:${vendor.id}:domain:example-outfitters.test`,
          query: '"example-outfitters.test"',
        },
        {
          key: `vendor:${vendor.id}:from:orders@example-outfitters.test`,
          query: "from:orders@example-outfitters.test",
        },
      ],
    });
  });

  it("searches each unallocated merchant once and counts purchase charges by Vendor", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic charge member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    // Charges belong to the member, so a second mailbox must not repeat them.
    await getDb(ctx.db)
      .insert(account)
      .values(
        ["synthetic-google-subject", "synthetic-google-subject-2"].map(
          (accountId) => ({
            id: crypto.randomUUID(),
            accountId,
            providerId: "google",
            userId: ctx.actor.userId,
            updatedAt: new Date(),
          }),
        ),
      );
    const card = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
      ledgerPartyId: party.shortcode,
    });
    const market = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Market",
    });
    const charges: [string | null, string | null, "purchase" | "fee"][] = [
      ["Synthetic Market", "SQ *SYNTHETIC MARKET 0042", "purchase"],
      ["synthetic  market", null, "purchase"],
      ["Other Shop", null, "purchase"],
      // No provider merchant: the cleaned descriptor is searched instead.
      [null, "TST* SYNTHETIC DINER #42 PORTLAND OR", "purchase"],
      [null, "SQ *12345", "purchase"],
      // Searched like any unallocated row, but a fee is not a missing order.
      ["Other Shop", null, "fee"],
    ];
    for (const [index, [merchant, rawDescription, kind]] of charges.entries())
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: card.output.id,
        kind,
        amount: 10 + index,
        status: "posted",
        transactionDate: "2026-09-01",
        postedDate: "2026-09-02",
        merchant,
        rawDescription,
        sourceRefs: [
          { source: "synthetic-bank", externalId: `synthetic-charge-${index}` },
        ],
        allocations: [],
      });

    const [target] = await listGmailSyncTargets(ctx.db);

    // The query is the normalized merchant, independent of which charge
    // spelling remains unallocated.
    expect(target?.scopedQueries).toEqual([
      { key: "merchant:synthetic market", query: '"synthetic market"' },
      { key: "merchant:other shop", query: '"other shop"' },
      { key: "descriptor:synthetic diner", query: '"synthetic diner"' },
    ]);
    const report = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      resolveVendorNames,
    );
    expect(
      report.rows
        .filter((row) => row.vendorId === market.shortcode)
        .map((row) => row.unallocatedCharges),
    ).toEqual([
      { count: 2, amount: 21 },
      { count: 0, amount: 0 },
    ]);
    expect(
      report.unmatchedMerchants.map((row) => [
        row.merchant,
        row.charges,
        row.amount,
        row.state,
      ]),
    ).toEqual([
      ["synthetic diner", 1, 13, "not_started"],
      ["Other Shop", 1, 12, "not_started"],
    ]);
  });

  it("leaves out a member who never connected Google", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic unconnected member",
      kind: "member",
      userId: ctx.actor.userId,
    });

    expect(await listGmailSyncTargets(ctx.db)).toEqual([]);
  });
});
