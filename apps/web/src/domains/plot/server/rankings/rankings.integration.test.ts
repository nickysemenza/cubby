import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { plotRankingsInputSchema } from "@cubby/schemas/plot";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordRankingComparison } from "~/domains/ranking/server/repo/comparisons";
import {
  createRankingFitCache,
  rankingConsensus,
  rankingLeaderboard,
} from "~/domains/ranking/server/repo/ranking";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  mealRecipe,
  mealRecipePortion,
  outingAttendance,
  outingSet,
  outingSetAttendance,
} from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotRankings } from "./index";

describe("executePlotRankings integration parity", () => {
  const ctx = withTestDb();

  it("enforces live set attendance on mixed festivals and matches canonical leaderboard and consensus", async () => {
    const memberA = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Alpha",
      kind: "member",
    });
    const memberB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Beta",
      kind: "member",
    });
    const memberAShortcode = parseShortcodeFor(
      "ledgerParty",
      memberA.shortcode,
    );
    const memberBShortcode = parseShortcodeFor(
      "ledgerParty",
      memberB.shortcode,
    );

    const festival = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic Mixed Festival",
      kind: "festival",
      startDate: "2026-03-01",
    });

    const db = getDb(ctx.db);
    const [setA, setShared, setBOnly, setDeletedAtt, setPlaceholder] = await db
      .insert(outingSet)
      .values([
        {
          outingId: festival.id,
          date: "2026-03-01",
          sortOrder: 0,
          setType: "live",
          publicSlug: "synthetic-alpha-only",
        },
        {
          outingId: festival.id,
          date: "2026-03-01",
          sortOrder: 1,
          setType: "live",
          publicSlug: "synthetic-shared",
        },
        {
          outingId: festival.id,
          date: "2026-03-01",
          sortOrder: 2,
          setType: "live",
          publicSlug: "synthetic-beta-only",
        },
        {
          outingId: festival.id,
          date: "2026-03-01",
          sortOrder: 3,
          setType: "live",
          publicSlug: "synthetic-deleted-att",
        },
        {
          outingId: festival.id,
          date: "2026-03-01",
          sortOrder: 4,
          setType: "live",
          placeholderLabel: "TBA",
        },
      ])
      .returning({ id: outingSet.id });

    if (!setA || !setShared || !setBOnly || !setDeletedAtt || !setPlaceholder) {
      throw new Error("Expected seeded OutingSet fixtures");
    }

    // Member A attended the whole festival, but only saw setA and setShared.
    // Member B has no outingAttendance row at all, only live set attendance on setShared and setBOnly.
    await db.insert(outingAttendance).values([
      {
        outingId: festival.id,
        ledgerPartyId: memberA.id,
        publishToSite: true,
      },
    ]);
    await db.insert(outingSetAttendance).values([
      { outingSetId: setA.id, ledgerPartyId: memberA.id, rating: "9.0" },
      { outingSetId: setShared.id, ledgerPartyId: memberA.id, rating: "7.5" },
      {
        outingSetId: setDeletedAtt.id,
        ledgerPartyId: memberA.id,
        rating: "6.0",
        deletedAt: new Date("2026-03-02T00:00:00Z"),
      },
      {
        outingSetId: setPlaceholder.id,
        ledgerPartyId: memberA.id,
        rating: "5.0",
      },
      { outingSetId: setShared.id, ledgerPartyId: memberB.id, rating: "8.0" },
      { outingSetId: setBOnly.id, ledgerPartyId: memberB.id, rating: "6.5" },
    ]);

    const asOf = new Date("2026-04-01T18:00:00.000Z");
    await recordRankingComparison(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberAShortcode,
        targetAId: setA.id,
        targetBId: setShared.id,
        outcome: "a",
        isRecheck: false,
        idempotencyKey: "syn-fest-a-1",
        createdAt: new Date("2026-03-10T18:00:00.000Z"),
      },
      { actorLedgerPartyShortcode: memberAShortcode },
      asOf,
    );
    await recordRankingComparison(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberBShortcode,
        targetAId: setShared.id,
        targetBId: setBOnly.id,
        outcome: "a",
        isRecheck: false,
        idempotencyKey: "syn-fest-b-1",
        createdAt: new Date("2026-03-11T18:00:00.000Z"),
      },
      { actorLedgerPartyShortcode: memberBShortcode },
      asOf,
    );

    const context = {
      db: ctx.db,
      currentParty: async () => ({
        id: memberA.id,
        shortcode: memberAShortcode,
        name: memberA.name,
      }),
    } as unknown as AuthenticatedOperationContext;

    const plotResult = await executePlotRankings(
      context,
      plotRankingsInputSchema.parse({
        scope: "outing_sets:shows",
        dateFrom: "2026-01-01",
        dateTo: "2026-04-01",
        includeComedy: false,
        includeRecency: false,
        minComparisonsPerMember: 1,
      }),
      { now: asOf },
    );

    const canonicalLeaderboard = await rankingLeaderboard(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberAShortcode,
        recipePool: "tried",
        includeComedy: false,
        includeRecency: false,
        publishedOnly: false,
        asOf,
      },
      { actorLedgerPartyShortcode: memberAShortcode },
      { cache: createRankingFitCache(), now: asOf },
    );

    const canonicalConsensus = await rankingConsensus(
      ctx.db,
      {
        scope: "outing_sets:shows",
        recipePool: "tried",
        includeComedy: false,
        minComparisonsPerMember: 1,
      },
      { now: asOf },
    );

    // Plot eligible targets must NOT leak unattended festival sets, deleted attendance, or placeholders.
    expect(plotResult.evolution.tracks.map((t) => t.target.id)).toEqual(
      canonicalLeaderboard.entries.map((e) => e.target.id),
    );
    expect(
      plotResult.evolution.tracks.map((t) => t.target.id).toSorted(),
    ).toEqual([setA.id, setShared.id].toSorted());

    // Personal fitted ranks and comparisons match canonical leaderboard.
    for (const entry of canonicalLeaderboard.entries) {
      const track = plotResult.evolution.tracks.find(
        (t) => t.target.id === entry.target.id,
      );
      expect(track).toBeDefined();
      expect(track!.currentRank).toBe(entry.rank);
      expect(track!.comparisons).toBe(entry.comparisons);
      expect(track!.wins).toBe(entry.wins);
      expect(track!.losses).toBe(entry.losses);
    }

    // Consensus pool matches canonical rankingConsensus (only setShared is attended by both voters).
    const plotConsensusRows = plotResult.methodComparison.rows.filter(
      (r) => r.consensusRank !== null,
    );
    expect(plotConsensusRows.map((r) => r.target.id)).toEqual(
      canonicalConsensus.entries.map((e) => e.target.id),
    );
    expect(plotConsensusRows.map((r) => r.target.id)).toEqual([setShared.id]);
    expect(
      plotResult.methodComparison.coverage.participatingMembers.map(
        (m) => m.id,
      ),
    ).toEqual(
      canonicalConsensus.participatingMembers.map((m) => m.ledgerPartyId),
    );
  });

  it("matches canonical recipe pools (tried vs all) and excludes skipped/future portions from retrospective eligibility", async () => {
    const memberA = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Eater Alpha",
      kind: "member",
    });
    const memberB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Eater Beta",
      kind: "member",
    });
    const memberAShortcode = parseShortcodeFor(
      "ledgerParty",
      memberA.shortcode,
    );
    const memberBShortcode = parseShortcodeFor(
      "ledgerParty",
      memberB.shortcode,
    );

    const recOne = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic Stew",
    });
    const recTwo = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic Noodles",
    });
    const recThree = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic Future Pie",
    });

    const mealSkipped = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-01-10",
      mealType: "dinner",
    });
    const mealLoggedOne = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-04-01",
      mealType: "dinner",
    });
    const mealLoggedTwo = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-05-01",
      mealType: "dinner",
    });
    const mealFuture = await insertFieldsFixture(ctx.db, "meal", {
      date: "2026-07-01",
      mealType: "dinner",
    });

    const db = getDb(ctx.db);
    const [mrSkipped, mrLoggedOne, mrLoggedTwo, mrFuture] = await db
      .insert(mealRecipe)
      .values([
        { mealId: mealSkipped.id, recipeId: recOne.id, sortOrder: 0 },
        { mealId: mealLoggedOne.id, recipeId: recOne.id, sortOrder: 0 },
        { mealId: mealLoggedTwo.id, recipeId: recTwo.id, sortOrder: 0 },
        { mealId: mealFuture.id, recipeId: recThree.id, sortOrder: 0 },
      ])
      .returning({ id: mealRecipe.id });

    if (!mrSkipped || !mrLoggedOne || !mrLoggedTwo || !mrFuture) {
      throw new Error("Expected seeded MealRecipe fixtures");
    }

    await db.insert(mealRecipePortion).values([
      // Member A skipped recOne on 2026-01-10, then actually ate it on 2026-04-01.
      {
        mealId: mealSkipped.id,
        mealRecipeId: mrSkipped.id,
        ledgerPartyId: memberA.id,
        amountValue: 1,
        amountUnit: "serving",
        intakeIntent: "skipped",
      },
      {
        mealId: mealLoggedOne.id,
        mealRecipeId: mrLoggedOne.id,
        ledgerPartyId: memberA.id,
        amountValue: 1,
        amountUnit: "serving",
        intakeIntent: "logged",
        confirmedAt: new Date("2026-04-01T19:00:00.000Z"),
      },
      // Member A actually ate recTwo on 2026-05-01.
      {
        mealId: mealLoggedTwo.id,
        mealRecipeId: mrLoggedTwo.id,
        ledgerPartyId: memberA.id,
        amountValue: 1,
        amountUnit: "serving",
        intakeIntent: "logged",
        confirmedAt: new Date("2026-05-01T19:00:00.000Z"),
      },
      // Member A only has a future planned portion for recThree on 2026-07-01.
      {
        mealId: mealFuture.id,
        mealRecipeId: mrFuture.id,
        ledgerPartyId: memberA.id,
        amountValue: 1,
        amountUnit: "serving",
        intakeIntent: "planned",
      },
      // Member B actually ate recOne and recTwo.
      {
        mealId: mealLoggedOne.id,
        mealRecipeId: mrLoggedOne.id,
        ledgerPartyId: memberB.id,
        amountValue: 1,
        amountUnit: "serving",
        intakeIntent: "logged",
        confirmedAt: new Date("2026-04-01T19:00:00.000Z"),
      },
      {
        mealId: mealLoggedTwo.id,
        mealRecipeId: mrLoggedTwo.id,
        ledgerPartyId: memberB.id,
        amountValue: 1,
        amountUnit: "serving",
        intakeIntent: "logged",
        confirmedAt: new Date("2026-05-01T19:00:00.000Z"),
      },
    ]);

    const asOf = new Date("2026-06-15T18:00:00.000Z");
    const recOneSc = parseShortcodeFor("recipe", recOne.shortcode);
    const recTwoSc = parseShortcodeFor("recipe", recTwo.shortcode);
    const recThreeSc = parseShortcodeFor("recipe", recThree.shortcode);

    // Session 1 (2026-02-01): compare recTwo vs recThree (recOne only had a skipped meal on 2026-01-10!)
    await recordRankingComparison(
      ctx.db,
      {
        scope: "recipes",
        ledgerPartyId: memberAShortcode,
        targetAId: recTwoSc,
        targetBId: recThreeSc,
        outcome: "a",
        isRecheck: false,
        idempotencyKey: "syn-rec-a-1",
        createdAt: new Date("2026-02-01T18:00:00.000Z"),
      },
      { actorLedgerPartyShortcode: memberAShortcode },
      asOf,
    );
    // Session 2 (2026-05-10): compare recOne vs recTwo
    await recordRankingComparison(
      ctx.db,
      {
        scope: "recipes",
        ledgerPartyId: memberAShortcode,
        targetAId: recOneSc,
        targetBId: recTwoSc,
        outcome: "a",
        isRecheck: false,
        idempotencyKey: "syn-rec-a-2",
        createdAt: new Date("2026-05-10T18:00:00.000Z"),
      },
      { actorLedgerPartyShortcode: memberAShortcode },
      asOf,
    );
    await recordRankingComparison(
      ctx.db,
      {
        scope: "recipes",
        ledgerPartyId: memberBShortcode,
        targetAId: recTwoSc,
        targetBId: recOneSc,
        outcome: "a",
        isRecheck: false,
        idempotencyKey: "syn-rec-b-1",
        createdAt: new Date("2026-05-12T18:00:00.000Z"),
      },
      { actorLedgerPartyShortcode: memberBShortcode },
      asOf,
    );

    const context = {
      db: ctx.db,
      currentParty: async () => ({
        id: memberA.id,
        shortcode: memberAShortcode,
        name: memberA.name,
      }),
    } as unknown as AuthenticatedOperationContext;

    const assertPoolParity = async (recipePool: "tried" | "all") => {
      const plotResult = await executePlotRankings(
        context,
        plotRankingsInputSchema.parse({
          scope: "recipes",
          recipePool,
          dateFrom: "2026-01-01",
          dateTo: "2026-06-15",
          minComparisonsPerMember: 1,
        }),
        { now: asOf },
      );

      const canonicalLeaderboard = await rankingLeaderboard(
        ctx.db,
        {
          scope: "recipes",
          ledgerPartyId: memberAShortcode,
          recipePool,
          includeComedy: false,
          includeRecency: false,
          publishedOnly: false,
          asOf,
        },
        { actorLedgerPartyShortcode: memberAShortcode },
        { cache: createRankingFitCache(), now: asOf },
      );

      const canonicalConsensus = await rankingConsensus(
        ctx.db,
        {
          scope: "recipes",
          recipePool,
          includeComedy: false,
          minComparisonsPerMember: 1,
        },
        { now: asOf },
      );

      expect(plotResult.foodFavorites.items.map((i) => i.target.id)).toEqual(
        canonicalLeaderboard.entries.map((e) => e.target.id),
      );
      expect(plotResult.evolution.tracks.map((t) => t.target.id)).toEqual(
        canonicalLeaderboard.entries.map((e) => e.target.id),
      );

      const plotConsensusIds = plotResult.methodComparison.rows
        .filter((r) => r.consensusRank !== null)
        .map((r) => r.target.id)
        .toSorted();
      expect(plotConsensusIds).toEqual(
        canonicalConsensus.entries.map((e) => e.target.id).toSorted(),
      );

      return plotResult;
    };

    const triedResult = await assertPoolParity("tried");
    // Future-planned recThree is excluded from tried pool.
    expect(
      triedResult.foodFavorites.items.map((i) => i.target.id).toSorted(),
    ).toEqual([recOneSc, recTwoSc].toSorted());

    const allResult = await assertPoolParity("all");
    // Under "all", session 1 on 2026-02-01 must NOT include recOne even though it had a skipped meal on 2026-01-10.
    const recOneTrack = allResult.evolution.tracks.find(
      (t) => t.target.id === recOneSc,
    );
    expect(recOneTrack).toBeDefined();
    expect(recOneTrack!.points[0]!.inPool).toBe(false);
    expect(recOneTrack!.points[1]!.inPool).toBe(true);
  });
});
