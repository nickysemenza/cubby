import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import {
  raceUniqueInsert,
  TEST_HOME_ID,
  withTestDb,
} from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { decision, location } from "~/server/db/schema";
import {
  createLocationFixture,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";

import {
  ensureGlobalUnknownLocation,
  promoteSurvivingChildren,
  updateLocation,
  updateLocationAiDescription,
} from "./crud";

describe("location write integrity", () => {
  const ctx = withTestDb();
  const add = (name: string) =>
    createLocationFixture(ctx.db, makeLocationInput({ name }), ctx.actor);

  it("serializes inverse reparenting before reading ancestry", async () => {
    const first = await add("Synthetic room A");
    const second = await add("Synthetic room B");

    const { loser } = await raceUniqueInsert(ctx, {
      winner: ({ markWinnerReady, releaseSignal }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await updateLocation(
            tx,
            first.entityId,
            { parentId: second.id },
            ctx.actor,
          );
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        updateLocation(
          ctx.db,
          second.entityId,
          { parentId: first.id },
          ctx.actor,
        ).then(
          () => null,
          (error: unknown) => error,
        ),
    });

    expect(loser).toMatchObject({ reason: "LOCATION_CYCLE_DETECTED" });
  });

  it("promotes a surviving child to Home when all ancestors in a loop are deleted", async () => {
    const first = await add("Synthetic legacy room");
    const second = await add("Synthetic legacy shelf");
    const child = await add("Synthetic surviving bin");
    const db = getDb(ctx.db);
    await db
      .update(location)
      .set({ parentId: second.entityId })
      .where(eq(location.id, first.entityId));
    await db
      .update(location)
      .set({ parentId: first.entityId })
      .where(eq(location.id, second.entityId));
    await db
      .update(location)
      .set({ parentId: first.entityId })
      .where(eq(location.id, child.entityId));

    await db.transaction((tx) =>
      promoteSurvivingChildren(tx, [first.entityId, second.entityId]),
    );

    const [saved] = await db
      .select({ parentId: location.parentId })
      .from(location)
      .where(eq(location.id, child.entityId));
    expect(saved?.parentId).toBe(TEST_HOME_ID);
  });

  it("keeps manual description when the requested removed image is already missing", async () => {
    const shelf = await add("Synthetic described shelf");
    await updateLocationAiDescription(
      ctx.db,
      shelf.entityId,
      "Manual shelf description",
      ctx.actor,
    );

    await updateLocation(
      ctx.db,
      shelf.entityId,
      { removeImageIds: [parseShortcodeFor("image", "IMG-2345")] },
      ctx.actor,
    );

    const saved = await getDb(ctx.db)
      .select({ kind: decision.kind, value: decision.value })
      .from(decision)
      .where(eq(decision.subject, `location-description/${shelf.entityId}`));
    expect(saved).toEqual([{ kind: "set", value: "Manual shelf description" }]);
  });

  it("reuses the live parking location despite a case difference", async () => {
    const existing = await add("unknown");
    const read = await ensureGlobalUnknownLocation(ctx.db, ctx.actor);
    expect(read.id).toBe(existing.id);
  });
});
