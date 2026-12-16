import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { asc, eq } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { unwrapDb } from "~/server/db/helpers/core";
import { entityAttachment, image } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import {
  executeEntity,
  executeEntityMutationRead,
} from "~/server/entity-kernel/execute";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createImageFixture } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

/**
 * Plant adopts a gallery by declaration alone: `images.storage: "gallery"`
 * derives its attachment edge and delete policy, and its ordinary stored
 * writers sync the gallery with no Plant-specific image code.
 */
describe("plant gallery adoption", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );

  const gallery = async (plantId: string) =>
    unwrapDb(ctx.db)
      .select({
        imageId: entityAttachment.imageId,
        entityKind: entityAttachment.entityKind,
        deletedAt: entityAttachment.deletedAt,
      })
      .from(entityAttachment)
      .where(eq(entityAttachment.entityId, plantId))
      .orderBy(
        asc(entityAttachment.sortOrder),
        asc(entityAttachment.createdAt),
      );

  it("attaches, orders, detaches, and reaps photos through the kernel", async () => {
    const first = await createImageFixture(ctx.db, "plant-gallery-first");
    const second = await createImageFixture(ctx.db, "plant-gallery-second");

    const created = await executeEntityMutationRead(
      context(),
      {
        action: "create",
        entity: "plant",
        data: buildEntity("plant", {
          name: "Synthetic gallery basil",
          pendingImageIds: [first.shortcode],
        }),
      },
      ["id"],
    );
    expect(created.item).toEqual({ id: created.item.id });
    const plantId = await resolveLiveShortcode(
      ctx.db,
      created.item.id,
      "plant",
    );
    if (!plantId) throw new Error("plant did not resolve");
    expect(await gallery(plantId)).toEqual([
      { imageId: first.id, entityKind: "plant", deletedAt: null },
    ]);

    await executeEntity(
      context(),
      entityCommandSchema.parse({
        action: "update",
        entity: "plant",
        id: created.item.id,
        data: { pendingImageIds: [second.shortcode] },
      }),
    );
    // Pending images append after the existing set.
    expect((await gallery(plantId)).map((row) => row.imageId)).toEqual([
      first.id,
      second.id,
    ]);
    await executeEntity(
      context(),
      entityCommandSchema.parse({
        action: "update",
        entity: "plant",
        id: created.item.id,
        data: { imageOrder: [second.shortcode, first.shortcode] },
      }),
    );
    expect((await gallery(plantId)).map((row) => row.imageId)).toEqual([
      second.id,
      first.id,
    ]);

    const detached = await executeEntityMutationRead(
      context(),
      {
        action: "update",
        entity: "plant",
        id: parseShortcodeFor("plant", created.item.id),
        data: { removeImageIds: [first.shortcode] },
      },
      ["id"],
    );
    expect(detached.item).toEqual({ id: created.item.id });
    expect(
      (await gallery(plantId))
        .filter((row) => row.deletedAt === null)
        .map((row) => row.imageId),
    ).toEqual([second.id]);
    // An image nothing else references is reaped with its last attachment.
    expect(
      await unwrapDb(ctx.db).select().from(image).where(eq(image.id, first.id)),
    ).toEqual([]);

    await executeEntity(
      context(),
      entityCommandSchema.parse({
        action: "delete",
        entity: "plant",
        ids: [created.item.id],
      }),
    );
    // The derived delete policy drops the association and reaps the image.
    expect(await gallery(plantId)).toEqual([]);
    expect(
      await unwrapDb(ctx.db)
        .select()
        .from(image)
        .where(eq(image.id, second.id)),
    ).toEqual([]);
  });
});
