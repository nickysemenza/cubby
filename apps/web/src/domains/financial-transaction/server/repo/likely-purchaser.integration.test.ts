import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { createTestRequestContext } from "~/server/testing/request-context";

import { financialTransactionScaffold } from "./financial-transaction";

describe("financialTransaction likelyPurchaser attribution", () => {
  const ctx = withTestDb();

  const mkParty = async (name: string, kind: "member" | "household") =>
    (await createRepoEntity(ctx, "ledgerParty", { name, kind })).output;

  const mkAccount = async (
    name: string,
    ledgerPartyId: string,
    opts: {
      primaryCardholderId?: string;
      authorizedUsers?: {
        ledgerPartyId: string;
        validFrom: string | null;
        validTo: string | null;
      }[];
    } = {},
  ) =>
    (
      await createRepoEntity(ctx, "financialAccount", {
        name,
        ledgerPartyId,
        ...(opts.primaryCardholderId
          ? { primaryCardholderId: opts.primaryCardholderId }
          : {}),
        authorizedUsers: opts.authorizedUsers ?? [],
        identity: { kind: "credit_card", network: "visa" },
      })
    ).output;

  const mkVendor = async (name: string) =>
    (await createRepoEntity(ctx, "vendor", { name })).output;

  const mkVendorAccount = async (vendorId: string, ledgerPartyId: string) =>
    (
      await createRepoEntity(ctx, "vendorAccount", {
        vendorId,
        ledgerPartyId,
      })
    ).output;

  it("resolves confirmed, likely (VA + history), and mixed-history unknown; supports filtering, facets, sorting, and grouping", async () => {
    const memberA = await mkParty("Alex", "member");
    const memberB = await mkParty("Sam", "member");
    const household = await mkParty("Household", "household");

    const soloCardA = await mkAccount("Alex Solo Visa", memberA.id);
    const sharedCard = await mkAccount("Household Shared Visa", household.id, {
      primaryCardholderId: memberA.id,
      authorizedUsers: [
        { ledgerPartyId: memberB.id, validFrom: "2020-01-01", validTo: null },
      ],
    });

    // Vendor 1a & 1b: Sole VendorAccounts for Sam (two vendors mapping to the same
    // member guards against SQL array deduplication bugs).
    const petVendor = await mkVendor("Pet Cover");
    await mkVendorAccount(petVendor.id, memberB.id);
    const groomingVendor = await mkVendor("Grooming Co");
    await mkVendorAccount(groomingVendor.id, memberB.id);

    // Vendor 2: Both have VendorAccounts, unanimous past orders for Alex.
    const kilnVendor = await mkVendor("Kiln Works");
    await mkVendorAccount(kilnVendor.id, memberA.id);
    await mkVendorAccount(kilnVendor.id, memberB.id);
    for (let i = 0; i < 3; i += 1) {
      await createRepoEntity(ctx, "purchase", {
        vendorId: kilnVendor.id,
        date: `2026-01-0${i + 1}`,
        purchaserOverrideId: memberA.id,
      });
    }

    // Vendor 3: Alex has sole VendorAccount, but history is mixed (2 Alex, 2 Sam) -> must stay unknown!
    const bazaarVendor = await mkVendor("Craft Bazaar");
    await mkVendorAccount(bazaarVendor.id, memberA.id);
    for (const party of [memberA, memberA, memberB, memberB]) {
      await createRepoEntity(ctx, "purchase", {
        vendorId: bazaarVendor.id,
        date: "2026-02-01",
        purchaserOverrideId: party.id,
      });
    }

    // 1. Confirmed via linked Purchase purchaser override on shared card (Sam).
    const confirmedPurchase = (
      await createRepoEntity(ctx, "purchase", {
        vendorId: petVendor.id,
        date: "2026-03-01",
        purchaserOverrideId: memberB.id,
      })
    ).output;
    const txConfirmedOrder = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedCard.id,
        purchaseId: confirmedPurchase.id,
        kind: "purchase",
        status: "posted",
        amount: 200,
        transactionDate: "2026-03-01",
        postedDate: "2026-03-02",
        merchant: "Pet Cover Order",
      })
    ).output;

    // 2. Confirmed via sole cardholder (Alex), unallocated.
    const txConfirmedCard = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: soloCardA.id,
        kind: "purchase",
        status: "posted",
        amount: 150,
        transactionDate: "2026-03-03",
        postedDate: "2026-03-04",
        merchant: "Corner Cafe",
      })
    ).output;

    // 3. Likely via sole VendorAccount on shared card (Sam).
    const unattributedPetPurchase = (
      await createRepoEntity(ctx, "purchase", {
        vendorId: petVendor.id,
        date: "2026-03-05",
      })
    ).output;
    const txLikelyVa = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedCard.id,
        purchaseId: unattributedPetPurchase.id,
        kind: "purchase",
        status: "posted",
        amount: 120,
        transactionDate: "2026-03-05",
        postedDate: "2026-03-06",
        merchant: "Pet Cover Renewal",
      })
    ).output;

    const txLikelyVa2 = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedCard.id,
        merchantVendorId: groomingVendor.id,
        kind: "purchase",
        status: "posted",
        amount: 110,
        transactionDate: "2026-03-06",
        postedDate: "2026-03-07",
        merchant: "Grooming Co",
      })
    ).output;

    // 4. Likely via unanimous Vendor history on shared card (Alex).
    const unattributedKilnPurchase = (
      await createRepoEntity(ctx, "purchase", {
        vendorId: kilnVendor.id,
        date: "2026-03-07",
      })
    ).output;
    const txLikelyHist = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedCard.id,
        purchaseId: unattributedKilnPurchase.id,
        kind: "purchase",
        status: "posted",
        amount: 90,
        transactionDate: "2026-03-07",
        postedDate: "2026-03-08",
        merchant: "Kiln Works Studio",
      })
    ).output;

    // 5. Mixed history despite sole VendorAccount on shared card -> Unknown.
    const unattributedBazaarPurchase = (
      await createRepoEntity(ctx, "purchase", {
        vendorId: bazaarVendor.id,
        date: "2026-03-09",
      })
    ).output;
    const txMixedUnknown = (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: sharedCard.id,
        purchaseId: unattributedBazaarPurchase.id,
        kind: "purchase",
        status: "posted",
        amount: 75,
        transactionDate: "2026-03-09",
        postedDate: "2026-03-10",
        merchant: "Craft Bazaar",
      })
    ).output;

    const all = await financialTransactionScaffold.read(ctx.db, {
      filters: {},
      sorts: [{ orderBy: "likelyPurchaserId", direction: "asc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    const byId = new Map(all.data.map((row) => [row.id, row]));

    expect(byId.get(txConfirmedOrder.id)?.likelyPurchaserId).toBe(memberB.id);
    expect(byId.get(txConfirmedOrder.id)?.likelyPurchaserCertainty).toBe(
      "confirmed",
    );
    expect(byId.get(txConfirmedCard.id)?.likelyPurchaserId).toBe(memberA.id);
    expect(byId.get(txConfirmedCard.id)?.likelyPurchaserCertainty).toBe(
      "confirmed",
    );
    expect(byId.get(txLikelyVa.id)?.likelyPurchaserId).toBe(memberB.id);
    expect(byId.get(txLikelyVa.id)?.likelyPurchaserCertainty).toBe("likely");
    expect(byId.get(txLikelyHist.id)?.likelyPurchaserId).toBe(memberA.id);
    expect(byId.get(txLikelyHist.id)?.likelyPurchaserCertainty).toBe("likely");
    expect(byId.get(txMixedUnknown.id)?.likelyPurchaserId).toBeNull();
    expect(byId.get(txMixedUnknown.id)?.likelyPurchaserCertainty).toBeNull();
    expect(byId.get(txMixedUnknown.id)?.likelyPurchaserBasis).toEqual(
      expect.objectContaining({ source: "mixed_history" }),
    );

    // Ascending sort by Person orders Alex -> Sam -> Unknown (NULLS LAST).
    const sortedParties = all.data.map((row) => row.likelyPurchaserId);
    expect(sortedParties).toEqual([
      memberA.id,
      memberA.id,
      memberB.id,
      memberB.id,
      memberB.id,
      null,
    ]);

    // Filter by Person = Sam returns both Confirmed + Likely Sam rows.
    const samOnly = await financialTransactionScaffold.read(ctx.db, {
      filters: { likelyPurchaserId: [memberB.id] },
      sorts: [{ orderBy: "amount", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    expect(samOnly.data.map((row) => row.id)).toEqual([
      txConfirmedOrder.id,
      txLikelyVa.id,
      txLikelyVa2.id,
    ]);

    // Filter by Certainty = likely returns all three heuristic rows.
    const likelyOnly = await financialTransactionScaffold.read(ctx.db, {
      filters: { likelyPurchaserCertainty: ["likely"] },
      sorts: [{ orderBy: "amount", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    expect(likelyOnly.data.map((row) => row.id)).toEqual([
      txLikelyVa.id,
      txLikelyVa2.id,
      txLikelyHist.id,
    ]);

    // Filter by Person = Unknown returns only the mixed-history row.
    const unknownOnly = await financialTransactionScaffold.read(ctx.db, {
      filters: { likelyPurchaserIdPresenceFilter: "none" },
      sorts: [{ orderBy: "amount", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    expect(unknownOnly.data.map((row) => row.id)).toEqual([txMixedUnknown.id]);

    // Strict cardholderId filter stays card-only (only Alex's solo card matches).
    const strictCardholder = await financialTransactionScaffold.read(ctx.db, {
      filters: { cardholderId: [memberA.id] },
      sorts: [{ orderBy: "amount", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    expect(strictCardholder.data.map((row) => row.id)).toEqual([
      txConfirmedCard.id,
    ]);

    // Disjunctive facets report accurate counts across all buckets.
    const facets = await financialTransactionScaffold.countByMany(
      ctx.db,
      { likelyPurchaserId: [memberB.id] },
      ["likelyPurchaserId", "likelyPurchaserCertainty"],
    );
    const personFacet = facets.find((f) => f.id === "likelyPurchaserId");
    expect(personFacet?.kind).toBe("values");
    if (personFacet?.kind !== "values") {
      throw new Error("Expected values facet for likelyPurchaserId");
    }
    expect(new Map(personFacet.options.map((o) => [o.value, o.count]))).toEqual(
      new Map([
        [memberA.id, 2],
        [memberB.id, 3],
        [FILTER_NONE, 1],
      ]),
    );

    // Grouping by Person buckets Confirmed + Likely rows together and Unknown separately.
    const grouped = await executeEntity(
      entityKernelContextSchema.parse(createTestRequestContext(ctx.db)),
      {
        action: "list",
        entity: "financialTransaction",
        filters: {},
        groupBy: [{ key: "likelyPurchaserId" }],
        pagination: { pageIndex: 0, pageSize: 50 },
      },
    );
    if (grouped.action !== "list") throw new Error("Expected list response");
    expect(
      new Map(
        (grouped.meta.groups ?? []).map((group) => [
          group.path[0] ?? null,
          group.count,
        ]),
      ),
    ).toEqual(
      new Map<string | null, number>([
        [memberA.id, 2],
        [memberB.id, 3],
        [FILTER_NONE, 1],
      ]),
    );
  });
});
