import {
  parseShortcodeFor,
  type OutingSetId,
} from "@cubby/schemas/identifiers";
import {
  plotOutingsInputSchema,
  plotOutingsOutputSchema,
} from "@cubby/schemas/plot";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createPurchaseEventRecord,
  insertPurchaseEventRows,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { loadOutingTicketCosts } from "~/domains/outing/server/repo/outing-cost";
import { roundStars, starsFromTheta } from "~/domains/ranking/lib/scale";
import {
  createRankingFitCache,
  rankingConsensus,
  rankingLeaderboard,
} from "~/domains/ranking/server/repo/ranking";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import {
  expenseContribution,
  outingAttendance,
  outingSet,
  outingSetArtist,
  outingSetAttendance,
  rankingComparison,
} from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotOutings } from "./index";

describe("executePlotOutings PG regression parity with #5428 canonical helpers", () => {
  const ctx = withTestDb("mcp");

  const makeContext = (
    currentParty?: {
      id: string;
      shortcode: string;
      name: string;
    } | null,
  ) =>
    ({
      db: ctx.db,
      actorContext: { channel: "mcp" as const },
      currentParty: async () =>
        currentParty
          ? {
              id: currentParty.id,
              shortcode: parseShortcodeFor(
                "ledgerParty",
                currentParty.shortcode,
              ),
              name: currentParty.name,
            }
          : null,
    }) as unknown as AuthenticatedOperationContext;

  it("matches canonical #5428 rankingLeaderboard, rankingConsensus, and loadOutingTicketCosts on mixed festival and purchase fixtures", async () => {
    const district = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic District",
      kind: "other",
      city: "Portland",
      region: "OR",
      country: "US",
      latitude: 45.52,
      longitude: -122.68,
    });
    const [
      memberA,
      memberB,
      vendor,
      placePark,
      placeClub,
      artistOne,
      artistTwo,
      artistThree,
      tripProject,
    ] = await Promise.all([
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Member Alpha",
        kind: "member",
      }),
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Member Beta",
        kind: "member",
      }),
      insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic Ticket Vendor",
      }),
      insertFieldsFixture(ctx.db, "place", {
        name: "Synthetic Meadow Grounds",
        kind: "venue",
        parentPlaceId: district.id,
      }),
      insertFieldsFixture(ctx.db, "place", {
        name: "Synthetic Cedar Hall",
        kind: "venue",
        city: "Portland",
        region: "OR",
        country: "US",
        latitude: 45.523,
        longitude: -122.675,
      }),
      insertFieldsFixture(ctx.db, "artist", { name: "Synthetic Band One" }),
      insertFieldsFixture(ctx.db, "artist", { name: "Synthetic Band Two" }),
      insertFieldsFixture(ctx.db, "artist", { name: "Synthetic Band Three" }),
      insertFieldsFixture(ctx.db, "project", { name: "Synthetic Fest Trip" }),
    ]);

    const [festival, historicalShow, unattendedShow] = await Promise.all([
      insertFieldsFixture(ctx.db, "outing", {
        name: "Synthetic Solstice Fest",
        kind: "festival",
        startDate: "2025-06-30",
        endDate: "2025-07-01",
        placeId: placePark.id,
        projectId: tripProject.id,
      }),
      insertFieldsFixture(ctx.db, "outing", {
        name: "Synthetic Historical Show",
        kind: "concert",
        startDate: "2025-08-15",
        placeId: placeClub.id,
      }),
      insertFieldsFixture(ctx.db, "outing", {
        name: "Synthetic Unattended Show",
        kind: "concert",
        startDate: "2025-09-10",
        placeId: placeClub.id,
      }),
    ]);

    const db = getDb(ctx.db);
    const [setOne, setTwo, setThree, setPlaceholder, setUnattended] = await db
      .insert(outingSet)
      .values([
        {
          outingId: festival.id,
          date: "2025-06-30",
          sortOrder: 0,
          setType: "live",
          stage: "Main Stage",
          publicSlug: "synthetic-fest-set-1",
        },
        {
          outingId: festival.id,
          date: "2025-06-30",
          sortOrder: 1,
          setType: "dj",
          stage: "Tent Stage",
          publicSlug: "synthetic-fest-set-2",
        },
        {
          outingId: festival.id,
          date: "2025-07-01",
          sortOrder: 0,
          setType: "live",
          stage: "Main Stage",
          publicSlug: "synthetic-fest-set-3",
        },
        {
          outingId: festival.id,
          date: "2025-07-01",
          sortOrder: 1,
          setType: "live",
          stage: "Main Stage",
          placeholderLabel: "Surprise Guest",
        },
        {
          outingId: unattendedShow.id,
          date: "2025-09-10",
          sortOrder: 0,
          setType: "live",
        },
      ])
      .returning({ id: outingSet.id });

    await db.insert(outingSetArtist).values([
      { outingSetId: setOne!.id, artistId: artistOne.id, position: 0 },
      { outingSetId: setTwo!.id, artistId: artistTwo.id, position: 0 },
      { outingSetId: setThree!.id, artistId: artistThree.id, position: 0 },
      { outingSetId: setUnattended!.id, artistId: artistOne.id, position: 0 },
    ]);

    await db.insert(outingAttendance).values([
      {
        outingId: festival.id,
        ledgerPartyId: memberA.id,
        tier: "vip",
        rating: "9.0",
      },
      {
        outingId: festival.id,
        ledgerPartyId: memberB.id,
        tier: "vip",
        rating: "8.2",
      },
      {
        outingId: historicalShow.id,
        ledgerPartyId: memberA.id,
        tier: "ga",
        rating: "7.5",
      },
    ]);

    // Member A saw sets 1, 2, 3 plus the placeholder set; Member B saw ONLY sets 1 and 3 (NOT set 2).
    await db.insert(outingSetAttendance).values([
      { outingSetId: setOne!.id, ledgerPartyId: memberA.id, rating: "9.5" },
      { outingSetId: setTwo!.id, ledgerPartyId: memberA.id, rating: "8.0" },
      { outingSetId: setThree!.id, ledgerPartyId: memberA.id, rating: "7.5" },
      // Member A attended the placeholder set so syn-a-placeholder isolates placeholder exclusion.
      {
        outingSetId: setPlaceholder!.id,
        ledgerPartyId: memberA.id,
        rating: null,
      },
      { outingSetId: setOne!.id, ledgerPartyId: memberB.id, rating: "7.0" },
      { outingSetId: setThree!.id, ledgerPartyId: memberB.id, rating: "9.0" },
    ]);

    await db.insert(rankingComparison).values([
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.id,
        outingSetAId: setOne!.id,
        outingSetBId: setThree!.id,
        outcome: "a",
        idempotencyKey: "syn-a-1-3",
        createdAt: new Date("2025-07-05T12:00:00Z"),
      },
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.id,
        outingSetAId: setOne!.id,
        outingSetBId: setTwo!.id,
        outcome: "a",
        idempotencyKey: "syn-a-1-2",
        createdAt: new Date("2025-07-05T12:05:00Z"),
      },
      // Placeholder comparison: must be excluded
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.id,
        outingSetAId: setOne!.id,
        outingSetBId: setPlaceholder!.id,
        outcome: "a",
        idempotencyKey: "syn-a-placeholder",
        createdAt: new Date("2025-07-05T12:10:00Z"),
      },
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberB.id,
        outingSetAId: setOne!.id,
        outingSetBId: setThree!.id,
        outcome: "b",
        idempotencyKey: "syn-b-1-3",
        createdAt: new Date("2025-07-06T12:00:00Z"),
      },
      // Unattended-set comparison for Member B: must be excluded under #5428
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberB.id,
        outingSetAId: setOne!.id,
        outingSetBId: setTwo!.id,
        outcome: "a",
        idempotencyKey: "syn-b-unattended",
        createdAt: new Date("2025-07-06T12:05:00Z"),
      },
    ]);

    // Purchase with shared order fee (allocated 3:1 across 3000 ticket + 1000 non-outing merch,
    // ignoring 1000 unclassified line) + future planned add-on (excluded).
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2025-03-10",
    });
    const makeExpense = (
      fields: Partial<
        Parameters<typeof createPurchaseEventRecord<"expense">>[2]
      > & { name: string; cost: bigint },
    ) =>
      createPurchaseEventRecord(ctx.db, "expense", {
        date: "2025-03-10",
        costType: "services",
        future: false,
        lineKind: "principal",
        trade: "other",
        ...fields,
      });

    const [
      ticketExpense,
      _merchPrincipal,
      _unclassifiedLine,
      _sharedOrderFee,
      _futureAddon,
      hotelExpense,
      _ambiguousOutingExpense,
      _lateImportShuttle,
    ] = await Promise.all([
      makeExpense({
        name: "Synthetic Solstice VIP Passes",
        cost: 3000n,
        purchaseId: purchase.id,
        outingId: festival.id,
        projectId: tripProject.id,
      }),
      makeExpense({
        name: "Synthetic Unrelated Store Item",
        cost: 1000n,
        costType: "materials",
        purchaseId: purchase.id,
      }),
      makeExpense({
        name: "Synthetic Unclassified Sibling",
        cost: 1000n,
        lineKind: "unclassified",
        trade: null,
        purchaseId: purchase.id,
      }),
      makeExpense({
        name: "Synthetic Order Service Fee",
        cost: 400n,
        lineKind: "fee",
        trade: null,
        purchaseId: purchase.id,
      }),
      makeExpense({
        name: "Synthetic Planned Future Ticket Add-On",
        cost: 5000n,
        future: true,
        purchaseId: purchase.id,
        outingId: festival.id,
      }),
      makeExpense({
        name: "Synthetic Riverfront Hotel",
        cost: 2000n,
        date: "2025-06-29",
        projectId: tripProject.id,
      }),
      makeExpense({
        name: "Synthetic Venue Locker Charge",
        cost: 1200n,
        date: "2025-06-30",
        outingId: festival.id,
      }),
      makeExpense({
        name: "Synthetic Late Imported Shuttle",
        cost: 1800n,
        date: "2026-01-12",
        outingId: festival.id,
      }),
    ]);

    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: ticketExpense.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 1,
      },
      {
        expenseId: ticketExpense.id,
        role: "beneficiary",
        ledgerPartyId: memberB.id,
        weight: 1,
      },
    ]);

    // Project-linked contribution rows (with projectId set) for hotelExpense
    await unwrapDb(ctx.db)
      .insert(expenseContribution)
      .values([
        {
          expenseId: hotelExpense.id,
          role: "beneficiary",
          allocationKey: memberA.shortcode,
          purchaseId: null,
          projectId: tripProject.id,
          ledgerPartyId: memberA.id,
          partyDeleted: false,
          basis: "derived_from_payment",
          weight: 1n,
          amountCents: 1000n,
        },
        {
          expenseId: hotelExpense.id,
          role: "beneficiary",
          allocationKey: memberB.shortcode,
          purchaseId: null,
          projectId: tripProject.id,
          ledgerPartyId: memberB.id,
          partyDeleted: false,
          basis: "derived_from_payment",
          weight: 1n,
          amountCents: 1000n,
        },
      ]);

    const memberAShortcode = parseShortcodeFor(
      "ledgerParty",
      memberA.shortcode,
    );
    const memberBShortcode = parseShortcodeFor(
      "ledgerParty",
      memberB.shortcode,
    );
    const opContext = makeContext(memberA);

    // 1. Cross-check our_taste against canonical rankingLeaderboard + rankingConsensus
    const cache = createRankingFitCache();
    const [lbA, lbB, consensus, ourTasteOut] = await Promise.all([
      rankingLeaderboard(
        ctx.db,
        {
          scope: "outing_sets:shows",
          ledgerPartyId: memberAShortcode,
          recipePool: "tried",
          includeComedy: true,
          includeRecency: false,
          publishedOnly: false,
        },
        { actorLedgerPartyShortcode: memberAShortcode },
        { cache },
      ),
      rankingLeaderboard(
        ctx.db,
        {
          scope: "outing_sets:shows",
          ledgerPartyId: memberBShortcode,
          recipePool: "tried",
          includeComedy: true,
          includeRecency: false,
          publishedOnly: false,
        },
        { actorLedgerPartyShortcode: memberBShortcode },
        { cache },
      ),
      rankingConsensus(ctx.db, {
        scope: "outing_sets:shows",
        recipePool: "tried",
        includeComedy: true,
        minComparisonsPerMember: 2,
      }),
      executePlotOutings(
        opContext,
        plotOutingsInputSchema.parse({
          dateFrom: "2025-01-01",
          dateTo: "2025-12-31",
          report: "our_taste",
          compareMemberA: memberAShortcode,
          compareMemberB: memberBShortcode,
        }),
      ),
    ]);

    expect(() => plotOutingsOutputSchema.parse(ourTasteOut)).not.toThrow();
    expect(ourTasteOut.yearInMusic).toBeUndefined();
    const taste = ourTasteOut.ourTaste!;
    expect(taste.overlap.consensusPoolCount).toBe(consensus.sharedTargetCount);
    expect(taste.overlap.consensusPoolCount).toBe(2);
    expect(taste.overlap.memberAEvidence.activeComparisonsCount).toBe(
      lbA.stats.activeComparisons,
    );
    expect(taste.overlap.memberBEvidence.activeComparisonsCount).toBe(
      lbB.stats.activeComparisons,
    );

    const lbABySetId = new Map(
      lbA.entries.map((entry) => [entry.target.id as OutingSetId, entry]),
    );
    const lbBBySetId = new Map(
      lbB.entries.map((entry) => [entry.target.id as OutingSetId, entry]),
    );
    const consensusBySetId = new Map(
      consensus.entries.map((entry) => [entry.target.id as OutingSetId, entry]),
    );

    const setKeyToId = new Map<string, OutingSetId>([
      [`${festival.shortcode}/1`, setOne!.id],
      [`${festival.shortcode}/3`, setThree!.id],
    ]);
    expect(taste.rows).toHaveLength(2);
    for (const row of taste.rows) {
      const setId = setKeyToId.get(row.setKey);
      expect(setId).toBeDefined();
      const canonicalA = lbABySetId.get(setId!)!;
      const canonicalB = lbBBySetId.get(setId!)!;
      const canonicalConsensus = consensusBySetId.get(setId!)!;
      expect(row.comparisonsA).toBe(canonicalA.comparisons);
      expect(row.comparisonsB).toBe(canonicalB.comparisons);
      expect(row.fittedStarsA).toBe(
        canonicalA.stars !== null ? roundStars(canonicalA.stars) : null,
      );
      expect(row.fittedStarsB).toBe(
        canonicalB.stars !== null ? roundStars(canonicalB.stars) : null,
      );
      expect(row.consensusRank).toBe(canonicalConsensus.rank);
      expect(row.consensusStars).toBe(
        roundStars(starsFromTheta(canonicalConsensus.theta)),
      );
      expect(row.consensusSufficient).toBe(canonicalConsensus.sufficient);
    }

    // 2. Cross-check worth_it against canonical loadOutingTicketCosts
    const canonicalCosts = await loadOutingTicketCosts(ctx.db, [
      festival.id,
      historicalShow.id,
    ]);
    const worthItOut = await executePlotOutings(
      opContext,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "worth_it",
        member: memberAShortcode,
      }),
    );
    expect(() => plotOutingsOutputSchema.parse(worthItOut)).not.toThrow();
    const festWorthIt = worthItOut.worthIt!.rows.find(
      (r) => r.outing.id === parseShortcodeFor("outing", festival.shortcode),
    );
    expect(festWorthIt?.outing.place?.locality).toBe("Portland, OR");
    const canonicalFestCost = canonicalCosts.get(
      `${festival.id}:${memberA.id}`,
    );
    // 3000 + 300 allocated fee = 3300 split 1:1 = 1650 (future 5000 excluded; ambiguous locker 1200 has no beneficiary)
    expect(canonicalFestCost?.effectiveTicketPriceCents).toBe(1650);
    expect(festWorthIt?.ticketCostCents).toBe(
      canonicalFestCost?.effectiveTicketPriceCents,
    );
    expect(festWorthIt?.ticketPriceSource).toBe("expense");

    const histWorthIt = worthItOut.worthIt!.rows.find(
      (r) =>
        r.outing.id === parseShortcodeFor("outing", historicalShow.shortcode),
    );
    expect(histWorthIt?.ticketCostCents).toBeNull();
    expect(histWorthIt?.ticketPriceSource).toBe("none");

    // 3. Cross-check entertainment_spending: canonical adjustment allocation,
    // project-linked contribution shares, no future spend, explicit ambiguous bucket, late import
    const spendHouseholdOut = await executePlotOutings(
      opContext,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-06-01",
        dateTo: "2025-07-31",
        report: "entertainment_spending",
        spendingDateBasis: "outing",
      }),
    );
    expect(() =>
      plotOutingsOutputSchema.parse(spendHouseholdOut),
    ).not.toThrow();
    const hhSpend = spendHouseholdOut.entertainmentSpending!;
    // Ticket: 3000 + 300 shared fee = 3300 (future 5000 excluded; ambiguous locker 1200 NOT guessed as tickets)
    expect(hhSpend.summary.ticketsCents).toBe(3300);
    expect(hhSpend.summary.lodgingCents).toBe(2000);
    // Late-imported 2026 shuttle aligns to 2025 outing date
    expect(hhSpend.summary.travelCents).toBe(1800);
    expect(hhSpend.summary.otherTripCents).toBe(1200);
    expect(
      spendHouseholdOut.warnings.some((w) =>
        w.includes("placed in Other trip"),
      ),
    ).toBe(true);

    // Member-scoped spending includes project-linked hotel contribution (1000) + ticket share (1650)
    const spendMemberOut = await executePlotOutings(
      opContext,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-06-01",
        dateTo: "2025-07-31",
        report: "entertainment_spending",
        spendingDateBasis: "outing",
        member: memberAShortcode,
      }),
    );
    expect(spendMemberOut.entertainmentSpending!.summary.ticketsCents).toBe(
      1650,
    );
    expect(spendMemberOut.entertainmentSpending!.summary.lodgingCents).toBe(
      1000,
    );
    expect(spendMemberOut.entertainmentSpending!.summary.totalCents).toBe(2650);

    // 4. Verify year_in_music and places exclude unattended outings/sets
    const [yearOut, placesOut] = await Promise.all([
      executePlotOutings(
        opContext,
        plotOutingsInputSchema.parse({
          dateFrom: "2025-01-01",
          dateTo: "2025-12-31",
          report: "year_in_music",
          member: memberAShortcode,
        }),
      ),
      executePlotOutings(
        opContext,
        plotOutingsInputSchema.parse({
          dateFrom: "2025-01-01",
          dateTo: "2025-12-31",
          report: "places",
        }),
      ),
    ]);
    expect(yearOut.yearInMusic!.summary.outingsCount).toBe(2);
    // 3 billed festival sets + 1 confirmed placeholder set (unattended show/set excluded)
    expect(yearOut.yearInMusic!.summary.setsCount).toBe(4);
    expect(yearOut.yearInMusic!.summary.uniqueActsCount).toBe(3);
    expect(placesOut.places!.summary.totalVisits).toBe(2);
    const clubVenue = placesOut.places!.venues.find(
      (v) => v.place.id === parseShortcodeFor("place", placeClub.shortcode),
    );
    expect(clubVenue?.visitCount).toBe(1);
    expect(clubVenue?.setCount).toBe(0);
  });

  it("inherits Purchase.defaultOutingId and nets outing-linked reimbursements in worth_it and entertainment_spending", async () => {
    const [memberA, memberB, vendor, venue] = await Promise.all([
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Member Gamma",
        kind: "member",
      }),
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Member Delta",
        kind: "member",
      }),
      insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic Box Office",
      }),
      insertFieldsFixture(ctx.db, "place", {
        name: "Synthetic Hall",
        kind: "venue",
      }),
    ]);

    const show = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic Inherited Concert",
      kind: "concert",
      startDate: "2025-10-12",
      placeId: venue.id,
    });

    const db = getDb(ctx.db);
    await db.insert(outingAttendance).values([
      {
        outingId: show.id,
        ledgerPartyId: memberA.id,
        tier: "ga",
        rating: "8.5",
      },
    ]);

    const inheritedPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      {
        vendorId: vendor.id,
        date: "2025-09-01",
        defaultOutingId: show.id,
      },
    );

    const [principalTicket, _unattributedFee, ticketReimbursement] =
      await Promise.all([
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic Concert Tickets",
          date: "2025-09-01",
          cost: 4000n,
          costType: "services",
          future: false,
          lineKind: "principal",
          trade: "other",
          purchaseId: inheritedPurchase.id,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic Box Office Fee",
          date: "2025-09-01",
          cost: 600n,
          costType: "services",
          future: false,
          lineKind: "fee",
          trade: null,
          purchaseId: inheritedPurchase.id,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic Ticket Reimbursement",
          date: "2025-09-05",
          cost: -1000n,
          costType: "services",
          economicRole: "reimbursement",
          future: false,
          lineKind: "unclassified",
          trade: null,
          outingId: show.id,
        }),
      ]);

    // On the same Purchase but linked to an outing no report below reads, so
    // none of it may land on the ticket.
    const earlierShow = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic Earlier Concert",
      kind: "concert",
      startDate: "2024-03-02",
      placeId: venue.id,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic Earlier Fee",
      date: "2025-09-01",
      cost: 900n,
      costType: "services",
      future: false,
      lineKind: "fee",
      trade: null,
      purchaseId: inheritedPurchase.id,
      outingId: earlierShow.id,
    });

    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: principalTicket.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 1,
      },
      {
        expenseId: principalTicket.id,
        role: "beneficiary",
        ledgerPartyId: memberB.id,
        weight: 1,
      },
      {
        expenseId: ticketReimbursement.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 1,
      },
    ]);

    const memberAShortcode = parseShortcodeFor(
      "ledgerParty",
      memberA.shortcode,
    );
    const opContext = makeContext(memberA);

    const [canonicalCosts, worthItOut, spendHouseholdOut, spendMemberOut] =
      await Promise.all([
        loadOutingTicketCosts(ctx.db, [show.id]),
        executePlotOutings(
          opContext,
          plotOutingsInputSchema.parse({
            dateFrom: "2025-01-01",
            dateTo: "2025-12-31",
            report: "worth_it",
            member: memberAShortcode,
          }),
        ),
        executePlotOutings(
          opContext,
          plotOutingsInputSchema.parse({
            dateFrom: "2025-10-01",
            dateTo: "2025-10-31",
            report: "entertainment_spending",
            spendingDateBasis: "outing",
          }),
        ),
        executePlotOutings(
          opContext,
          plotOutingsInputSchema.parse({
            dateFrom: "2025-10-01",
            dateTo: "2025-10-31",
            report: "entertainment_spending",
            spendingDateBasis: "outing",
            member: memberAShortcode,
          }),
        ),
      ]);

    // (4000 + 600 fee allocated once) split 1:1 = 2300 for memberA, minus 1000 reimbursement = 1300
    expect(
      canonicalCosts.get(`${show.id}:${memberA.id}`)?.effectiveTicketPriceCents,
    ).toBe(1300);
    const showRow = worthItOut.worthIt!.rows.find(
      (r) => r.outing.id === parseShortcodeFor("outing", show.shortcode),
    );
    expect(showRow?.ticketCostCents).toBe(1300);
    expect(showRow?.ticketPriceSource).toBe("expense");

    // Household entertainment_spending: 4000 + 600 allocated fee - 1000 reimbursement = 3600
    expect(spendHouseholdOut.entertainmentSpending!.summary.ticketsCents).toBe(
      3600,
    );
    // Member A entertainment_spending: 2300 ticket share - 1000 reimbursement = 1300
    expect(spendMemberOut.entertainmentSpending!.summary.ticketsCents).toBe(
      1300,
    );
  });

  it("excludes guest shares from household entertainment_spending including purchase adjustments", async () => {
    const [memberA, guest, vendor, venue] = await Promise.all([
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Member Epsilon",
        kind: "member",
      }),
      insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Guest Visitor",
        kind: "guest",
      }),
      insertFieldsFixture(ctx.db, "vendor", {
        name: "Synthetic Ticket Vendor",
      }),
      insertFieldsFixture(ctx.db, "place", {
        name: "Synthetic Theater",
        kind: "venue",
      }),
    ]);

    const show = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic Guest Split Show",
      kind: "concert",
      startDate: "2026-05-10",
      placeId: venue.id,
    });

    const ticketPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-01",
      defaultOutingId: show.id,
    });

    const [splitTicket, _fee, guestOnlyTicket, guestFee, memberFee] =
      await Promise.all([
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic Split Tickets",
          date: "2026-05-01",
          cost: 10000n,
          costType: "services",
          future: false,
          lineKind: "principal",
          trade: "other",
          purchaseId: ticketPurchase.id,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic Order Fee",
          date: "2026-05-01",
          cost: 1000n,
          costType: "services",
          future: false,
          lineKind: "fee",
          trade: "other",
          purchaseId: ticketPurchase.id,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic Guest-Only Ticket",
          date: "2026-05-02",
          cost: 5000n,
          costType: "services",
          future: false,
          lineKind: "principal",
          trade: "other",
          outingId: show.id,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic Guest Upgrade Fee",
          date: "2026-05-01",
          cost: 400n,
          costType: "services",
          future: false,
          lineKind: "fee",
          trade: "other",
          purchaseId: ticketPurchase.id,
        }),
        createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic Member Upgrade Fee",
          date: "2026-05-01",
          cost: 201n,
          costType: "services",
          future: false,
          lineKind: "fee",
          trade: "other",
          purchaseId: ticketPurchase.id,
        }),
      ]);

    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: splitTicket.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 1,
      },
      {
        expenseId: splitTicket.id,
        role: "beneficiary",
        ledgerPartyId: guest.id,
        weight: 1,
      },
      {
        expenseId: guestOnlyTicket.id,
        role: "beneficiary",
        ledgerPartyId: guest.id,
        weight: 1,
      },
      {
        expenseId: guestFee.id,
        role: "beneficiary",
        ledgerPartyId: guest.id,
        weight: 1,
      },
      {
        expenseId: memberFee.id,
        role: "beneficiary",
        ledgerPartyId: memberA.id,
        weight: 1,
      },
    ]);

    const opContext = makeContext(memberA);
    const out = await executePlotOutings(
      opContext,
      plotOutingsInputSchema.parse({
        dateFrom: "2026-05-01",
        dateTo: "2026-05-31",
        report: "entertainment_spending",
        spendingDateBasis: "outing",
      }),
    );

    // (10000 + 1000 fee) split 1:1 between Member A and Guest = 5500, plus the
    // 201 fee assigned to Member A. The Guest-only ticket and fee are dropped.
    expect(out.entertainmentSpending!.summary.ticketsCents).toBe(5701);
    expect(out.entertainmentSpending!.summary.totalCents).toBe(5701);
    // The outing itself charges the same assigned fees to the same people.
    const costs = await loadOutingTicketCosts(ctx.db, [show.id]);
    expect(
      costs.get(`${show.id}:${memberA.id}`)?.effectiveTicketPriceCents,
    ).toBe(5701);
    expect(costs.get(`${show.id}:${guest.id}`)?.effectiveTicketPriceCents).toBe(
      10900,
    );
    expect(out.members.map((m) => m.id)).toEqual([
      parseShortcodeFor("ledgerParty", memberA.shortcode),
    ]);
  });
});
