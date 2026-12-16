import type { ImageId } from "@cubby/schemas/identifiers";
import { productCreateWithInventoryInput } from "@cubby/schemas/product-capture";
import { testShortcode } from "@cubby/schemas/testing";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, isNull } from "drizzle-orm";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createLocation } from "~/domains/location/server/repo/crud";
import { createProductWithInventory } from "~/domains/product/server/repo/capture";
import { getDb } from "~/server/db/helpers/core";
import { entityAttachment, image, location } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  createImageFixture,
  makeLocationInput,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import {
  createStagedUpload,
  ONE_PIXEL_PNG,
  stubStagedUploadStorage,
} from "~/server/testing/staged-upload.fixtures";

/**
 * Every gallery write that names a client-staged upload in `pendingImageIds`
 * verifies its bytes and binds them to a server-owned key before the staged
 * row turns UPLOADED. The staged key stays writable by its presigned PUT, so
 * nothing attached may keep pointing at it.
 */
describe("staged uploads on gallery writes", () => {
  const ctx = withTestDb();
  let storage: ReturnType<typeof stubStagedUploadStorage>;
  beforeEach(() => {
    storage = stubStagedUploadStorage();
  });
  afterEach(() => storage.restore());

  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  // Commands are parsed at runtime, as the transport parses them.
  const run = (command: unknown) =>
    executeEntity(context(), entityCommandSchema.parse(command));

  const imageRow = async (id: ImageId) => {
    const [row] = await getDb(ctx.db)
      .select({
        status: image.status,
        key: image.key,
        sha256: image.sha256,
        width: image.width,
        height: image.height,
        detectedContentType: image.detectedContentType,
        renderStatus: image.renderStatus,
        storageStatus: image.storageStatus,
      })
      .from(image)
      .where(eq(image.id, id));
    return row;
  };
  const liveOwners = async (imageId: ImageId) =>
    (
      await getDb(ctx.db)
        .select({ entityKind: entityAttachment.entityKind })
        .from(entityAttachment)
        .where(
          and(
            eq(entityAttachment.imageId, imageId),
            isNull(entityAttachment.deletedAt),
          ),
        )
    ).map(({ entityKind }) => entityKind);

  const expectVerifiedCopy = async (staged: { id: ImageId; key: string }) => {
    const row = await imageRow(staged.id);
    expect(row).toMatchObject({
      status: "UPLOADED",
      sha256: await sha256Hex(ONE_PIXEL_PNG),
      width: 1,
      height: 1,
      detectedContentType: "image/png",
      storageStatus: "available",
    });
    expect(row?.renderStatus).not.toBe("failed");
    expect(row?.key).not.toBe(staged.key);
    expect(storage.objects.get(row?.key ?? "")).toEqual(ONE_PIXEL_PNG);
    // The presigned-writable staged object is retired once the copy is owned.
    expect(storage.objects.has(staged.key)).toBe(false);
    return row!;
  };

  const bedFixture = async (name: string) => {
    const bed = await createLocation(
      ctx.db,
      makeLocationInput({ name, type: "bed" }),
      TEST_ACTOR,
    );
    return bed.id;
  };

  const creates: {
    entity: string;
    data: (name: string) => Promise<Record<string, unknown>>;
  }[] = [
    {
      entity: "recipe",
      data: async (name) => makeRecipeInput({ name }),
    },
    {
      entity: "location",
      data: async (name) => makeLocationInput({ name, type: "area" }),
    },
    {
      entity: "product",
      data: async (name) => makeProductInput({ name }),
    },
    { entity: "task", data: async (name) => ({ name, trade: "other" }) },
    {
      entity: "meal",
      data: async (name) => ({ name, date: "2030-04-02", mealType: "dinner" }),
    },
    {
      entity: "gardenEntry",
      data: async (name) => ({
        locationId: await bedFixture(`${name} bed`),
        plantingIds: [],
        kind: "note",
        observedOn: "2030-04-02",
        notes: name,
        harvestAmount: null,
      }),
    },
    { entity: "plant", data: async (name) => ({ name }) },
  ];

  it.each(creates)(
    "binds a staged upload on $entity create and keeps its code",
    async ({ entity, data }) => {
      const staged = await createStagedUpload(
        ctx.db,
        storage.objects,
        `${entity}-create`,
      );
      const created = await run({
        action: "create",
        entity,
        data: {
          ...(await data(`Synthetic ${entity} with photo`)),
          pendingImageIds: [staged.shortcode],
        },
      });
      if (created.action !== "create") throw new Error("expected create");

      await expectVerifiedCopy(staged);
      expect(await liveOwners(staged.id)).toEqual([entity]);
    },
  );

  it("binds a staged upload on update beside an already uploaded photo", async () => {
    const created = await run({
      action: "create",
      entity: "location",
      data: makeLocationInput({ name: "Synthetic update shelf", type: "area" }),
    });
    if (created.action !== "create") throw new Error("expected create");
    const existing = await createImageFixture(ctx.db, "already-uploaded");
    const staged = await createStagedUpload(
      ctx.db,
      storage.objects,
      "update-staged",
    );
    await run({
      action: "update",
      entity: "location",
      id: created.item.id,
      data: { pendingImageIds: [existing.shortcode, staged.shortcode] },
    });

    await expectVerifiedCopy(staged);
    // The uploaded photo had nothing left to verify and is attached as-is.
    expect(await imageRow(existing.id)).toMatchObject({
      status: "UPLOADED",
      key: existing.key,
    });
    expect(await liveOwners(existing.id)).toEqual(["location"]);
    expect(await liveOwners(staged.id)).toEqual(["location"]);
  });

  it("keeps a re-PUT to the staged key away from the attached photo", async () => {
    const staged = await createStagedUpload(
      ctx.db,
      storage.objects,
      "tamper-target",
    );
    await run({
      action: "create",
      entity: "plant",
      data: {
        name: "Synthetic tamper basil",
        pendingImageIds: [staged.shortcode],
      },
    });
    const bound = await expectVerifiedCopy(staged);

    // The presigned PUT is replayed with different bytes after the attach,
    // and the same code is named again on a second gallery.
    storage.objects.set(staged.key, new Uint8Array([9, 9, 9]));
    await run({
      action: "create",
      entity: "plant",
      data: {
        name: "Synthetic reuse basil",
        pendingImageIds: [staged.shortcode],
      },
    });

    const row = await imageRow(staged.id);
    expect(row).toMatchObject({ status: "UPLOADED", key: bound.key });
    expect(storage.objects.get(bound.key)).toEqual(ONE_PIXEL_PNG);
    expect(await liveOwners(staged.id)).toEqual(["plant", "plant"]);
  });

  it.each([
    { label: "unrenderable", bytes: new Uint8Array([1, 2, 3]) },
    { label: "missing", bytes: null },
  ])(
    "refuses $label staged bytes before the entity commits",
    async ({ label, bytes }) => {
      const staged = await createStagedUpload(
        ctx.db,
        storage.objects,
        `refused-${label}`,
        bytes,
      );
      const name = `Synthetic refused ${label} shelf`;
      await expect(
        run({
          action: "create",
          entity: "location",
          data: {
            ...makeLocationInput({ name, type: "area" }),
            pendingImageIds: [staged.shortcode],
          },
        }),
      ).rejects.toMatchObject({ reason: "IMAGE_ATTACH_FAILED" });

      expect(await imageRow(staged.id)).toMatchObject({
        status: "PENDING",
        key: staged.key,
      });
      expect(await liveOwners(staged.id)).toEqual([]);
      // No bound copy outlives the refusal.
      expect([...storage.objects.keys()]).toEqual(bytes ? [staged.key] : []);
      expect(
        await getDb(ctx.db)
          .select({ id: location.id })
          .from(location)
          .where(eq(location.name, name)),
      ).toEqual([]);
    },
  );

  it("drops the bound copy on rollback and keeps the upload retryable", async () => {
    const staged = await createStagedUpload(
      ctx.db,
      storage.objects,
      "rollback-retry",
    );
    // The write fails inside its transaction, after the staged row adopted
    // its copy: the target location does not exist.
    await expect(
      run({
        action: "update",
        entity: "location",
        id: testShortcode("location", "ZZZZ"),
        data: { pendingImageIds: [staged.shortcode] },
      }),
    ).rejects.toMatchObject({ reason: "LOCATION_NOT_FOUND" });
    expect(await imageRow(staged.id)).toMatchObject({
      status: "PENDING",
      key: staged.key,
    });
    expect([...storage.objects.keys()]).toEqual([staged.key]);

    const created = await run({
      action: "create",
      entity: "location",
      data: {
        ...makeLocationInput({ name: "Synthetic retry shelf", type: "area" }),
        pendingImageIds: [staged.shortcode],
      },
    });
    if (created.action !== "create") throw new Error("expected create");
    await expectVerifiedCopy(staged);
    const locationId = await resolveLiveShortcode(
      ctx.db,
      created.item.id,
      "location",
    );
    expect(locationId).toBeTruthy();
    expect(await liveOwners(staged.id)).toEqual(["location"]);
  });

  it("binds staged product photos before product.createWithInventory opens its transaction and preserves staging on failed placement", async () => {
    const staged = await createStagedUpload(
      ctx.db,
      storage.objects,
      "capture-product",
    );
    const shelf = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Synthetic capture shelf", type: "shelf" }),
      TEST_ACTOR,
    );

    // Placement fails inside the transaction (unknown location): both the
    // product and staged-upload adoption roll back, keeping the staged upload
    // retryable.
    await expect(
      createProductWithInventory(
        context(),
        productCreateWithInventoryInput.parse({
          product: {
            name: "misc: Synthetic capture clamp",
            brandId: null,
            pendingImageIds: [staged.shortcode],
          },
          inventory: {
            locationId: testShortcode("location", "ZZZZ"),
            placement: "stock",
            amount: { value: 1, unit: "each" },
          },
        }),
      ),
    ).rejects.toMatchObject({ reason: "LOCATION_NOT_FOUND" });

    expect(await imageRow(staged.id)).toMatchObject({
      status: "PENDING",
      key: staged.key,
    });
    expect([...storage.objects.keys()]).toEqual([staged.key]);
    expect(await liveOwners(staged.id)).toEqual([]);

    const committed = await createProductWithInventory(
      context(),
      productCreateWithInventoryInput.parse({
        product: {
          name: "misc: Synthetic capture clamp",
          brandId: null,
          pendingImageIds: [staged.shortcode],
        },
        inventory: {
          locationId: shelf.id,
          placement: "stock",
          amount: { value: 1, unit: "each" },
        },
      }),
    );

    expect(committed.product.id).toBeTruthy();
    expect(committed.inventory.id).toBeTruthy();
    await expectVerifiedCopy(staged);
    expect(await liveOwners(staged.id)).toEqual(["product"]);
  });
});
