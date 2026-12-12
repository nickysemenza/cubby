import { ImageRenderStatus, ImageStorageStatus } from "@cubby/schemas/image";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { user } from "./auth.schema";
import { getDb, runAfterCommit, withTransactionDatabase } from "./helpers/core";
import {
  repositoryParentDatabase,
  repositoryQueries,
  repositoryTransaction,
  repositoryTransactionDatabase,
  repositoryTransactionOn,
} from "./repository-access.boundary";
import { sqlEnumConstant } from "./sql-enum";

describe("projected repository transactions", () => {
  const ctx = withTestDb();
  const name = async () => {
    const [row] = await repositoryQueries(ctx.db)
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, ctx.actor.userId));
    return row?.name;
  };

  it("joins the native transaction and defers effects through nested handle savepoints", async () => {
    const observed: Array<string | undefined> = [];
    await withTransactionDatabase(ctx.db, async (outer) => {
      await repositoryTransactionDatabase(outer, async (inner) => {
        await runAfterCommit(inner, async () => {
          observed.push(await name());
        });
        await repositoryTransactionOn(inner, async (tx) => {
          expect(repositoryParentDatabase(tx)).toBe(inner);
          await repositoryTransactionOn(tx, async (joined) => {
            expect(joined).toBe(tx);
            await joined
              .update(user)
              .set({ name: "Synthetic committed member" })
              .where(eq(user.id, ctx.actor.userId));
          });
        });
      });
      expect(observed).toEqual([]);
    });
    expect(observed).toEqual(["Synthetic committed member"]);
  });

  it("rolls back projected writes when their callback fails", async () => {
    const original = await name();
    await expect(
      repositoryTransaction(ctx.db, async (tx) => {
        await tx
          .update(user)
          .set({ name: "Synthetic rolled-back member" })
          .where(eq(user.id, ctx.actor.userId));
        throw new Error("Synthetic transaction refusal");
      }),
    ).rejects.toThrow("Synthetic transaction refusal");
    expect(await name()).toBe(original);
  });
});

/**
 * Value-set columns that used to be pgEnums are text with a CHECK built from
 * the declared value sets (`storage.checks` in each entity declaration). The database
 * must keep refusing a value outside the set, whichever path writes it.
 */
describe("text + CHECK value sets", () => {
  const ctx = withTestDb();
  const availableStorage = sqlEnumConstant(
    ImageStorageStatus,
    ImageStorageStatus.enum.available,
  );
  const verifiedRender = sqlEnumConstant(
    ImageRenderStatus,
    ImageRenderStatus.enum.verified,
  );

  it("refuses Image status values outside the declared sets", async () => {
    const image = await createImageFixture(ctx.db, "shape-check");
    for (const [column, constraint] of [
      ["status", "Image_status_check"],
      ["renderStatus", "Image_renderStatus_check"],
      ["storageStatus", "Image_storageStatus_check"],
    ] as const) {
      await expect(
        getDb(ctx.db).execute(
          sql`UPDATE "Image" SET ${sql.identifier(column)} = 'bogus' WHERE id = ${image.id}`,
        ),
      ).rejects.toMatchObject({ cause: { constraint } });
    }
    await getDb(ctx.db).execute(
      sql`UPDATE "Image" SET "renderStatus" = ${verifiedRender}, "storageStatus" = ${availableStorage} WHERE id = ${image.id}`,
    );
  });

  it("refuses an InventoryEntry placement outside stock/installed", async () => {
    const [sku, shelf] = await Promise.all([
      createProductFixture(
        ctx.db,
        makeProductInput({ name: "Placement check" }),
        ctx.actor,
      ),
      createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Placement shelf", type: "shelf" }),
        ctx.actor,
      ),
    ]);
    const entry = await createInventoryFixture(
      ctx.db,
      {
        productId: sku.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    await expect(
      getDb(ctx.db).execute(
        sql`UPDATE "InventoryEntry" SET placement = 'buried' WHERE id = ${entry.entityId}`,
      ),
    ).rejects.toMatchObject({
      cause: { constraint: "InventoryEntry_placement_check" },
    });
  });
});
