import {
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { qualitySnapshot } from "~/server/db/schema";
import { qualityDerivedComputes } from "~/server/generic/data-quality/repo/derived";
import { catchUpDerivedPage } from "~/server/generic/derived/service/catch-up";
import {
  publishQualityFixtures,
  publishAllQualityFixtures,
} from "~/server/testing/quality.fixtures";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";

import { readRecordWorkQueueWith, readWorkCausesWith } from "./work-queue";

describe("Work quality coverage", () => {
  const ctx = withTestDb();
  it("routes each open evaluator check once for its owning entity", async () => {
    const { sources } = await workQueueComposition();
    for (const entity of scoredEntities) {
      const declared = sources
        .filter(
          (source) =>
            source.entity === entity && !source.id.startsWith("waiting:"),
        )
        .flatMap((source) =>
          source.reasons.flatMap((reason) =>
            reason.check ? [reason.check] : [],
          ),
        );
      expect(
        declared
          .filter((check) =>
            dataChecksByEntity[entity].options.some((key) => key === check),
          )
          .sort(),
      ).toEqual([...dataChecksByEntity[entity].options].sort());
    }
  });
  it("plans every quality source in member and household summaries", async () => {
    const composition = await workQueueComposition();
    const sources = composition.sources.filter(
      (source) =>
        source.id.startsWith("quality:") || source.id.startsWith("waiting:"),
    );
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Other member",
      kind: "member",
    });
    await publishAllQualityFixtures(ctx.db);
    for (const memberOnly of [true, false]) {
      const page = await readWorkCausesWith(
        ctx.db,
        { ...composition, sources },
        { memberPartyId: member.id, memberOnly, input: {} },
      );
      expect(page.causes).toContainEqual(
        expect.objectContaining({
          source: "quality:ledgerParty",
          count: memberOnly ? 1 : 2,
        }),
      );
      expect(page.coverage.incompleteSources).toEqual([]);
      expect(page.partialReason).toBeFalsy();
    }
  });

  it("matches live gaps across pages, treating an old publication as unavailable", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic gardener",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const plant = await insertFieldsFixture(ctx.db, "plant", {
      name: "Synthetic plant",
    });
    const rows = await Promise.all(
      (["growing", "finished", "growing"] as const).map((status) =>
        insertFieldsFixture(ctx.db, "planting", { plantId: plant.id, status }),
      ),
    );
    await publishQualityFixtures(ctx.db, "planting");
    const composition = await workQueueComposition();
    const read = { memberPartyId: member.id, memberOnly: true };
    const reason = "planting_location";
    const page = (cause?: string, cursor?: string) =>
      readWorkCausesWith(ctx.db, composition, {
        ...read,
        input: { reason, cause, cursor, limit: 1 },
      });
    const summary = await page();
    expect(summary.causes).toMatchObject([{ count: 3 }]);
    const cause = summary.causes[0]!.key;
    const seen = new Set();
    let cursor: string | undefined;
    do {
      const result = await page(cause, cursor);
      expect(result.items).toHaveLength(1);
      const row = result.items[0]!;
      expect(seen.has(row.id)).toBe(false);
      seen.add(row.id);
      const record = await readRecordWorkQueueWith(ctx.db, composition, {
        ...read,
        id: row.id!,
      });
      const live = record.items.find((item) => item.key === row.key);
      expect(live?.gaps.map((g) => g.check).sort()).toEqual(
        row.gaps.map((g) => g.check).sort(),
      );
      expect(row.reasonKeys).toContain(reason);
      expect(row.reasonKeys.includes("planting_finished")).toBe(
        row.id === rows[1]!.shortcode,
      );
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.size).toBe(3);
    await getDb(ctx.db)
      .update(qualitySnapshot)
      .set({ rulesVersion: 0 })
      .where(eq(qualitySnapshot.entityId, rows[0]!.id));
    const stale = await page();
    expect(stale.causes).toMatchObject([
      { count: null, partialReason: "incomplete_sources" },
    ]);
    expect(stale.coverage.incompleteSources).toMatchObject([{ count: 1 }]);
    const claim: DirectPageClaim = {
      deadline: new Date(Date.now() + 60_000),
      signal: new AbortController().signal,
      renew: async () => true,
      fence: async () => {},
      fenced: (work) => withTransactionDatabase(ctx.db, work),
    };
    const refresh = () =>
      catchUpDerivedPage(
        ctx.db,
        qualityDerivedComputes,
        {
          phase: "quality",
          qualityKind: "planting",
        },
        claim,
      );
    const next = await refresh();
    expect(next.cursor).toMatchObject({ processed: 1 });
    expect((await page()).causes[0]?.count).toBeNull();
    if (!next.publish) throw new Error("Expected a quality publication");
    await claim.fenced(next.publish);
    expect((await page()).causes).toMatchObject([{ count: 3 }]);
    expect((await refresh()).cursor).toMatchObject({ processed: 0 });
    // An older Worker must not overwrite a publication from a newer release.
    await getDb(ctx.db)
      .update(qualitySnapshot)
      .set({ rulesVersion: 2 })
      .where(eq(qualitySnapshot.entityId, rows[0]!.id));
    await claim.fenced(next.publish);
    expect((await page()).causes[0]?.count).toBeNull();
    expect((await refresh()).cursor).toMatchObject({ processed: 0 });
    for (const daily of [true, false]) {
      const lastSearch = await catchUpDerivedPage(
        ctx.db,
        qualityDerivedComputes,
        {
          phase: "search",
          kindIndex: 1000,
          daily,
        },
        claim,
      );
      expect(lastSearch.done).toBe(!daily);
      expect(lastSearch.cursor).toMatchObject({
        phase: daily ? "quality" : "search",
      });
    }
  });
});
