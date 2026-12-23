import {
  parseShortcodeFor,
  type ProductId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { attachExistingImageToEntity } from "~/domains/image/server/repo/image";
import {
  groupProducts,
  undoProductGroups,
} from "~/domains/maintenance/server/operations/group-products";
import { convergePhotoPurchaseDuplicatesPage } from "~/domains/product/server/operations/converge-duplicates";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { discardProductUnits } from "~/domains/product/server/repo/discard";
import { lockProductIdentifierParents } from "~/domains/product/server/repo/identifier-locks";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { readProductGroup } from "~/domains/product/server/repo/product-group-read";
import {
  correctProductGroup,
  loadBrandInputs,
  productsAwaitingPlacement,
} from "~/domains/product/server/repo/product-groups";
import { modelAskSpecFor } from "~/server/ai/model-ask-spec";
import { PRODUCT_GROUP_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  answer,
  auditLog,
  decision,
  product,
  productCatalogEntry,
  run,
} from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createImageFixture } from "~/server/testing/repo.fixtures";

import {
  placeProduct,
  productGroupAnswerHash,
  productGroupPorts,
  type ProductGroupPorts,
} from "./product-groups";

const noFacts = {
  amount: null,
  count: null,
  size: null,
  color: null,
  flavor: null,
};

/** Stands in for the model: everything before the comma is the item. */
const byItemName: ProductGroupPorts = {
  split: async (_db, set) => {
    const items = new Map<string, number[]>();
    set.forEach(({ name }, index) => {
      const item = name.split(",")[0]!;
      items.set(item, [...(items.get(item) ?? []), index + 1]);
    });
    return {
      split: {
        groups: [...items.values()].filter((group) => group.length > 1),
        items: set.map(({ name }, index) => ({
          ...noFacts,
          item: index + 1,
          amount: name.split(", ")[1] ?? null,
        })),
      },
      answerHash: "synthetic-answer",
    };
  },
};

