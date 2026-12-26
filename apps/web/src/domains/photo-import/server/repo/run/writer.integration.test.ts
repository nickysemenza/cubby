import { actorInRun } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { and, eq } from "drizzle-orm";
import { TEST_HOME_SHORTCODE, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { readProduct } from "~/domains/product/server/repo/crud";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  entityAttachment,
  entityExternalId,
  run as runTable,
  runOperation,
  photoRunImage,
  inventoryEntry,
  product,
} from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { buildCrudServices } from "~/server/http/request-context";
import {
  createImageFixture,
  createLocationFixture,
  createProductIdentityFixture,
  insertEntityFixtures,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { commitPhotoGroup } from "./writer";

describe("commitPhotoGroup", () => {
  const ctx = withTestDb();

  const seedMember = () =>
    insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Wardrobe Member",
      kind: "member" as const,
      userId: ctx.actor.userId,
    });

  const seedRun = async (
    party: Awaited<ReturnType<typeof seedMember>>,
    overrides: Partial<typeof runTable.$inferInsert> = {},
  ) => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "photo_inventory",
      trigger: "manual",
      execution: false,
    });
    const [run] = await getDb(ctx.db)
      .update(runTable)
      .set({
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Wardrobe Tester",
        actorEmail: "test@example.com",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
        agentSessionId: `photo-import-run-test:${id}`,
        purpose: "photo_inventory",
        coordinatorModel: coordinatorModelFor("photo_inventory"),
        trigger: "manual",
        status: "running",
        ...overrides,
      })
      .where(eq(runTable.id, id))
      .returning();
    if (!run) throw new Error("fixture: run not created");
    return run;
  };

  const seedImages = async (count: number) =>
    Promise.all(
      Array.from({ length: count }, (_, index) =>
        createImageFixture(ctx.db, `wardrobe-${crypto.randomUUID()}-${index}`),
      ),
    );

  const seedTargets = async (
    runId: string,
    images: Awaited<ReturnType<typeof seedImages>>,
  ) => {
    await getDb(ctx.db)
      .insert(photoRunImage)
      .values(
        images.map((image, index) => ({
          runId: parseEntityId("run", runId),
          workKey: image.id,
          imageId: parseEntityId("image", image.id),
          position: index,
          state: "pending" as const,
          targetFingerprint: `fixture-fingerprint-${crypto.randomUUID()}`,
        })),
      );
  };

  const readTargetStates = async (runId: string) =>
    getDb(ctx.db)
      .select({
        imageId: photoRunImage.imageId,
        state: photoRunImage.state,
        outcome: photoRunImage.outcome,
      })
      .from(photoRunImage)
      .where(eq(photoRunImage.runId, parseEntityId("run", runId)));

  // The same retained file may be admitted to multiple Runs; settling one
  // membership must preserve the other Run's picker/device/review state.
  it("settles shared image membership independently across photo Runs", async () => {
    const party = await seedMember();
    const firstRun = await seedRun(party);
    const secondRun = await seedRun(party);
    const images = await seedImages(1);
    await seedTargets(firstRun.id, images);
    await seedTargets(secondRun.id, images);
    const outcome = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: firstRun.shortcode,
        groupKey: "synthetic-shared-file",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
        images: [{ id: images[0]!.shortcode, purpose: "item" }],
        product: {
          kind: "create",
          create: { name: `Synthetic shared item ${crypto.randomUUID()}` },
        },
      },
      ctx.actor,
    );
    expect(outcome.outcome).toBe("committed");
    expect(await readTargetStates(firstRun.id)).toMatchObject([
      { state: "completed" },
    ]);
    expect(await readTargetStates(secondRun.id)).toMatchObject([
      { state: "pending" },
    ]);
  });

  it("creates a Product, attaches item+label images, and records a person-owned inventory entry", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(2);
    await seedTargets(run.id, images);
    const closet = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Closet", parentId: TEST_HOME_SHORTCODE }),
      ctx.actor,
    );

    const result = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKey: "group-1",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "receive" as const,
        },
        images: [
          { id: images[0]!.shortcode, purpose: "item" },
          { id: images[1]!.shortcode, purpose: "label" },
        ],
        product: {
          kind: "create",
          create: {
            name: "Synthetic blue denim jacket",
            externalIds: [
              { source: "gtin", kind: "gtin_14", externalId: "012345678905" },
            ],
          },
        },
        inventory: {
          locationId: closet.id,
          quantity: 1,
        },
      },
      ctx.actor,
    );

    expect(result.outcome).toBe("committed");
    expect(result.runStatus).toBe("completed");
    expect(result.images).toEqual([
      { id: images[0]!.shortcode, state: "completed" },
      { id: images[1]!.shortcode, state: "completed" },
    ]);
    expect(result.productId).toBeDefined();
    expect(result.inventoryId).toBeDefined();

    const [created] = await getDb(ctx.db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.shortcode, result.productId!));
    expect(
      await getDb(ctx.db)
        .select({
          externalId: entityExternalId.externalId,
          isPrimary: entityExternalId.isPrimary,
        })
        .from(entityExternalId)
        .where(eq(entityExternalId.entityId, created!.id)),
    ).toEqual([{ externalId: "00012345678905", isPrimary: true }]);

    const attachments = await getDb(ctx.db)
      .select({
        imageId: entityAttachment.imageId,
        purpose: entityAttachment.purpose,
      })
      .from(entityAttachment)
      .where(eq(entityAttachment.imageId, images[0]!.id));
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.purpose).toBe("item");

    const [labelAttachment] = await getDb(ctx.db)
      .select({ purpose: entityAttachment.purpose })
      .from(entityAttachment)
      .where(eq(entityAttachment.imageId, images[1]!.id));
    expect(labelAttachment?.purpose).toBe("label");

    const [entry] = await getDb(ctx.db)
      .select({
        ownershipMode: inventoryEntry.ownershipMode,
        ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
      })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.locationId, closet.entityId));
    expect(entry?.ownershipMode).toBe("explicit");
    expect(entry?.ownerLedgerPartyId).toBe(party.id);

    const targets = await readTargetStates(run.id);
    expect(targets.every((target) => target.state === "completed")).toBe(true);
    expect(targets.every((target) => target.outcome === "attached")).toBe(true);

    const [updatedRun] = await getDb(ctx.db)
      .select({ status: runTable.status, imported: runTable.imported })
      .from(runTable)
      .where(eq(runTable.id, run.id));
    expect(updatedRun?.status).toBe("completed");
    expect(updatedRun?.imported).toBe(1);
  });

  it("retains reused Product label photos and source-backed tag notes", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(1);
    await seedTargets(run.id, images);
    const existing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Trail Shirt — Blue, Medium",
        notes: "Earlier catalog notes.",
      }),
      ctx.actor,
    );
    const result = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKey: "synthetic-tag-transcription",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
        images: [{ id: images[0]!.shortcode, purpose: "label" }],
        product: { kind: "existing", existingId: existing.id },
      },
      ctx.actor,
    );
    expect(result.outcome).toBe("committed");
    expect(result.productId).toBe(existing.id);
    expect(result.inventoryId).toBeUndefined();
    const attached = await readProduct(ctx.db, existing.id);
    expect(attached?.notes).toBe("Earlier catalog notes.");
    expect(attached?.labelImages.map((image) => image.id)).toEqual([
      images[0]!.shortcode,
    ]);
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    await executeEntity(context, {
      action: "update",
      entity: "product",
      id: existing.id,
      data: { notes: "SYNTHETIC WORKS / M / BLUE" },
    });
    const detail = await executeEntityAs(context, "get", {
      entity: "product",
      id: existing.id,
      missing: "error",
    });
    expect(z.object({ notes: z.string() }).parse(detail.item)).toMatchObject({
      notes: "SYNTHETIC WORKS / M / BLUE",
    });
  });

  it("preserves an identifier exception when label photos arrive without changing identity", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(1);
    await seedTargets(run.id, images);
    const existing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic Identity Shirt — Green, Large",
        model: null,
        externalIds: [],
      }),
      ctx.actor,
    );
    const excepted = await setDataException(
      ctx.db,
      {
        entityId: existing.id,
        check: "product_external_id",
        reason: "not_issued",
        note: "The original maker confirms this style was not assigned an identifier.",
      },
      ctx.actor,
    );
    expect(excepted.gaps.map((gap) => gap.check)).not.toContain(
      "product_external_id",
    );
    expect(excepted.exceptions).toContainEqual(
      expect.objectContaining({
        check: "product_external_id",
        state: "active",
      }),
    );
    const historical = await readProduct(ctx.db, existing.id);
    expect(historical?.dataQuality.exceptions).toContainEqual(
      expect.objectContaining({
        check: "product_external_id",
        state: "active",
      }),
    );
    await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKey: "synthetic-identity-label",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
        images: [{ id: images[0]!.shortcode, purpose: "label" }],
        product: { kind: "existing", existingId: existing.id },
      },
      ctx.actor,
    );
    const after = await readProduct(ctx.db, existing.id);
    expect(after?.labelImages.map((image) => image.id)).toEqual([
      images[0]!.shortcode,
    ]);
    expect(after?.dataQuality.gaps.map((gap) => gap.check)).not.toContain(
      "product_external_id",
    );
    expect(after?.dataQuality.exceptions).toContainEqual(
      expect.objectContaining({
        check: "product_external_id",
        state: "active",
      }),
    );
  });

  it("replays an identical group after the operation ledger row is lost, with no duplicate writes", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(1);
    await seedTargets(run.id, images);
    const commitArgs = {
      runId: run.shortcode,
      groupKey: "group-replay",
      review: {
        observedName: "Synthetic reviewed item",
        unresolvedReason: null,
        stockIntent: "evidence" as const,
      },
      images: [{ id: images[0]!.shortcode, purpose: "item" as const }],
      product: { kind: "create" as const, create: { name: "Replay Sweater" } },
    };

    const first = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      commitArgs,
      ctx.actor,
    );
    expect(first.outcome).toBe("committed");

    // Simulate the crash window documented in `executeLeasedOperation`: the
    // writer's own transaction committed, but the operation ledger row never
    // reached `completed`. Deleting it forces the next call to re-enter
    // `doCommit`, which must recognize the already-attached image and refuse
    // to create a second Product or a duplicate attachment.
    await getDb(ctx.db)
      .delete(runOperation)
      .where(
        and(
          eq(runOperation.runId, run.id),
          eq(runOperation.operationId, "photo-group:group-replay"),
        ),
      );

    const replay = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      commitArgs,
      ctx.actor,
    );
    expect(replay.outcome).toBe("replayed");
    expect(replay.productId).toBe(first.productId);

    const products = await getDb(ctx.db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.name, "Replay Sweater"));
    expect(products).toHaveLength(1);

    const attachments = await getDb(ctx.db)
      .select({ id: entityAttachment.id })
      .from(entityAttachment)
      .where(eq(entityAttachment.imageId, images[0]!.id));
    expect(attachments).toHaveLength(1);
  });

  it.each([
    {
      ledger: "completed",
      error: /replayed with different input/,
    },
    {
      // Regression: a `failed` ledger row may take over with a changed
      // payload, but the writer transaction can commit and only the ledger's
      // completion write fail — fresh work under that key duplicated it.
      ledger: "failed",
      error: /replayed with different input/,
    },
  ] as const)(
    "refuses a changed payload under a groupKey that already committed (ledger $ledger)",
    async ({ ledger, error }) => {
      const party = await seedMember();
      const run = await seedRun(party);
      const images = await seedImages(2);
      await seedTargets(run.id, images);

      const original = {
        runId: run.shortcode,
        groupKey: "group-drift",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
        images: [{ id: images[0]!.shortcode, purpose: "item" as const }],
        product: {
          kind: "create" as const,
          create: { name: "Synthetic drift cardigan" },
        },
      };
      await commitPhotoGroup(ctx.db, buildCrudServices, original, ctx.actor);
      if (ledger === "failed")
        await getDb(ctx.db)
          .update(runOperation)
          .set({ state: "failed" })
          .where(
            and(
              eq(runOperation.runId, run.id),
              eq(runOperation.operationId, "photo-group:group-drift"),
            ),
          );

      await expect(
        commitPhotoGroup(
          ctx.db,
          buildCrudServices,
          {
            runId: run.shortcode,
            groupKey: "group-drift",
            review: {
              observedName: "Synthetic reviewed item",
              unresolvedReason: null,
              stockIntent: "evidence" as const,
            },
            images: [{ id: images[1]!.shortcode, purpose: "item" }],
            product: { kind: "create", create: { name: "Drift Cardigan" } },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(error);
      await expect(
        commitPhotoGroup(
          ctx.db,
          buildCrudServices,
          {
            ...original,
            product: {
              kind: "create",
              create: {
                ...original.product.create,
                externalIds: [
                  {
                    source: "gtin",
                    kind: "gtin_14",
                    externalId: "00012345678905",
                  },
                ],
              },
            },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/different input/);
      expect(
        (await commitPhotoGroup(ctx.db, buildCrudServices, original, ctx.actor))
          .productId,
      ).toBeTruthy();
      const pending = (await readTargetStates(run.id)).filter(
        (target) => target.state === "pending",
      );
      expect(pending).toHaveLength(1);
    },
  );

  it("rolls back name and barcode collisions and accepts a corrected Product target", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(1);
    await seedTargets(run.id, images);
    const existing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic green boots",
        barcode: "00012345678905",
      }),
      actorInRun(ctx.actor, run.id),
    );

    const result = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKey: "group-collision",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
        images: [{ id: images[0]!.shortcode, purpose: "item" }],
        product: { kind: "create", create: { name: "synthetic green boots" } },
      },
      ctx.actor,
    );

    expect(result.outcome).toBe("conflict");
    expect(result.conflict?.existingProductIds).toEqual([existing.id]);

    const targets = await readTargetStates(run.id);
    expect(targets.every((target) => target.state === "pending")).toBe(true);

    const correction = {
      runId: run.shortcode,
      groupKey: "group-collision",
      review: {
        observedName: "Synthetic reviewed item",
        unresolvedReason: null,
        stockIntent: "evidence" as const,
      },
      images: [{ id: images[0]!.shortcode, purpose: "item" as const }],
    };
    const identifier = {
      source: "gtin" as const,
      kind: "gtin_14" as const,
      externalId: "00012345678905",
    };
    const wrongTarget = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        ...correction,
        product: {
          kind: "create",
          create: {
            name: "Synthetic rubber footwear",
            externalIds: [identifier],
          },
        },
      },
      ctx.actor,
    );
    expect(wrongTarget.conflict?.existingProductIds).toEqual([existing.id]);
    expect(
      await getDb(ctx.db)
        .select({ id: product.id })
        .from(product)
        .where(eq(product.name, "Synthetic rubber footwear")),
    ).toHaveLength(0);

    const applied = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        ...correction,
        product: { kind: "existing", existingId: existing.id },
        review: {
          ...correction.review,
          productChanges: { externalIds: [identifier] },
        },
      },
      ctx.actor,
    );
    expect(applied).toMatchObject({
      outcome: "committed",
      productId: existing.id,
      fieldSuggestions: [],
    });
  });

  it("commits a skip-only group and records the reason without attaching anything", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(1);
    await seedTargets(run.id, images);
    const existing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Unidentifiable Item" }),
      ctx.actor,
    );

    const result = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKey: "group-skip",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
        images: [],
        skip: [{ id: images[0]!.shortcode, reason: "Too blurry to identify" }],
        product: { kind: "existing", existingId: existing.id },
      },
      ctx.actor,
    );

    expect(result.outcome).toBe("committed");
    expect(result.images).toEqual([
      { id: images[0]!.shortcode, state: "skipped" },
    ]);

    const [target] = await readTargetStates(run.id);
    expect(target?.state).toBe("skipped");

    const [updatedRun] = await getDb(ctx.db)
      .select({ skipped: runTable.skipped, imported: runTable.imported })
      .from(runTable)
      .where(eq(runTable.id, run.id));
    expect(updatedRun?.skipped).toBe(1);
    expect(updatedRun?.imported).toBe(0);
  });

  it("flips the run to completed once its last group commits", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(2);
    await seedTargets(run.id, images);
    const existing = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Two-Group Sneakers" }),
      ctx.actor,
    );

    const first = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKey: "group-a",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
        images: [{ id: images[0]!.shortcode, purpose: "item" }],
        product: { kind: "existing", existingId: existing.id },
      },
      ctx.actor,
    );
    expect(first.runStatus).toBe("running");

    const second = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      {
        runId: run.shortcode,
        groupKey: "group-b",
        review: {
          observedName: "Synthetic reviewed item",
          unresolvedReason: null,
          stockIntent: "evidence" as const,
        },
        images: [{ id: images[1]!.shortcode, purpose: "label" }],
        product: { kind: "existing", existingId: existing.id },
      },
      ctx.actor,
    );
    expect(second.runStatus).toBe("completed");

    const [updatedRun] = await getDb(ctx.db)
      .select({ status: runTable.status, endedAt: runTable.endedAt })
      .from(runTable)
      .where(eq(runTable.id, run.id));
    expect(updatedRun?.status).toBe("completed");
    expect(updatedRun?.endedAt).not.toBeNull();
  });

  it("refuses explicit ownership with no owner instead of guessing one", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(1);
    await seedTargets(run.id, images);

    await expect(
      commitPhotoGroup(
        ctx.db,
        buildCrudServices,
        {
          runId: run.shortcode,
          groupKey: "group-no-owner",
          review: {
            observedName: "Synthetic reviewed item",
            unresolvedReason: null,
            stockIntent: "receive" as const,
          },
          images: [{ id: images[0]!.shortcode, purpose: "item" }],
          product: { kind: "create", create: { name: "Ownerless Scarf" } },
          inventory: {
            locationId: TEST_HOME_SHORTCODE,
            ownershipMode: "explicit",
            quantity: 1,
          },
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/Explicit ownership requires ownerPartyId/);

    const targets = await readTargetStates(run.id);
    expect(targets.every((target) => target.state === "pending")).toBe(true);
  });

  it("adds to an explicitly chosen entry once, including on approval replay", async () => {
    const party = await seedMember();
    const run = await seedRun(party);
    const images = await seedImages(1);
    await seedTargets(run.id, images);
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Canvas work boot" }),
      ctx.actor,
    );
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Boot shelf", parentId: TEST_HOME_SHORTCODE }),
      ctx.actor,
    );
    const [entry] = await insertEntityFixtures(
      ctx.db,
      inventoryEntry,
      "inventory",
      [
        {
          productId: product.entityId,
          locationId: location.entityId,
          shortcode: generateShortcode("inventory"),
          amountValue: 2,
          amountUnit: "each",
          ownershipMode: "explicit",
          ownerLedgerPartyId: party.id,
        },
      ],
    );
    const input = {
      runId: run.shortcode,
      groupKey: "group-add",
      review: {
        observedName: "Synthetic reviewed item",
        unresolvedReason: null,
        stockIntent: "receive" as const,
      },
      images: [{ id: images[0]!.shortcode, purpose: "item" as const }],
      product: { kind: "existing" as const, existingId: product.id },
      inventory: {
        locationId: location.id,
        quantity: 1,
        mode: "add" as const,
        existingEntryId: entry!.shortcode,
        anotherCopy: true,
      },
    };
    await expect(
      commitPhotoGroup(
        ctx.db,
        buildCrudServices,
        {
          ...input,
          inventory: { locationId: location.id, quantity: 1, mode: "create" },
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/already stocked/);
    const first = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      input,
      ctx.actor,
    );
    const replay = await commitPhotoGroup(
      ctx.db,
      buildCrudServices,
      input,
      ctx.actor,
    );
    expect(first.inventoryId).toBe(entry!.shortcode);
    expect(replay.inventoryId).toBe(first.inventoryId);
    const [after] = await getDb(ctx.db)
      .select({
        amountValue: inventoryEntry.amountValue,
        amountUnit: inventoryEntry.amountUnit,
      })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, entry!.id));
    expect(after).toEqual({ amountValue: 3, amountUnit: "each" });
  });
});
