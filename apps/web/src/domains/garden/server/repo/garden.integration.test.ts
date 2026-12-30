import { gardenEntryCreateInput } from "@cubby/schemas/entity-contracts/gardenEntry";
import { plantingCreateInput } from "@cubby/schemas/entity-contracts/planting";
import { imageShortcode } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergeProducts } from "~/domains/product/server/repo/merge";
import { unwrapDb } from "~/server/db/helpers/core";
import { auditLog, entityAttachment, gardenEntry } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import {
  executeEntity,
  executeEntityMutationRead,
} from "~/server/entity-kernel/execute";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createImageFixture,
  createLocationFixture,
  createPlantFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { plantingScaffold } from "./garden";

describe("garden entry writes", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  const update = (
    id: string,
    data: Record<string, unknown>,
    entity: "gardenEntry" | "planting" = "gardenEntry",
  ) =>
    executeEntity(
      context(),
      entityCommandSchema.parse({
        action: "update",
        entity,
        id,
        data,
      }),
    );
  const create = async (data: Record<string, unknown> = {}) => {
    const bed = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: `Synthetic bed ${crypto.randomUUID()}` }),
      ctx.actor,
    );
    return executeEntityMutationRead(
      context(),
      {
        action: "create",
        entity: "gardenEntry",
        data: gardenEntryCreateInput.parse({
          locationId: bed.id,
          observedOn: "2026-10-06",
          ...data,
        }),
      },
      ["id"],
    );
  };
  const entries = () => unwrapDb(ctx.db).select().from(gardenEntry);

  it("refuses an unknown photo code and saves nothing else", async () => {
    const unknown = imageShortcode.parse("IMG-ZZZZ");
    await expect(create({ pendingImageIds: [unknown] })).rejects.toMatchObject({
      reason: "IMAGE_NOT_FOUND",
    });
    expect(await entries()).toEqual([]);

    const photo = await createImageFixture(ctx.db, "garden-entry-photo");
    const { item } = await create({ pendingImageIds: [photo.shortcode] });
    for (const edit of ["pendingImageIds", "removeImageIds", "imageOrder"])
      await expect(
        update(item.id, { notes: "Not saved", [edit]: [unknown] }),
      ).rejects.toMatchObject({ reason: "IMAGE_NOT_FOUND" });
    expect(await entries()).toMatchObject([{ notes: null }]);
    expect(
      await unwrapDb(ctx.db)
        .select({
          imageId: entityAttachment.imageId,
          deletedAt: entityAttachment.deletedAt,
        })
        .from(entityAttachment),
    ).toEqual([{ imageId: photo.id, deletedAt: null }]);
  });

  it("records a planting-only edit in history and as an update", async () => {
    const crop = await createPlantFixture(
      ctx.db,
      { name: "Synthetic basil" },
      ctx.actor,
    );
    const planting = await executeEntityMutationRead(
      context(),
      {
        action: "create",
        entity: "planting",
        data: plantingCreateInput.parse({ plantId: crop.id }),
      },
      ["id"],
    );
    const { item } = await create();
    const [before] = await entries();
    await update(item.id, { plantingIds: [planting.item.id] });
    // The same set again is not a change.
    await update(item.id, { plantingIds: [planting.item.id] });
    const [after] = await entries();
    expect(after!.updatedAt.getTime()).toBeGreaterThan(
      before!.updatedAt.getTime(),
    );
    const history = await unwrapDb(ctx.db)
      .select({ action: auditLog.action, changes: auditLog.changes })
      .from(auditLog)
      .where(eq(auditLog.entityId, after!.id));
    expect(history.filter(({ action }) => action === "update")).toEqual([
      {
        action: "update",
        changes: { plantingIds: { from: [], to: [planting.item.id] } },
      },
    ]);
  });

  it("asks for a new status suggestion when a planting's dates move", async () => {
    const crop = await createPlantFixture(
      ctx.db,
      { name: "Synthetic thyme" },
      ctx.actor,
    );
    const { item } = await executeEntityMutationRead(
      context(),
      {
        action: "create",
        entity: "planting",
        data: plantingCreateInput.parse({ plantId: crop.id }),
      },
      ["id"],
    );
    const queue = captureBackgroundQueue();
    try {
      await update(item.id, { transplantedOn: "2026-05-02" }, "planting");
      expect(queue.messages).toContainEqual(
        expect.objectContaining({ kind: "field_fill", entity: "planting" }),
      );
    } finally {
      queue.restore();
    }
  });

  it("keeps naming a source Product that was merged away, and refuses to save on it", async () => {
    const [crop, other] = await Promise.all(
      ["Synthetic sage", "Synthetic mint"].map((name) =>
        createPlantFixture(ctx.db, { name }, ctx.actor),
      ),
    );
    const [keeper, source] = await Promise.all(
      ["Synthetic keeper packet", "Synthetic source packet"].map((name) =>
        createProductFixture(
          ctx.db,
          makeProductInput({ name, categoryId: null }),
          ctx.actor,
        ),
      ),
    );
    const { item } = await executeEntityMutationRead(
      context(),
      {
        action: "create",
        entity: "planting",
        data: plantingCreateInput.parse({
          plantId: crop!.id,
          sourceProductId: source!.id,
        }),
      },
      ["id"],
    );
    await mergeProducts(
      ctx.db,
      { keepId: keeper!.id, mergeIds: [source!.id] },
      ctx.actor,
    );
    const shown = {
      plantId: crop!.id,
      sourceProductId: source!.id,
      sourceProductName: "Synthetic source packet",
    };
    const shownNow = async () =>
      (await plantingScaffold.get(ctx.db, [item.id])).data[0];
    expect(await shownNow()).toMatchObject(shown);
    await expect(
      update(item.id, { plantId: other!.id }, "planting"),
    ).rejects.toMatchObject({ reason: "REFERENCED_RECORD_MISSING" });
    expect(await shownNow()).toMatchObject(shown);
  });
});