describe("product groups", () => {
  const ctx = withTestDb();

  const brand = async (name = "Quillmoor") =>
    (await insertWithShortcode(ctx.db, "vendor", { name })).id;
  const item = (name: string, brandId: VendorId | null, extra = {}) =>
    insertWithShortcode(ctx.db, "product", { name, brandId, ...extra });
  const keyOf = async (id: ProductId) =>
    (
      await getDb(ctx.db)
        .select({ key: productCatalogEntry.groupKey })
        .from(productCatalogEntry)
        .where(eq(productCatalogEntry.productId, id))
    )[0]?.key ?? null;
  const members = async (id: ProductId) =>
    (await readProductGroup(ctx.db, id)).members.map((member) => member.name);
  const apply = (input = {}) =>
    groupProducts(ctx.db, ctx.actor, { dryRun: false, ...input }, byItemName);
  const rename = (id: ProductId, name: string) =>
    updateProduct(ctx.db, id, { name }, ctx.actor, (_tx, row) =>
      Promise.resolve(row),
    );
  const counts = async () => {
    const db = getDb(ctx.db);
    return {
      entries: await db.$count(productCatalogEntry),
      audits: await db.$count(auditLog),
      decisions: await db.$count(decision),
      runs: await db.$count(run),
    };
  };
  const three = async () => {
    const brandId = await brand();
    return {
      brandId,
      small: await item("Quillmoor Lamp Oil, 8 oz", brandId),
      medium: await item("Quillmoor Lamp Oil, 16 oz", brandId),
      large: await item("Quillmoor Lamp Oil, 32 oz", brandId),
    };
  };

  const correct = (
    id: ProductId,
    kind: "with" | "not_with",
    productId: ProductId,
  ) => correctProductGroup(ctx.db, ctx.actor, id, { kind, productId });
  const merge = (
    keep: { shortcode: string },
    lose: { shortcode: string },
    options?: Parameters<typeof mergeProducts>[3],
  ) =>
    mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", keep.shortcode),
        mergeIds: [parseShortcodeFor("product", lose.shortcode)],
      },
      ctx.actor,
      options,
    );
  const undo = ({ runId }: { runId: string | null }) =>
    undoProductGroups(ctx.db, ctx.actor, { runId, dryRun: false });

  /** Start `write` on a second connection and return once `holder` blocks it. */
  const blockedBy = async (
    holder: Database,
    write: (db: Database) => Promise<unknown>,
  ) => {
    const started = Promise.withResolvers<number>();
    const settled = withTransaction(ctx.db, async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      started.resolve(rows[0]!.pid);
      await write(databaseForTransaction(tx));
    }).then(
      () => null,
      (error: unknown) => error,
    );
    const pid = await started.promise;
    await expect
      .poll(
        async () =>
          (
            await getDb(holder).execute(
              sql`SELECT 1 WHERE pg_backend_pid() = ANY(pg_blocking_pids(${pid}::int))`,
              "objects",
            )
          ).length,
        { interval: 10, timeout: 5000 },
      )
      .toBe(1);
    return { settled };
  };

  it("proposes named groups in a dry run and writes nothing", async () => {
    await three();
    const before = await counts();
    const page = await groupProducts(ctx.db, ctx.actor, {}, byItemName);
    expect(page).toMatchObject({ dryRun: true, runId: null, changed: 3 });
    expect(page.groups).toHaveLength(1);
    expect(page.groups[0]!.members.map((member) => member.name)).toEqual(
      expect.arrayContaining([
        "Quillmoor Lamp Oil, 8 oz",
        "Quillmoor Lamp Oil, 16 oz",
        "Quillmoor Lamp Oil, 32 oz",
      ]),
    );
    expect(await counts()).toEqual(before);
  });

  it("groups one brand's Products, never one without a brand", async () => {
    const { small, medium, large } = await three();
    const loose = await item("Quillmoor Lamp Oil, 64 oz", null);
    const other = await item(
      "Quillmoor Lamp Oil, 64 oz",
      await brand("Fennwick"),
    );
    await apply();
    await placeProduct(ctx.db, loose.id, byItemName);
    await placeProduct(ctx.db, other.id, byItemName);
    const key = await keyOf(small.id);
    expect([small.id, medium.id, large.id, null]).not.toContain(key);
    expect(await keyOf(large.id)).toBe(key);
    expect(await keyOf(loose.id)).toBeNull();
    expect(await keyOf(other.id)).toBeNull();
    await expect(
      correctProductGroup(ctx.db, ctx.actor, loose.id, {
        kind: "with",
        productId: small.id,
      }),
    ).rejects.toThrow(/no brand/u);
    expect((await readProductGroup(ctx.db, small.id)).members).toHaveLength(3);
  });

  it("places a renamed Product without moving the others", async () => {
    const { brandId, small, medium } = await three();
    await apply();
    const key = await keyOf(small.id);
    const late = await item("Quillmoor Lamp Wick, 4 oz", brandId);
    await placeProduct(ctx.db, late.id, byItemName);
    expect(await keyOf(late.id)).toBeNull();
    await rename(late.id, "Quillmoor Lamp Oil, 4 oz");
    await placeProduct(ctx.db, late.id, byItemName);
    expect(await keyOf(late.id)).toBe(key);
    expect(await keyOf(medium.id)).toBe(key);
  });

  it("keeps corrections through placement, discard, a dropped entry, regrouping, undo and merge", async () => {
    const { brandId, small, medium, large } = await three();
    const batch = await apply();
    await correctProductGroup(ctx.db, ctx.actor, small.id, { kind: "none" });
    await correctProductGroup(ctx.db, ctx.actor, medium.id, {
      kind: "not_with",
      productId: large.id,
    });
    const holds = async () => {
      expect(await members(small.id)).toEqual([]);
      const [m, l] = [await keyOf(medium.id), await keyOf(large.id)];
      expect(m === null || m !== l).toBe(true);
    };
    await holds();

    await rename(small.id, "Quillmoor Lamp Oil, 9 oz");
    await rename(medium.id, "Quillmoor Lamp Oil, 17 oz");
    await placeProduct(ctx.db, small.id, byItemName);
    await placeProduct(ctx.db, medium.id, byItemName);
    await holds();

    await discardProductUnits(
      ctx.db,
      {
        productId: small.id,
        quantity: 1,
        date: "2026-09-22",
        trade: "other",
        reason: null,
        inventoryEntryId: null,
      },
      ctx.actor,
    );
    await getDb(ctx.db).delete(productCatalogEntry);
    await placeProduct(ctx.db, medium.id, byItemName);
    await apply();
    await holds();

    await undoProductGroups(ctx.db, ctx.actor, {
      runId: batch.runId,
      dryRun: false,
    });
    await holds();

    // The keeper inherits what was said about the Product merged into it.
    const keeper = await item("Quillmoor Lamp Oil, 9 oz can", brandId);
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", keeper.shortcode),
        mergeIds: [parseShortcodeFor("product", small.shortcode)],
      },
      ctx.actor,
    );
    await placeProduct(ctx.db, keeper.id, byItemName);
    await apply();
    expect(await members(keeper.id)).toEqual([]);
    expect(await keyOf(small.id)).toBeNull();
  });

  it("holds an assigned Product against the model and undo", async () => {
    const { brandId, small, medium } = await three();
    const odd = await item("Quillmoor Lantern Fuel, 16 oz", brandId);
    const batch = await apply();
    await correctProductGroup(ctx.db, ctx.actor, odd.id, {
      kind: "with",
      productId: small.id,
    });
    expect(await members(odd.id)).toHaveLength(4);
    await apply();
    expect(await members(odd.id)).toHaveLength(4);
    const undone = await undoProductGroups(ctx.db, ctx.actor, {
      runId: batch.runId,
      dryRun: false,
    });
    expect(undone.skipped).toEqual([
      expect.objectContaining({
        id: small.shortcode,
        reason: "held_by_correction",
      }),
    ]);
    expect(await members(odd.id)).toHaveLength(2);
    expect(await keyOf(medium.id)).toBeNull();
    expect(await getDb(ctx.db).$count(decision)).toBeGreaterThan(0);
  });

  it("undoes one Run, skipping entries written since", async () => {
    const { brandId, small, medium, large } = await three();
    const batch = await apply();
    expect(batch).toMatchObject({ changed: 3, remaining: 0 });
    const runId: RunId = await resolveOrThrow(ctx.db, "run", batch.runId!);
    expect(
      await getDb(ctx.db).$count(auditLog, eq(auditLog.runId, runId)),
    ).toBe(3);

    await rename(large.id, "Quillmoor Wax Polish, 32 oz");
    await placeProduct(ctx.db, large.id, byItemName);
    const undo = (dryRun: boolean) =>
      undoProductGroups(ctx.db, ctx.actor, { runId: batch.runId, dryRun });
    const preview = await undo(true);
    expect(await members(small.id)).toHaveLength(2);
    const undone = await undo(false);
    expect({ ...undone, dryRun: true }).toEqual(preview);
    expect(undone.restored.map((row) => row.id).sort()).toEqual(
      [small.shortcode, medium.shortcode].sort(),
    );
    expect(undone.skipped).toEqual([
      expect.objectContaining({ id: large.shortcode, reason: "changed_since" }),
    ]);
    expect(await keyOf(small.id)).toBeNull();
    // Undone placements are not repeated until the Product changes.
    expect(await placeProduct(ctx.db, small.id, byItemName)).toBe(false);
    expect((await undo(false)).restored).toEqual([]);
    expect(brandId).toBeTruthy();
  });

  it("refuses an automatic merge inside a group but not a requested one", async () => {
    const brandId = await brand();
    const twin = { model: "QM-50", color: "Slate", size: "M" };
    const bought = await item("Quillmoor Apron", brandId, twin);
    const seen = await item("Quillmoor Apron, photographed", brandId, twin);
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: brandId,
      date: "2026-08-01",
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Quillmoor Apron",
      cost: moneyToMinor(10),
      date: "2026-08-01",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      productId: bought.id,
      productQuantity: 1,
      purchaseId: order.id,
    });
    const photo = await createImageFixture(ctx.db, "synthetic-apron", {
      source: "own",
    });
    await attachExistingImageToEntity(
      ctx.db,
      {
        imageId: parseShortcodeFor("image", photo.shortcode),
        targetId: seen.shortcode,
        purpose: "item",
      },
      ctx.actor,
    );
    const sweep = (dryRun: boolean) =>
      convergePhotoPurchaseDuplicatesPage(ctx.db, { dryRun });
    expect(await sweep(true)).toMatchObject({ merged: 1 });

    await correctProductGroup(ctx.db, ctx.actor, bought.id, {
      kind: "with",
      productId: seen.id,
    });
    expect(await sweep(false)).toMatchObject({
      merged: 0,
      skippedBlocked: 1,
      skipReasons: ["in one product group as different versions"],
    });
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", bought.shortcode),
        mergeIds: [parseShortcodeFor("product", seen.shortcode)],
      },
      ctx.actor,
    );
    const [merged] = await getDb(ctx.db)
      .select({ deletedAt: product.deletedAt })
      .from(product)
      .where(eq(product.id, seen.id));
    expect(merged?.deletedAt).not.toBeNull();
    expect(await members(bought.id)).toEqual([]);
  });

  it("does not deadlock a correction against a merge or an edit", async () => {
    const { brandId, small, medium } = await three();
    const waiting: Promise<unknown>[] = [];
    const correctBehind = async (holder: Database, other: ProductId) => {
      const { settled } = await blockedBy(holder, (db) =>
        correctProductGroup(db, ctx.actor, small.id, {
          kind: "with",
          productId: other,
        }),
      );
      waiting.push(settled);
    };
    await merge(small, medium, {
      verifyUnderLock: (tx) => correctBehind(tx, medium.id),
    });
    // It waited for the merge, so it sees that this Product is gone.
    expect(String(await waiting[0])).toMatch(/different Products/u);
    expect(await keyOf(medium.id)).toBeNull();

    const late = await item("Quillmoor Lamp Oil, 4 oz", brandId);
    await withTransaction(ctx.db, async (tx) => {
      const db = databaseForTransaction(tx);
      await lockProductIdentifierParents(tx, [
        { entityId: late.id, entityKind: "product" },
      ]);
      await correctBehind(db, late.id);
      await updateProduct(
        db,
        late.id,
        { name: "Quillmoor Lamp Oil, 5 oz" },
        ctx.actor,
        (_tx, row) => Promise.resolve(row),
      );
    });
    expect(await waiting[1]).toBeNull();
    expect(await members(small.id)).toContain("Quillmoor Lamp Oil, 5 oz");
  });

  it("settles every correction a merge joins, and an inherited none", async () => {
    const { brandId, small, medium, large } = await three();
    const fourth = await item("Quillmoor Lamp Oil, 64 oz", brandId);
    await correct(small.id, "with", medium.id);
    await correct(large.id, "with", fourth.id);
    await merge(medium, large);
    await placeProduct(ctx.db, medium.id, byItemName);
    expect(await members(medium.id)).toHaveLength(3);

    const loose = await item("Quillmoor Lamp Oil, 9 oz", brandId);
    await correctProductGroup(ctx.db, ctx.actor, loose.id, { kind: "none" });
    await merge(medium, loose);
    const page = await apply();
    expect(page.ungrouped.map((row) => row.id)).toEqual([medium.shortcode]);
    expect(await members(medium.id)).toEqual([]);
    expect(await members(small.id)).toHaveLength(2);
  });

  it("clears a veto that is inactive while the brands differ", async () => {
    const { brandId, small, medium } = await three();
    const rebrand = (to: VendorId | null) =>
      getDb(ctx.db)
        .update(product)
        .set({ brandId: to })
        .where(eq(product.id, medium.id));
    await correct(small.id, "not_with", medium.id);
    await rebrand(null);
    await correctProductGroup(ctx.db, ctx.actor, small.id, { kind: "clear" });
    await rebrand(brandId);
    await apply();
    expect(await members(small.id)).toContain("Quillmoor Lamp Oil, 16 oz");
  });

  it("leaves a set alone when a correction reaches outside it meanwhile", async () => {
    const { brandId, small } = await three();
    const outside = await item("Quillmoor Bracket, 9 oz", brandId);
    const page = await groupProducts(
      ctx.db,
      ctx.actor,
      { dryRun: false },
      {
        split: async () => {
          await correct(small.id, "with", outside.id);
          return { split: { groups: [], items: [] }, answerHash: "synthetic" };
        },
      },
    );
    expect(page).toMatchObject({ changed: 0, groups: [] });
    expect(page.failures[0]?.productIds).toHaveLength(3);
    expect(await members(small.id)).toHaveLength(2);
  });

  it("previews the groups an apply leaves when one group becomes two", async () => {
    const { brandId, small, large } = await three();
    const fourth = await item("Quillmoor Lamp Oil, 64 oz", brandId);
    const bracket = await item(
      "Fennwick Bracket, 4 oz",
      await brand("Fennwick"),
    );
    await apply();
    await rename(large.id, "Quillmoor Wax Polish, 32 oz");
    await rename(fourth.id, "Quillmoor Wax Polish, 64 oz");
    const shape = ({ groups }: Awaited<ReturnType<typeof apply>>) =>
      groups
        .map((group) => group.members.map((row) => row.name).sort())
        .sort((a, b) => a.join().localeCompare(b.join()));
    const preview = await groupProducts(ctx.db, ctx.actor, {}, byItemName);
    expect(shape(await apply())).toEqual(shape(preview));
    expect((await members(small.id)).sort()).toEqual(shape(preview)[0]);
    expect((await members(large.id)).sort()).toEqual(shape(preview)[1]);
    expect(await members(bracket.id)).toEqual([]);
    expect(await apply()).toMatchObject({ changed: 0 });
  });

  it("pages whole brands, whatever is renamed in between", async () => {
    await three();
    const fennwick = await brand("Fennwick");
    const twine = await item("Fennwick Twine, 4 oz", fennwick);
    await item("Fennwick Twine, 8 oz", fennwick);
    const first = await apply({ batchSize: 1 });
    expect(first.nextAfterBrandId).not.toBeNull();
    await rename(twine.id, "Fennwick Twine, 2 oz");
    const last = await apply({ afterBrandId: first.nextAfterBrandId });
    expect(last).toMatchObject({ remaining: 0, nextAfterBrandId: null });
    expect(first.scanned + last.scanned).toBe(5);
    expect(await members(twine.id)).toHaveLength(2);
  });

  it("undoes only into the group a Product left, under the same words and brand", async () => {
    const { brandId, small, medium, large } = await three();
    await apply();
    await rename(small.id, "Quillmoor Lamp Oil, 40 oz");
    await rename(large.id, "Quillmoor Wax Polish, 32 oz");
    const batch = await apply();
    const late = await item("Quillmoor Lamp Oil, 4 oz", brandId);
    await placeProduct(ctx.db, late.id, byItemName);
    expect(await members(late.id)).toHaveLength(3);
    const { restored, skipped } = await undo(batch);
    expect(restored).toEqual([]);
    expect(
      Object.fromEntries(skipped.map(({ id, reason }) => [id, reason])),
    ).toEqual({
      [small.shortcode]: "facts_changed",
      [large.shortcode]: "group_changed",
    });
    expect(await keyOf(large.id)).toBeNull();

    await getDb(ctx.db)
      .update(product)
      .set({ brandId: null })
      .where(eq(product.id, medium.id));
    expect((await undo(await apply())).skipped).toEqual([
      expect.objectContaining({
        id: medium.shortcode,
        reason: "brand_changed",
      }),
    ]);
    expect(await keyOf(medium.id)).toBeNull();
  });

  it("drops a placement asked before an undo", async () => {
    const { small } = await three();
    const placed = await placeProduct(ctx.db, small.id, {
      split: async (...args) => {
        await undo(await apply());
        return byItemName.split(...args);
      },
    });
    expect(placed).toBe(false);
    expect(await members(small.id)).toEqual([]);
    expect(await productsAwaitingPlacement(ctx.db, null, 10)).toEqual([]);
  });

  it("finds an old Product whose edit lost its job, only with a brand", async () => {
    const { small } = await three();
    const loose = await item("Quillmoor Lamp Oil, 6 oz", null);
    await getDb(ctx.db)
      .update(product)
      .set({ createdAt: sql`now() - interval '9 days'` });
    await rename(small.id, "Quillmoor Lamp Oil, 7 oz");
    await rename(loose.id, "Quillmoor Lamp Oil, 5 oz");
    expect(await productsAwaitingPlacement(ctx.db, null, 10)).toEqual([
      small.id,
    ]);
  });

  it("replays a stored Answer under the hash it records", async () => {
    const { brandId } = await three();
    const set = await loadBrandInputs(ctx.db, [brandId]);
    const spec = modelAskSpecFor(PRODUCT_GROUP_FEATURE);
    const value = { groups: [[1, 2]], items: [] };
    const answerHash = await productGroupAnswerHash(set);
    await getDb(ctx.db)
      .insert(answer)
      .values({
        inputHash: answerHash,
        feature: spec.feature,
        producer: spec.producer,
        promptVersion: spec.promptVersion,
        output: sql`${JSON.stringify({ value, model: PRODUCT_GROUP_FEATURE.model })}::jsonb`,
      });
    expect(await productGroupPorts.split(ctx.db, set, null)).toEqual({
      split: value,
      answerHash,
    });
  });
});
