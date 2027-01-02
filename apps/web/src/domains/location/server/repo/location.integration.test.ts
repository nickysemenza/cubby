import type { LocationShortcode } from "@cubby/schemas/identifiers";
import { parseEntityId, shortcode } from "@cubby/schemas/identifiers";
import { count, eq } from "drizzle-orm";
import {
  raceUniqueInsert,
  TEST_HOME_ID,
  TEST_HOME_SHORTCODE,
  withTestDb,
} from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { inventoryEntry, location, product } from "~/server/db/schema";
import type { EntityMutationCommand } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { requireActor } from "~/server/http/request-context";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createLocation, readLocationById, updateLocation } from "./crud";
import { loadLocationSubtreeRollups } from "./rollup";
import {
  buildLocationTree,
  getLocationInventoryBreakdown,
  loadLocationAncestorsWithIds,
  wouldCreateParentCycle,
} from "./tree";
import { computeLocationValuations } from "./valuation";

describe("createLocation name race", () => {
  const ctx = withTestDb();

  it("reports a concurrent same-name create as a duplicate instead of a raw unique violation", async () => {
    // Cross-request race, deterministically forced: a "winner" txn inserts the
    // same-named location and holds its lock open while our call runs. Our
    // INSERT blocks on the `Location_name_key` lock; once the winner commits it
    // raises a unique violation, which must surface as DUPLICATE_RECORD naming
    // the surviving location rather than an unclassified 500.
    const name = "Garage";
    const winnerCode = shortcode("LOC-RACE");

    const { loser: outcome } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          const row = await insertPayloadWithIdentity(
            tx,
            location,
            "location",
            {
              name,
              type: "room",
              shortcode: winnerCode,
              parentId: TEST_HOME_ID,
            },
          );
          markWinnerReady();
          await releaseSignal; // hold the txn (and its lock) open
          return row.id;
        }),
      loser: () =>
        createLocation(
          ctx.db,
          makeLocationInput({ name, parentId: null }),
          ctx.actor,
        ).then(
          () => null,
          (error) => error,
        ),
    });

    expect(outcome).toMatchObject({
      reason: "DUPLICATE_RECORD",
      message: expect.stringContaining(winnerCode),
    });

    const [countRow] = await getDb(ctx.db)
      .select({ count: count() })
      .from(location)
      .where(eq(location.name, name));
    expect(countRow!.count).toEqual(1);
  });
});

describe("location storage integrity", () => {
  const ctx = withTestDb();

  it("enforces the parent foreign key while keeping Home parentless", async () => {
    const [home] = await getDb(ctx.db)
      .select({ parentId: location.parentId })
      .from(location)
      .where(eq(location.id, TEST_HOME_ID))
      .limit(1);
    expect(home?.parentId).toBeNull();

    await expect(
      getDb(ctx.db).transaction((tx) =>
        insertPayloadWithIdentity(tx, location, "location", {
          name: "Orphaned raw location",
          type: "area",
          shortcode: shortcode("LOC-2345"),
          parentId: parseEntityId(
            "location",
            "00000000-0000-4000-8000-000000000099",
          ),
        }),
      ),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
  });
});

describe("location kernel — bulkUpdate (the guards, through the kernel)", () => {
  const ctx = withTestDb();
  const kernelContext = () =>
    requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  const bulkUpdate = async (
    ids: LocationShortcode[],
    parentId: LocationShortcode | null,
  ) => {
    const command = {
      action: "bulkUpdate",
      entity: "location",
      ids,
      data: { parentId },
    } satisfies EntityMutationCommand;
    const result = await executeEntity(kernelContext(), command);
    if (result.action !== "bulkUpdate") throw new Error("unreachable");
    return result;
  };

  it("refuses a parent that is a descendant of the selection (cycle)", async () => {
    const room = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Kernel Cycle Room" }),
      ctx.actor,
    );
    const shelf = await createLocation(
      ctx.db,
      makeLocationInput({ name: "Kernel Cycle Shelf", parentId: room.id }),
      ctx.actor,
    );

    await expect(bulkUpdate([room.id], shelf.id)).rejects.toMatchObject({
      reason: "LOCATION_CYCLE_DETECTED",
    });
  });
});

