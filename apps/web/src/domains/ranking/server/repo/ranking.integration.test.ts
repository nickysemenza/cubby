import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  computeRanking,
  concertInstant,
  showSortKey,
} from "~/domains/ranking/lib/compute-ranking";
import { SESSION_GAP_MS } from "~/domains/ranking/lib/insights";
import {
  applyRecencyToStars,
  starsFromTheta,
} from "~/domains/ranking/lib/scale";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  outingAttendance,
  outingSet,
  outingSetAttendance,
} from "~/server/db/schema";

import {
  loadComparisonRows,
  recordRankingComparison,
  undoRankingComparison,
} from "./comparisons";
import { createRankingFitCache, rankingLeaderboard } from "./ranking";
import { loadShowTargets } from "./show-targets";

describe("ranking show attendance and fixed clock parity", () => {
  const ctx = withTestDb();

  it("requires live member set attendance on mixed festivals and same-member published outing for publishedOnly", async () => {
    const memberA = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Alpha",
      kind: "member",
    });
    const memberB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member Beta",
      kind: "member",
    });

    const festival = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic Mixed Festival",
      kind: "festival",
      startDate: "2024-03-01",
    });
    const privateConcert = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic Private Show",
      kind: "concert",
      startDate: "2024-04-01",
    });
    const deletedPublishedConcert = await insertFieldsFixture(
      ctx.db,
      "outing",
      {
        name: "Synthetic Deleted Publish Show",
        kind: "concert",
        startDate: "2024-05-01",
      },
    );
    const publicSoloConcert = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic Public Solo Show",
      kind: "concert",
      startDate: "2024-06-01",
    });

    const db = getDb(ctx.db);
    const insertedSets = await db
      .insert(outingSet)
      .values([
        {
          outingId: festival.id,
          date: "2024-03-01",
          sortOrder: 0,
          setType: "live",
          publicSlug: "synthetic-fest-a",
        },
        {
          outingId: festival.id,
          date: "2024-03-01",
          sortOrder: 1,
          setType: "live",
          publicSlug: "synthetic-fest-b-only",
        },
        {
          outingId: festival.id,
          date: "2024-03-01",
          sortOrder: 2,
          setType: "live",
          publicSlug: "synthetic-fest-deleted-att",
        },
        {
          outingId: festival.id,
          date: "2024-03-01",
          sortOrder: 3,
          setType: "live",
          placeholderLabel: "TBA",
        },
        {
          outingId: privateConcert.id,
          date: "2024-04-01",
          sortOrder: 0,
          setType: "live",
          publicSlug: "synthetic-private-set",
        },
        {
          outingId: deletedPublishedConcert.id,
          date: "2024-05-01",
          sortOrder: 0,
          setType: "live",
          publicSlug: "synthetic-deleted-pub-set",
        },
        {
          outingId: publicSoloConcert.id,
          date: "2024-06-01",
          sortOrder: 0,
          setType: "live",
          publicSlug: "synthetic-public-solo",
        },
      ])
      .returning({ id: outingSet.id });

    const [
      festSetA,
      festSetBOnly,
      festSetDeletedAtt,
      festPlaceholder,
      privateSet,
      deletedPubSet,
      publicSoloSet,
    ] = insertedSets;
    if (
      !festSetA ||
      !festSetBOnly ||
      !festSetDeletedAtt ||
      !festPlaceholder ||
      !privateSet ||
      !deletedPubSet ||
      !publicSoloSet
    ) {
      throw new Error("Expected seeded OutingSet fixtures");
    }

    await db.insert(outingAttendance).values([
      // Both members attended and published the parent festival.
      { outingId: festival.id, ledgerPartyId: memberA.id, publishToSite: true },
      { outingId: festival.id, ledgerPartyId: memberB.id, publishToSite: true },
      // Member A kept this outing private even though Member B published it.
      {
        outingId: privateConcert.id,
        ledgerPartyId: memberA.id,
        publishToSite: false,
      },
      {
        outingId: privateConcert.id,
        ledgerPartyId: memberB.id,
        publishToSite: true,
      },
      // Member A's published outing attendance was soft-deleted.
      {
        outingId: deletedPublishedConcert.id,
        ledgerPartyId: memberA.id,
        publishToSite: true,
        deletedAt: new Date("2024-05-02T00:00:00Z"),
      },
      // Member A attended and published the solo show.
      {
        outingId: publicSoloConcert.id,
        ledgerPartyId: memberA.id,
        publishToSite: true,
      },
    ]);

    await db.insert(outingSetAttendance).values([
      { outingSetId: festSetA.id, ledgerPartyId: memberA.id, rating: "8.0" },
      {
        outingSetId: festSetBOnly.id,
        ledgerPartyId: memberB.id,
        rating: "7.5",
      },
      {
        outingSetId: festSetDeletedAtt.id,
        ledgerPartyId: memberA.id,
        rating: "6.5",
        deletedAt: new Date("2024-03-02T00:00:00Z"),
      },
      {
        outingSetId: festPlaceholder.id,
        ledgerPartyId: memberA.id,
        rating: "5.0",
      },
      { outingSetId: privateSet.id, ledgerPartyId: memberA.id, rating: "9.0" },
      {
        outingSetId: deletedPubSet.id,
        ledgerPartyId: memberA.id,
        rating: "6.0",
      },
      {
        outingSetId: publicSoloSet.id,
        ledgerPartyId: memberA.id,
        rating: "7.0",
      },
    ]);

    const allTargetsA = await loadShowTargets(ctx.db, memberA.id, {
      publishedOnly: false,
    });
    expect(allTargetsA.map((target) => target.id).toSorted()).toEqual(
      [
        festSetA.id,
        privateSet.id,
        deletedPubSet.id,
        publicSoloSet.id,
      ].toSorted(),
    );

    const publishedTargetsA = await loadShowTargets(ctx.db, memberA.id, {
      publishedOnly: true,
    });
    expect(publishedTargetsA.map((target) => target.id).toSorted()).toEqual(
      [festSetA.id, publicSoloSet.id].toSorted(),
    );

    const actorA = { actorLedgerPartyShortcode: memberA.shortcode };
    const t1 = new Date("2024-07-01T10:00:00Z");
    const t2 = new Date(t1.getTime() + SESSION_GAP_MS + 60_000);
    const fixedClock = new Date("2024-08-01T12:00:00Z");

    await recordRankingComparison(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        targetAId: festSetA.id,
        targetBId: publicSoloSet.id,
        outcome: "a",
        isRecheck: false,
        idempotencyKey: "synthetic-pub-1",
        createdAt: t1,
      },
      actorA,
      fixedClock,
    );
    await recordRankingComparison(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        targetAId: festSetA.id,
        targetBId: privateSet.id,
        outcome: "b",
        isRecheck: false,
        idempotencyKey: "synthetic-priv-1",
        createdAt: t1,
      },
      actorA,
      fixedClock,
    );
    await recordRankingComparison(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        targetAId: festSetA.id,
        targetBId: festSetBOnly.id,
        outcome: "b",
        isRecheck: false,
        idempotencyKey: "synthetic-unattended-1",
        createdAt: t1,
      },
      actorA,
      fixedClock,
    );

    const cache = createRankingFitCache(8);
    const pubBeforePrivateVote = await rankingLeaderboard(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        recipePool: "tried",
        includeComedy: false,
        includeRecency: true,
        publishedOnly: true,
        asOf: fixedClock,
      },
      actorA,
      { cache },
    );

    expect(
      pubBeforePrivateVote.entries.map((entry) => entry.target.id).toSorted(),
    ).toEqual([festSetA.id, publicSoloSet.id].toSorted());
    expect(pubBeforePrivateVote.stats.activeComparisons).toBe(1);
    expect(pubBeforePrivateVote.recentComparisons).toHaveLength(1);

    // A new private comparison must not alter the publishedOnly leaderboard or revision.
    await recordRankingComparison(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        targetAId: privateSet.id,
        targetBId: deletedPubSet.id,
        outcome: "a",
        isRecheck: false,
        idempotencyKey: "synthetic-priv-2",
        createdAt: t2,
      },
      actorA,
      fixedClock,
    );

    const pubAfterPrivateVote = await rankingLeaderboard(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        recipePool: "tried",
        includeComedy: false,
        includeRecency: true,
        publishedOnly: true,
        asOf: fixedClock,
      },
      actorA,
      { cache },
    );
    expect(pubAfterPrivateVote).toEqual(pubBeforePrivateVote);

    // Fixed clock parity: full leaderboard matches pure computeRanking at the same asOf.
    const fullLeaderboard = await rankingLeaderboard(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        recipePool: "tried",
        includeComedy: false,
        includeRecency: true,
        publishedOnly: false,
        asOf: fixedClock,
      },
      actorA,
      { cache },
    );
    const storedRows = await loadComparisonRows(
      ctx.db,
      [memberA.id],
      "outing_sets:shows",
    );
    const pureComputation = computeRanking({
      targets: allTargetsA,
      comparisons: storedRows,
      rankedFitIds: allTargetsA.map((target) => target.fitId),
      sortKey: showSortKey(allTargetsA, fixedClock, true),
    });
    for (const entry of fullLeaderboard.entries) {
      const target = allTargetsA.find((item) => item.id === entry.target.id);
      if (!target || target.date === null)
        throw new Error(`missing target ${entry.target.id}`);
      const fitItem = pureComputation.fit.items.get(target.fitId);
      const expectedTheta = fitItem?.theta ?? target.seedTheta;
      const expectedStars = starsFromTheta(expectedTheta);
      expect(entry.theta).toBe(expectedTheta);
      expect(entry.rank).toBe(pureComputation.ranks.get(target.fitId));
      expect(entry.stars).toBe(expectedStars);
      expect(entry.displayStars).toBe(
        applyRecencyToStars(
          expectedStars,
          concertInstant(target.date),
          fixedClock,
        ),
      );
    }

    // Recording then undoing a published comparison invalidates and changes revision.
    const pubVote = await recordRankingComparison(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        targetAId: publicSoloSet.id,
        targetBId: festSetA.id,
        outcome: "a",
        isRecheck: true,
        idempotencyKey: "synthetic-pub-2",
        createdAt: t2,
      },
      actorA,
      fixedClock,
    );
    const pubAfterSecondVote = await rankingLeaderboard(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        recipePool: "tried",
        includeComedy: false,
        includeRecency: true,
        publishedOnly: true,
        asOf: fixedClock,
      },
      actorA,
      { cache },
    );
    expect(pubAfterSecondVote.revision).not.toBe(pubBeforePrivateVote.revision);
    expect(pubAfterSecondVote.stats.activeComparisons).toBe(2);

    await undoRankingComparison(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        comparisonId: pubVote.id,
      },
      actorA,
      fixedClock,
    );
    const pubAfterUndo = await rankingLeaderboard(
      ctx.db,
      {
        scope: "outing_sets:shows",
        ledgerPartyId: memberA.shortcode,
        recipePool: "tried",
        includeComedy: false,
        includeRecency: true,
        publishedOnly: true,
        asOf: fixedClock,
      },
      actorA,
      { cache },
    );
    expect(pubAfterUndo.stats.activeComparisons).toBe(1);
    expect(pubAfterUndo.revision).not.toBe(pubAfterSecondVote.revision);
  });
});
