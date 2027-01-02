import { parseShortcodeFor, type PlaceId } from "@cubby/schemas/identifiers";
import { MAX_PLACE_TREE_DEPTH } from "@cubby/schemas/outing-fields";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { place } from "~/server/db/schema";

import { mergePlaces } from "./place";

describe("mergePlaces", () => {
  const ctx = withTestDb();

  it("reparents live children of a merged loser chain near MAX_PLACE_TREE_DEPTH without spurious depth failure", async () => {
    // Build a chain of depth MAX_PLACE_TREE_DEPTH - 2 ending at `keep`.
    let parentId: PlaceId | null = null;
    for (let depth = 0; depth < MAX_PLACE_TREE_DEPTH - 2; depth += 1) {
      const node: { id: PlaceId } = await insertFieldsFixture(ctx.db, "place", {
        name: `Synthetic Keep Ancestor ${depth}`,
        ...(parentId ? { parentPlaceId: parentId } : {}),
      });
      parentId = node.id;
    }
    const keep = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Keep Venue",
      ...(parentId ? { parentPlaceId: parentId } : {}),
    });

    // Build a chain of 3 losers -> 1 live child. Merging all 3 losers into keep
    // makes `child` a direct child of `keep` (total depth = MAX_PLACE_TREE_DEPTH),
    // which is valid once losers are detached.
    const loser1 = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Loser 1",
    });
    const loser2 = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Loser 2",
      parentPlaceId: loser1.id,
    });
    const loser3 = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Loser 3",
      parentPlaceId: loser2.id,
    });
    const liveChild = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Live Stage",
      parentPlaceId: loser3.id,
    });

    await mergePlaces(
      ctx.db,
      {
        keepId: parseShortcodeFor("place", keep.shortcode),
        mergeIds: [
          parseShortcodeFor("place", loser1.shortcode),
          parseShortcodeFor("place", loser2.shortcode),
          parseShortcodeFor("place", loser3.shortcode),
        ],
      },
      ctx.actor,
    );

    const [childAfter] = await getDb(ctx.db)
      .select({ parentPlaceId: place.parentPlaceId })
      .from(place)
      .where(eq(place.id, liveChild.id));
    expect(childAfter?.parentPlaceId).toBe(keep.id);
  });

  it("deduplicates merged aliases case-insensitively", async () => {
    const keep = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Cafe",
      aliases: ["Corner Cafe"],
    });
    const loser = await insertFieldsFixture(ctx.db, "place", {
      name: "corner cafe",
      aliases: ["SYNTHETIC CAFE", "Old Hall", "old hall"],
    });

    await mergePlaces(
      ctx.db,
      {
        keepId: parseShortcodeFor("place", keep.shortcode),
        mergeIds: [parseShortcodeFor("place", loser.shortcode)],
      },
      ctx.actor,
    );

    const [keepAfter] = await getDb(ctx.db)
      .select({ aliases: place.aliases })
      .from(place)
      .where(eq(place.id, keep.id));
    expect(keepAfter?.aliases).toEqual(["Corner Cafe", "Old Hall"]);
  });
});
