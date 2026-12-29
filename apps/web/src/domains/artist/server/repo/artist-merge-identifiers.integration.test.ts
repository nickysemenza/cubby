import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { artist, entityExternalId, externalSource } from "~/server/db/schema";

import { mergeArtists } from "./artist";

const ctx = withTestDb();

it("refuses conflicting IDs and can retry after an explicit correction", async () => {
  const [keep, first, second] = await Promise.all(
    ["Keeper", "First", "Second"].map((name) =>
      insertFieldsFixture(ctx.db, "artist", { name, aliases: [] }),
    ),
  );
  if (!keep || !first || !second) throw new Error("Missing artist fixture");

  const db = getDb(ctx.db);
  await db
    .insert(externalSource)
    .values({ slug: "spotify", label: "Spotify" })
    .onConflictDoNothing();
  const identifier = (id: string, externalId: string) => ({
    entityKind: "artist" as const,
    entityId: parseEntityId("artist", id),
    source: "spotify",
    kind: "spotify_artist_id" as const,
    externalId,
    isPrimary: true,
  });
  await db
    .insert(entityExternalId)
    .values([
      identifier(first.id, "test-first"),
      identifier(second.id, "test-second"),
    ]);
  const merge = () =>
    mergeArtists(
      ctx.db,
      {
        keepId: parseShortcodeFor("artist", keep.shortcode),
        mergeIds: [first, second].map((row) =>
          parseShortcodeFor("artist", row.shortcode),
        ),
      },
      ctx.actor,
    );

  await expect(merge()).rejects.toThrow(
    "Resolve conflicting primary external identifiers",
  );
  const liveArtists = await db
    .select({ id: artist.id })
    .from(artist)
    .where(
      and(
        inArray(artist.id, [keep.id, first.id, second.id]),
        notDeleted(artist),
      ),
    );
  expect(liveArtists).toHaveLength(3);

  expect(
    await db
      .select()
      .from(entityExternalId)
      .where(notDeleted(entityExternalId)),
  ).toHaveLength(2);
  await db
    .update(entityExternalId)
    .set({ deletedAt: new Date() })
    .where(eq(entityExternalId.entityId, second.id));
  const merged = await merge();
  expect(merged.mergeSummary.merged).toBe(2);
  const ids = await db
    .select({
      externalId: entityExternalId.externalId,
      primary: entityExternalId.isPrimary,
    })
    .from(entityExternalId)
    .where(
      and(eq(entityExternalId.entityId, keep.id), notDeleted(entityExternalId)),
    )
    .orderBy(entityExternalId.externalId);
  expect(ids).toEqual([{ externalId: "test-first", primary: true }]);
});