describe("location canonical subtree rollups", () => {
  const ctx = withTestDb();

  const place = (
    name: string,
    parentId: LocationShortcode = TEST_HOME_SHORTCODE,
  ) =>
    createLocationFixture(
      ctx.db,
      makeLocationInput({ name, parentId }),
      ctx.actor,
    );

  const stockAt = async (
    name: string,
    locationCode: LocationShortcode,
    placement: "stock" | "installed" = "stock",
  ) => {
    const prod = await createProductFixture(
      ctx.db,
      makeProductInput({ name }),
      ctx.actor,
    );
    const entry = await createInventoryFixture(
      ctx.db,
      {
        productId: prod.id,
        locationId: locationCode,
        amount: { value: 1, unit: "each" },
        placement,
      },
      ctx.actor,
    );
    return { prod, entry };
  };

  it("counts the full recursive descendant subtree identically across detail, tree, breakdown, and valuation while excluding deleted rows and installed fixtures", async () => {
    // Depth 0 -> 1 -> 2 -> 3 hierarchy (regression for shallow depth 0+1 rollups).
    const room = await place("Rollup Room");
    const cabinet = await place("Rollup Cabinet", room.id);
    const drawer = await place("Rollup Drawer", cabinet.id);
    const tray = await place("Rollup Tray", drawer.id);

    // Soft-deleted branch with a live grandchild underneath it (must be excluded).
    const deletedShelf = await place("Deleted Shelf", room.id);
    const orphanedBin = await place("Orphaned Bin", deletedShelf.id);

    // Countable live stock across depths 0, 1, 2, 3: 1 + 2 + 3 + 4 = 10.
    await stockAt("Room stock 1", room.id);
    await stockAt("Cabinet stock 1", cabinet.id);
    await stockAt("Cabinet stock 2", cabinet.id);
    await stockAt("Drawer stock 1", drawer.id);
    await stockAt("Drawer stock 2", drawer.id);
    await stockAt("Drawer stock 3", drawer.id);
    await stockAt("Tray stock 1", tray.id);
    await stockAt("Tray stock 2", tray.id);
    await stockAt("Tray stock 3", tray.id);
    await stockAt("Tray stock 4", tray.id);

    // Exclusions: installed fixture, soft-deleted entry, soft-deleted product,
    // and stock under a soft-deleted location.
    await stockAt("Installed sconce", room.id, "installed");
    const deletedEntry = await stockAt("Deleted entry item", drawer.id);
    const deletedProd = await stockAt("Deleted product item", tray.id);
    await stockAt("Deleted shelf item", deletedShelf.id);
    await stockAt("Orphaned bin item", orphanedBin.id);

    const db = getDb(ctx.db);
    await db
      .update(inventoryEntry)
      .set({ deletedAt: new Date() })
      .where(eq(inventoryEntry.id, deletedEntry.entry.entityId));
    await db
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, deletedProd.prod.entityId));
    await db
      .update(location)
      .set({ deletedAt: new Date() })
      .where(eq(location.id, deletedShelf.entityId));

    const [detail, subtree, breakdown, rollups, valuations] = await Promise.all(
      [
        readLocationById(ctx.db, room.entityId),
        buildLocationTree(ctx.db, room.entityId),
        getLocationInventoryBreakdown(ctx.db, room.entityId),
        loadLocationSubtreeRollups(ctx.db, [
          room.entityId,
          cabinet.entityId,
          drawer.entityId,
          tray.entityId,
          deletedShelf.entityId,
        ]),
        computeLocationValuations(ctx.db),
      ],
    );

    // `readLocationById` (loadLocationTree) now counts depth 0+1+2+3 (10, not 3).
    expect(detail.directItemCount).toBe(1);
    expect(detail.totalItemCount).toBe(10);
    expect(detail.childCount).toBe(1);
    expect(detail.children).toHaveLength(1);
    expect(detail.children?.[0]).toMatchObject({
      id: cabinet.id,
      childCount: 1,
      directItemCount: 2,
      totalItemCount: 9,
    });

    // `buildLocationTree` matches on every node.
    expect(subtree).toHaveLength(1);
    expect(subtree[0]).toMatchObject({
      id: cabinet.id,
      childCount: 1,
      directItemCount: 2,
      totalItemCount: 9,
    });
    expect(subtree[0]?.children?.[0]).toMatchObject({
      id: drawer.id,
      childCount: 1,
      directItemCount: 3,
      totalItemCount: 7,
    });
    expect(subtree[0]?.children?.[0]?.children?.[0]).toMatchObject({
      id: tray.id,
      childCount: 0,
      directItemCount: 4,
      totalItemCount: 4,
    });

    // `getLocationInventoryBreakdown` matches on every node.
    expect(breakdown).toEqual({
      id: room.id,
      name: "Rollup Room",
      directItemCount: 1,
      totalItemCount: 10,
      children: [
        {
          id: cabinet.id,
          name: "Rollup Cabinet",
          directItemCount: 2,
          totalItemCount: 9,
          children: [
            {
              id: drawer.id,
              name: "Rollup Drawer",
              directItemCount: 3,
              totalItemCount: 7,
              children: [
                {
                  id: tray.id,
                  name: "Rollup Tray",
                  directItemCount: 4,
                  totalItemCount: 4,
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    });

    // Direct rollup map and valuation rollup agree too; soft-deleted root is omitted.
    expect(rollups.get(room.entityId)).toEqual({
      locationId: room.entityId,
      directChildCount: 1,
      descendantCount: 3,
      directItemCount: 1,
      totalItemCount: 10,
    });
    expect(rollups.has(deletedShelf.entityId)).toBe(false);
    expect(valuations.get(room.entityId)).toMatchObject({
      directItemCount: 1,
      totalItemCount: 10,
    });
  });

  it("terminates safely without double counting when a malformed parent cycle exists", async () => {
    const a = await place("Cycle Rollup A");
    const b = await place("Cycle Rollup B", a.id);
    await stockAt("Cycle item A", a.id);
    await stockAt("Cycle item B", b.id);

    // Inject a corrupt parent cycle directly in SQL.
    await getDb(ctx.db)
      .update(location)
      .set({ parentId: b.entityId })
      .where(eq(location.id, a.entityId));

    const [rollups, tree, breakdown, ancestors, wouldCycle] = await Promise.all(
      [
        loadLocationSubtreeRollups(ctx.db, [a.entityId]),
        buildLocationTree(ctx.db, a.entityId),
        getLocationInventoryBreakdown(ctx.db, a.entityId),
        loadLocationAncestorsWithIds(ctx.db, [a.entityId]),
        wouldCreateParentCycle(ctx.db, a.entityId, b.entityId),
      ],
    );

    expect(rollups.get(a.entityId)).toEqual({
      locationId: a.entityId,
      directChildCount: 1,
      descendantCount: 1,
      directItemCount: 1,
      totalItemCount: 2,
    });
    expect(tree).toHaveLength(1);
    expect(tree[0]?.id).toBe(b.id);
    expect(breakdown).toEqual({
      id: a.id,
      name: "Cycle Rollup A",
      directItemCount: 1,
      totalItemCount: 2,
      children: [
        {
          id: b.id,
          name: "Cycle Rollup B",
          directItemCount: 1,
          totalItemCount: 1,
          children: [],
        },
      ],
    });
    expect(ancestors.get(a.entityId)?.map((r) => r.locationId)).toEqual([
      b.entityId,
    ]);
    expect(wouldCycle).toBe(true);
  });

  it("throws LOCATION_NOT_FOUND before classification checks when updating a missing location as furniture", async () => {
    const missingId = parseEntityId("location", crypto.randomUUID());
    await expect(
      updateLocation(ctx.db, missingId, { type: "furniture" }, ctx.actor),
    ).rejects.toMatchObject({ reason: "LOCATION_NOT_FOUND" });
  });
});
