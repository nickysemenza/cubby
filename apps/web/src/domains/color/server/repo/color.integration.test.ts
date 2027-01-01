import { setColorInput } from "@cubby/schemas/color";
import { actorInRun, systemActor } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { resolveNamedColor } from "~/domains/color/server/policy/resolve-color";
import {
  fillProductColors,
  undoColorFill,
} from "~/domains/color/server/service/fill-product-colors";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import {
  createColor,
  learnProductColor,
  type ColorPorts,
} from "~/server/ai/fields/color-names";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { runFieldFillJob } from "~/server/ai/fields/fill-job";
import { assignmentsInForce } from "~/server/ai/fields/repo/field-decisions";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  auditLog,
  product,
  productCatalogEntry,
  productCategory,
  vendor,
  run,
} from "~/server/db/schema";
import { color } from "~/server/db/tables/color";
import { decision } from "~/server/db/tables/field-provenance";
import { WorkDeferredError } from "~/server/errors/work-errors";

import { deleteColor, loadColorBook, setColor, undoColorChange } from "./color";
import {
  readColorProducts,
  readColorTree,
  readProductColor,
  setProductColor,
} from "./color-read";
import * as colorWrites from "./product-color-write";
import { fillTitleColor } from "./product-color-write";

describe("Colors", () => {
  const ctx = withTestDb();
  const agent = () => ({ ...ctx.actor, agentId: "synthetic-agent" });

  const brandNamed = (name: string) =>
    insertFieldsFixture(ctx.db, "vendor", { name });
  const save = (values: z.input<typeof setColorInput>, actor = ctx.actor) =>
    setColor(ctx.db, setColorInput.parse(values), actor);
  const rowsOf = (brandId: VendorId) =>
    getDb(ctx.db).select().from(color).where(eq(color.brandId, brandId));
  const rowOf = async (code: string) =>
    (
      await getDb(ctx.db).select().from(color).where(eq(color.shortcode, code))
    )[0]!;
  const productRow = async (id: ProductId) =>
    (await getDb(ctx.db).select().from(product).where(eq(product.id, id)))[0]!;
  const changesOf = async (code: string) =>
    (
      await getDb(ctx.db)
        .select({ value: decision.value, actorKind: decision.actorKind })
        .from(decision)
        .where(eq(decision.subject, `color:${(await rowOf(code)).id}`))
        .orderBy(decision.at)
    ).map(({ value, actorKind }) => ({ ...(value as object), actorKind }));

  const ports = (over: Partial<ColorPorts> = {}): ColorPorts => ({
    meaning: async () => ({ family: null, common: false, hex: null }),
    titleColor: async () => ({ color: null, answerHash: "synthetic" }),
    ...over,
  });

  describe("authority", () => {
    it("keeps the better source and lets a person correct anything", async () => {
      const brand = await brandNamed("Synthetic Precedence");
      const base = { name: "Fog", brandId: brand.shortcode };
      await save({ ...base, family: "Gray", hex: "#777777", source: "photo" });
      await save({ ...base, family: "Blue", source: "ai" });
      expect(await rowsOf(brand.id)).toMatchObject([
        { family: "Gray", hex: "#777777", source: "photo" },
      ]);
      await save({ ...base, family: "Navy", source: "manufacturer" });
      const fixed = await save({ ...base, family: "Green", hex: "#0a0b0c" });
      expect(fixed).toMatchObject({
        family: "Green",
        hex: "#0A0B0C",
        source: "member",
      });
      await save({ ...base, family: "Navy", source: "manufacturer" });
      expect(await rowsOf(brand.id)).toMatchObject([{ family: "Green" }]);
    });

    it("never lets an agent or the system write as a person, or remove a person's color", async () => {
      const brand = await brandNamed("Synthetic Authority");
      const base = { brandId: brand.shortcode, family: "Gray" } as const;
      for (const actor of [agent(), systemActor()])
        expect(
          await save({ ...base, name: `By ${actor.channel}` }, actor),
        ).toMatchObject({ source: "manufacturer" });

      const mine = await save({ ...base, name: "Mine" });
      expect(
        await save({ ...base, name: "Mine", family: "Red" }, agent()),
      ).toMatchObject({ family: "Gray", source: "member" });
      await expect(deleteColor(ctx.db, mine.id, agent())).rejects.toMatchObject(
        {
          message: expect.stringContaining("only a person"),
        },
      );
      await expect(
        undoColorChange(ctx.db, mine.id, agent()),
      ).rejects.toMatchObject({
        message: expect.stringContaining("only a person"),
      });
      expect(await rowOf(mine.id)).toMatchObject({ deletedAt: null });
      expect(await deleteColor(ctx.db, mine.id, ctx.actor)).toEqual({
        id: mine.id,
        deleted: true,
      });
    });

    it("refuses a brand that is deleted while the color waits", async () => {
      const brand = await brandNamed("Synthetic Vanishing");
      let saving: Promise<unknown> | undefined;
      await withTransaction(ctx.db, async (tx) => {
        await tx
          .select()
          .from(vendor)
          .where(eq(vendor.id, brand.id))
          .for("update");
        saving = save({
          name: "Late",
          brandId: brand.shortcode,
          family: "Red",
        }).then(
          () => "saved",
          (error: unknown) => error,
        );
        await new Promise((resolve) => setTimeout(resolve, 150));
        await tx
          .update(vendor)
          .set({ deletedAt: new Date() })
          .where(eq(vendor.id, brand.id));
      });
      expect(await saving).toMatchObject({ code: "NOT_FOUND" });
      expect(await rowsOf(brand.id)).toEqual([]);
    });
  });

  describe("undo", () => {
    it("records who changed what and puts each step back", async () => {
      const brand = await brandNamed("Synthetic History");
      const base = { name: "Moss", brandId: brand.shortcode };
      const { id } = await save({ ...base, family: "Green" });
      expect(await undoColorChange(ctx.db, id, ctx.actor)).toBeNull();
      expect((await rowOf(id)).deletedAt).not.toBeNull();
      await expect(
        undoColorChange(ctx.db, id, ctx.actor),
      ).rejects.toMatchObject({
        message: expect.stringContaining("no change"),
      });

      const again = await save({ ...base, family: "Green", hex: "#335533" });
      await save({ ...base, family: "Brown", hex: "#553311" });
      expect(await undoColorChange(ctx.db, again.id, ctx.actor)).toMatchObject({
        family: "Green",
        hex: "#335533",
      });
      await deleteColor(ctx.db, again.id, ctx.actor);
      expect(await undoColorChange(ctx.db, again.id, ctx.actor)).toMatchObject({
        id: again.id,
        family: "Green",
        hex: "#335533",
      });
      expect(await changesOf(again.id)).toMatchObject([
        { action: "create", before: null, after: { family: "Green" } },
        {
          action: "change",
          before: { family: "Green", hex: "#335533" },
          after: { family: "Brown", hex: "#553311" },
          actorKind: "member",
        },
        { action: "undo", after: { family: "Green" } },
        { action: "delete", before: { family: "Green" }, after: null },
        { action: "undo", before: null, after: { hex: "#335533" } },
      ]);
    });

    it("lets only a person undo what a person did", async () => {
      const brand = await brandNamed("Synthetic Person");
      const guess = await save({
        name: "Moss",
        brandId: brand.shortcode,
        family: "Green",
        source: "ai",
      });
      // The row was never a person's, but its delete is.
      await deleteColor(ctx.db, guess.id, ctx.actor);
      for (const actor of [agent(), systemActor()])
        await expect(
          undoColorChange(ctx.db, guess.id, actor),
        ).rejects.toMatchObject({
          message: expect.stringContaining("only a person"),
        });
      expect((await rowOf(guess.id)).deletedAt).not.toBeNull();
      expect(await undoColorChange(ctx.db, guess.id, ctx.actor)).toMatchObject({
        family: "Green",
      });
    });

    it("undoes one save, not a later one", async () => {
      const brand = await brandNamed("Synthetic Receipt");
      const base = { name: "Clay", brandId: brand.shortcode };
      const first = await save({ ...base, family: "Brown" });
      expect(first.changed).toBe(true);
      expect((await save({ ...base, family: "Brown" })).changed).toBe(false);
      await getDb(ctx.db)
        .update(color)
        .set({ updatedAt: new Date(Date.parse(first.updatedAt) - 5_000) })
        .where(eq(color.shortcode, first.id));
      const second = await save({ ...base, family: "Red" });
      await expect(
        undoColorChange(ctx.db, first.id, ctx.actor, {
          savedAt: new Date(Date.parse(first.updatedAt) - 5_000).toISOString(),
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining("changed since"),
      });
      expect(
        await undoColorChange(ctx.db, first.id, ctx.actor, {
          savedAt: second.updatedAt,
        }),
      ).toMatchObject({ family: "Brown" });
    });

    it("refuses once the color changed or its name was taken", async () => {
      const brand = await brandNamed("Synthetic Refusal");
      const base = { name: "Clay", brandId: brand.shortcode };
      const first = await save({ ...base, family: "Brown" });
      await getDb(ctx.db)
        .update(color)
        .set({ hex: "#ABCDEF" })
        .where(eq(color.shortcode, first.id));
      await expect(
        undoColorChange(ctx.db, first.id, ctx.actor),
      ).rejects.toMatchObject({
        message: expect.stringContaining("changed since"),
      });
      await deleteColor(ctx.db, first.id, ctx.actor);
      const second = await save({ ...base, family: "Red" });
      await expect(
        undoColorChange(ctx.db, first.id, ctx.actor),
      ).rejects.toMatchObject({ message: expect.stringContaining(second.id) });
      expect(await rowOf(second.id)).toMatchObject({ family: "Red" });
    });
  });

  it("folds two brands' colors, keeping the better source, then the keeper", async () => {
    const keeper = await brandNamed("Synthetic Keeper");
    const loser = await brandNamed("Synthetic Loser");
    const both = async (
      name: string,
      kept: Pick<z.input<typeof setColorInput>, "family" | "source">,
      lost: Pick<z.input<typeof setColorInput>, "family" | "source">,
    ) => [
      await save({ name, brandId: keeper.shortcode, ...kept }),
      await save({ name, brandId: loser.shortcode, ...lost }),
    ];
    const [mine, theirs] = await both(
      "Fog",
      { family: "Gray" },
      { family: "Blue" },
    );
    const [guess, stated] = await both(
      "Ember",
      { family: "Red", source: "ai" },
      { family: "Orange", source: "manufacturer" },
    );
    const only = await save({
      name: "Dune",
      brandId: loser.shortcode,
      family: "Beige",
    });
    await mergeVendors(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      ctx.actor,
    );
    const live = (await rowsOf(keeper.id)).filter((row) => !row.deletedAt);
    expect(live.map(({ shortcode }) => shortcode).sort()).toEqual(
      [mine!.id, stated!.id, only.id].sort(),
    );
    expect(await changesOf(theirs!.id)).toMatchObject([
      { action: "create" },
      { action: "merge", before: { family: "Blue" }, after: null },
    ]);
    expect((await changesOf(guess!.id)).at(-1)).toMatchObject({
      action: "merge",
      before: { family: "Red", source: "ai" },
    });

    // The dropped value comes back to the surviving brand once its name is free.
    await expect(
      undoColorChange(ctx.db, theirs!.id, ctx.actor),
    ).rejects.toMatchObject({ message: expect.stringContaining(mine!.id) });
    await deleteColor(ctx.db, mine!.id, ctx.actor);
    expect(await undoColorChange(ctx.db, theirs!.id, ctx.actor)).toMatchObject({
      family: "Blue",
      brand: { id: keeper.shortcode },
    });
  });

  describe("first sight", () => {
    it("describes a name once for every later product", async () => {
      const brand = await brandNamed("Synthetic First Sight");
      const other = await brandNamed("Synthetic Second Brand");
      const meaning = vi.fn<ColorPorts["meaning"]>(async (_db, { name }) =>
        name === "Olive"
          ? { family: "Green", common: true, hex: "#708238" }
          : { family: "Blue", common: false, hex: "#0000FF" },
      );
      const learn = async (color: string, brandId: VendorId | null) => {
        const item = await insertFieldsFixture(ctx.db, "product", {
          name: `Synthetic ${crypto.randomUUID()}`,
          brandId,
          color,
        });
        await learnProductColor(ctx.db, item.id, {
          actor: systemActor(),
          ports: ports({ meaning }),
        });
        return (
          await readProductColor(ctx.db, {
            productId: parseShortcodeFor("product", item.shortcode),
          })
        ).color;
      };
      expect(await learn("Olive", brand.id)).toEqual({
        name: "Olive",
        families: ["Green"],
        pattern: "solid",
        hexes: ["#708238"],
        from: "word",
      });
      expect(await learn("Matte olive", other.id)).toMatchObject({
        from: "word",
      });
      // Nobody has seen a made-up name, so its guessed shade is not kept.
      expect(await learn("Quiet Harbor", brand.id)).toMatchObject({
        families: ["Blue"],
        from: "family",
      });
      expect(await learn("Quiet Harbor", brand.id)).toMatchObject({
        families: ["Blue"],
      });
      expect(meaning).toHaveBeenCalledTimes(2);
      expect(await rowsOf(brand.id)).toMatchObject([
        { name: "Quiet Harbor", hex: null, source: "ai" },
      ]);

      // A deleted color stays deleted until somebody asks for it.
      const [made] = await rowsOf(brand.id);
      await deleteColor(ctx.db, made!.shortcode, ctx.actor);
      expect(await learn("Quiet Harbor", brand.id)).toMatchObject({
        pattern: "unknown",
      });
      expect(meaning).toHaveBeenCalledTimes(2);
    });

    it("describes the color a table shows for a product without its own", async () => {
      const brand = await brandNamed("Synthetic Table Color");
      const known = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Crate in Black with Yellow Lid",
        brandId: brand.id,
      });
      const item = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Crate in Black with Playa Lid",
        brandId: brand.id,
      });
      await getDb(ctx.db)
        .insert(productCatalogEntry)
        .values([
          {
            productId: known.id,
            factsHash: "synthetic-known",
            facts: { color: { value: "Black with Yellow Lid", from: "name" } },
          },
          {
            productId: item.id,
            factsHash: "synthetic",
            facts: { color: { value: "Black with Playa Lid", from: "name" } },
          },
        ]);
      const meaning = vi.fn<ColorPorts["meaning"]>(async () => ({
        family: "Yellow",
        common: true,
        hex: null,
      }));
      await learnProductColor(ctx.db, known.id, {
        actor: systemActor(),
        ports: ports({ meaning }),
      });
      expect(meaning).not.toHaveBeenCalled();
      expect(
        resolveNamedColor(await loadColorBook(ctx.db), {
          brandId: brand.id,
          color: "Black with Yellow Lid",
        }),
      ).toMatchObject({ pattern: "split", families: ["Black", "Yellow"] });
      await learnProductColor(ctx.db, item.id, {
        actor: systemActor(),
        ports: ports({ meaning }),
      });
      expect(meaning.mock.calls.map(([, { name }]) => name)).toEqual(["Playa"]);
      expect(
        resolveNamedColor(await loadColorBook(ctx.db), {
          brandId: brand.id,
          color: "Black with Playa Lid",
        }),
      ).toMatchObject({ pattern: "split", families: ["Black", "Yellow"] });
      expect((await productRow(item.id)).color).toBeNull();
    });

    it("never asks for a deleted part name's color, or twice for one it knows", async () => {
      const brand = await brandNamed("Synthetic Part Name");
      const made = await setColor(
        ctx.db,
        {
          name: "Playa Lid",
          brandId: brand.shortcode,
          family: "Pink",
          hex: null,
          source: "member",
        },
        ctx.actor,
      );
      await deleteColor(ctx.db, made.id, ctx.actor);
      const learn = async (color: string, times = 1) => {
        const item = await insertFieldsFixture(ctx.db, "product", {
          name: `Synthetic Bin in ${color}`,
          brandId: brand.id,
          color,
        });
        const meaning = vi.fn<ColorPorts["meaning"]>(async () => ({
          family: "Blue",
          common: false,
          hex: null,
        }));
        for (let i = 0; i < times; i += 1)
          await learnProductColor(ctx.db, item.id, {
            actor: systemActor(),
            ports: ports({ meaning }),
          });
        return meaning.mock.calls.map(([, { name }]) => name);
      };
      expect(await learn("Playa Lid")).toEqual([]);
      expect(await learn("Fog & Ember & Matte", 2)).toEqual(["Fog & Ember"]);
    });

    it("learns a name again after an undo or a merge, not after a delete", async () => {
      const brand = await brandNamed("Synthetic Relearn");
      const other = await brandNamed("Synthetic Relearn Twin");
      const plan = (name: string, brandId = brand.id) => ({
        brandId,
        values: {
          name,
          family: "Blue" as const,
          hex: null,
          source: "ai" as const,
        },
      });
      const code = (saved: Awaited<ReturnType<typeof createColor>>) =>
        saved!.row.shortcode;
      const learn = (name: string, brandId = brand.id) =>
        createColor(ctx.db, plan(name, brandId), systemActor());

      const undone = code(await learn("Tide"));
      await undoColorChange(ctx.db, undone, systemActor());
      const again = code(await learn("Tide"));
      expect(again).not.toBe(undone);
      await deleteColor(ctx.db, again, ctx.actor);
      expect(await learn("Tide")).toBeNull();
      // A person can still bring it back, and Cubby then uses that entry.
      const back = await save({
        name: "Tide",
        brandId: brand.shortcode,
        family: "Navy",
      });
      expect(code(await learn("Tide"))).toBe(back.id);

      const twin = code(await learn("Reef"));
      await learn("Reef", other.id);
      await mergeVendors(
        ctx.db,
        { keepId: brand.shortcode, mergeIds: [other.shortcode] },
        ctx.actor,
      );
      await undoColorChange(ctx.db, twin, systemActor());
      expect(await learn("Reef")).not.toBeNull();
    });

    it("keeps a color deleted while Cubby waits to write it", async () => {
      const brand = await brandNamed("Synthetic Waiting");
      const plan = {
        brandId: brand.id,
        values: {
          name: "Tide",
          family: "Blue" as const,
          hex: null,
          source: "ai" as const,
        },
      };
      const first = await createColor(ctx.db, plan, systemActor());
      let writing: ReturnType<typeof createColor> | undefined;
      await withTransaction(ctx.db, async (tx) => {
        await deleteColor(
          databaseForTransaction(tx),
          first!.row.shortcode,
          ctx.actor,
        );
        writing = createColor(ctx.db, plan, systemActor());
        await new Promise((resolve) => setTimeout(resolve, 150));
      });
      expect(await writing).toBeNull();
      expect(await rowsOf(brand.id)).toHaveLength(1);
    });

    it("keeps a brandless made-up name and an overlong one out of Colors", async () => {
      const brand = await brandNamed("Synthetic Limits");
      const meaning = vi.fn<ColorPorts["meaning"]>(async () => ({
        family: "Blue",
        common: false,
        hex: null,
      }));
      const make = (color: string, brandId: VendorId | null) =>
        insertFieldsFixture(ctx.db, "product", {
          name: `Synthetic ${crypto.randomUUID()}`,
          brandId,
          color,
        });
      const loose = await make("Quiet Harbor", null);
      const long = await make("Quiet Harbor ".repeat(10).trim(), brand.id);
      const options = { actor: systemActor(), ports: ports({ meaning }) };
      for (const { id } of [loose, long])
        await learnProductColor(ctx.db, id, options);
      expect(meaning).toHaveBeenCalledTimes(1);
      expect(
        await fillProductColors(
          ctx.db,
          {
            productIds: [parseShortcodeFor("product", long.shortcode)],
            dryRun: false,
          },
          ctx.actor,
          options.ports,
        ),
      ).toMatchObject({
        createdColorIds: [],
        products: [
          { colors: [], error: expect.stringContaining("at most 120") },
        ],
      });
      expect(await getDb(ctx.db).select().from(color)).toEqual([]);
    });

    it("writes nothing once its run is cancelled", async () => {
      const brand = await brandNamed("Synthetic Cancelled");
      const [apparel] = await getDb(ctx.db)
        .select({ id: productCategory.id })
        .from(productCategory)
        .where(eq(productCategory.feature, "apparel"));
      const attempt = async (stopAt: "title" | "meaning") => {
        const runId = await ensureRun(ctx.db, ctx.actor, {
          purpose: "ai_suggest",
        });
        const stop = () =>
          getDb(ctx.db)
            .update(run)
            .set({ status: "cancelled", failureCode: "user_cancelled" })
            .where(eq(run.id, runId));
        const item = await insertFieldsFixture(ctx.db, "product", {
          name: `Trail Sock Quiet Harbor ${stopAt}`,
          brandId: brand.id,
          categoryId: apparel!.id,
          color: stopAt === "meaning" ? "Quiet Harbor" : null,
        });
        const meaning = vi.fn<ColorPorts["meaning"]>(async () => {
          await stop();
          return { family: "Blue", common: false, hex: null };
        });
        const actor = actorInRun(systemActor(), runId);
        await expect(
          learnProductColor(ctx.db, item.id, {
            actor,
            ports: ports({
              meaning,
              titleColor: async () => {
                await stop();
                return { color: "Quiet Harbor", answerHash: "title" };
              },
            }),
          }),
        ).rejects.toThrow("cancelled");
        expect(meaning).toHaveBeenCalledTimes(stopAt === "meaning" ? 1 : 0);
        return { item, actor };
      };
      const { item, actor } = await attempt("title");
      await attempt("meaning");
      // The write transactions check again by themselves.
      expect(
        await fillTitleColor(
          ctx.db,
          item.id,
          { name: item.name, color: "Quiet Harbor", answerHash: "title" },
          actor,
        ),
      ).toBe(false);
      expect(
        await createColor(
          ctx.db,
          {
            brandId: brand.id,
            values: {
              name: "Quiet Harbor",
              family: "Blue",
              hex: null,
              source: "ai",
            },
          },
          actor,
        ),
      ).toBeNull();
      expect((await productRow(item.id)).color).toBeNull();
      expect(await rowsOf(brand.id)).toEqual([]);
    });

    it("waits for funding only while its run is live", async () => {
      const brand = await brandNamed("Synthetic Waiting");
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
      });
      const item = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Waiting Sock",
        brandId: brand.id,
        color: "Quiet Harbor",
      });
      const enqueue = vi.fn(async () => true);
      const attempt = (stop: boolean) =>
        runFieldFillJob(
          ctx.db,
          { entity: "product", recordId: item.id, fields: ["color"], runId },
          {
            enqueue,
            color: ports({
              meaning: async () => {
                if (stop)
                  await getDb(ctx.db)
                    .update(run)
                    .set({ status: "cancelled", failureCode: "user_cancelled" })
                    .where(eq(run.id, runId));
                throw new WorkDeferredError(
                  "Synthetic wait",
                  new Date(Date.now() + 60_000),
                  "ai_funding_window",
                );
              },
            }),
          },
        );
      await attempt(false);
      expect(enqueue).toHaveBeenCalledTimes(1);
      await attempt(true);
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it("leaves a stock code unknown unless the product's name states its color", async () => {
      const [apparel] = await getDb(ctx.db)
        .select({ id: productCategory.id })
        .from(productCategory)
        .where(eq(productCategory.feature, "apparel"));
      const brand = await brandNamed("Synthetic Codes");
      const meaning = vi.fn<ColorPorts["meaning"]>(async () => ({
        family: "Green",
        common: true,
        hex: "#00FF00",
      }));
      const learn = async (
        name: string,
        states: string | null,
        brandId: VendorId | null = brand.id,
      ) => {
        const item = await insertFieldsFixture(ctx.db, "product", {
          name,
          brandId,
          categoryId: apparel!.id,
          color: "XQZT",
        });
        await learnProductColor(ctx.db, item.id, {
          actor: systemActor(),
          ports: ports({
            meaning,
            titleColor: async () => ({ color: states, answerHash: "title" }),
          }),
        });
      };
      await learn("Trail Vest", null);
      await learn("Trail Vest XQZT", "XQZT");
      // Another brand's code would not mean the same color.
      await learn("Trail Vest Navy XQZT unbranded", "Navy", null);
      expect(meaning).not.toHaveBeenCalled();
      expect(await getDb(ctx.db).select().from(color)).toEqual([]);

      await learn("Trail Vest Navy XQZT", "Navy");
      expect(meaning).not.toHaveBeenCalled();
      expect(await rowsOf(brand.id)).toMatchObject([
        { name: "XQZT", family: "Navy", hex: null, source: "ai" },
      ]);
    });

    it("lets concurrent first sights make one entry and overwrite nothing", async () => {
      const brand = await brandNamed("Synthetic Concurrent");
      const plan = (family: "Blue" | "Green") => ({
        brandId: brand.id,
        values: { name: "Tide", family, hex: null, source: "ai" as const },
      });
      const saved = await Promise.all(
        (["Blue", "Green", "Blue", "Green"] as const).map((family) =>
          createColor(ctx.db, plan(family), systemActor()),
        ),
      );
      const rows = await rowsOf(brand.id);
      expect(rows).toHaveLength(1);
      expect(saved.filter((entry) => entry!.written)).toHaveLength(1);
      expect(new Set(saved.map((entry) => entry!.row.family)).size).toBe(1);
      await createColor(ctx.db, plan("Green"), systemActor());
      expect(await rowsOf(brand.id)).toEqual(rows);
    });
  });

  describe("a product's own color", () => {
    const seed = async (facts: Partial<typeof product.$inferInsert> = {}) => {
      const brand = await brandNamed(`Synthetic ${crypto.randomUUID()}`);
      const item = await insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic ${crypto.randomUUID()}`,
        brandId: brand.id,
        color: "Fog",
        ...facts,
      });
      return {
        brand,
        item,
        code: parseShortcodeFor("product", item.shortcode),
      };
    };

    it("is held, audited and shown as given, then released", async () => {
      const { brand, item, code } = await seed();
      await save({
        name: "Fog",
        brandId: brand.shortcode,
        family: "Gray",
        hex: "#777777",
      });
      const own = {
        family: "Blue",
        secondaryFamily: "White",
        // A person's shade need not look like the family they chose.
        hex: "#FFCC00",
      } as const;
      expect(
        await setProductColor(ctx.db, { productId: code, own }, ctx.actor),
      ).toMatchObject({
        own,
        color: { name: "Fog", families: ["Blue", "White"], pattern: "split" },
        record: { name: "Fog", family: "Gray" },
        productCount: 1,
      });
      expect(
        [
          ...(await assignmentsInForce(ctx.db, "product", item.id, [
            "colorFamily",
            "secondaryColorFamily",
            "colorSwatchHex",
          ])),
        ].map(([field]) => field),
      ).toHaveLength(3);
      const [audit] = await getDb(ctx.db)
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(
          and(eq(auditLog.entityId, item.id), eq(auditLog.action, "update")),
        );
      expect(audit?.changes).toMatchObject({
        colorFamily: { to: "Blue" },
        colorSwatchHex: { to: "#FFCC00" },
      });
      expect(
        await setProductColor(
          ctx.db,
          { productId: code, own: null },
          ctx.actor,
        ),
      ).toMatchObject({
        own: null,
        color: { families: ["Gray"], hexes: ["#777777"], from: "brand" },
      });
      expect(await productRow(item.id)).toMatchObject({
        colorFamily: null,
        secondaryColorFamily: null,
        colorSwatchHex: null,
      });
    });

    it("goes back to having no color when that is what was undone", async () => {
      const { brand, code, item } = await seed();
      await save({ name: "Fog", brandId: brand.shortcode, family: "Gray" });
      await updateProduct(ctx.db, item.id, { colorFamily: "Red" }, ctx.actor);
      await updateProduct(ctx.db, item.id, { colorFamily: null }, ctx.actor);
      const before = await readProductColor(ctx.db, { productId: code });
      expect(before).toMatchObject({
        own: null,
        unset: ["colorFamily"],
        color: { families: [] },
      });
      await setProductColor(
        ctx.db,
        {
          productId: code,
          own: { family: "Blue", secondaryFamily: null, hex: "#0000FF" },
        },
        ctx.actor,
      );
      expect(
        await setProductColor(
          ctx.db,
          { productId: code, own: null, unset: before.unset },
          ctx.actor,
        ),
      ).toEqual(before);
    });

    it("draws a held family in the brand's shade of it", async () => {
      const { brand, code } = await seed();
      await save({
        name: "Fog",
        brandId: brand.shortcode,
        family: "Blue",
        hex: "#6688AA",
      });
      expect(
        await setProductColor(
          ctx.db,
          {
            productId: code,
            own: { family: "Blue", secondaryFamily: null, hex: null },
          },
          ctx.actor,
        ),
      ).toMatchObject({ color: { hexes: ["#6688AA"], from: "brand" } });
    });

    it("drops a shade when only its family is corrected", async () => {
      const { item, code } = await seed();
      await setProductColor(
        ctx.db,
        {
          productId: code,
          own: { family: "Blue", secondaryFamily: null, hex: "#0000FF" },
        },
        ctx.actor,
      );
      await updateProduct(ctx.db, item.id, { colorFamily: "Red" }, ctx.actor);
      expect(await productRow(item.id)).toMatchObject({
        colorFamily: "Red",
        colorSwatchHex: null,
      });
    });
  });

  it("groups colors from family to word to brand to products", async () => {
    const brand = await brandNamed("Synthetic Tree");
    const add = (color: string, brandId: VendorId | null = brand.id) =>
      insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic ${color} ${crypto.randomUUID()}`,
        brandId,
        color,
      });
    const word = await save({
      name: "Storm",
      brandId: null,
      family: "Gray",
      hex: "#707070",
    });
    await save({ name: "Fog", brandId: brand.shortcode, family: "Gray" });
    const fog = await add("Fog");
    await add("Matte Fog");
    await add("Storm");
    await add("Unheard Of");
    await add("Storm", null);
    await setProductColor(
      ctx.db,
      {
        productId: parseShortcodeFor("product", fog.shortcode),
        own: { family: "Red", secondaryFamily: null, hex: null },
      },
      ctx.actor,
    );
    const tree = await readColorTree(ctx.db, {});
    const group = (name: string, owner: string | null = brand.shortcode) =>
      tree.colors.find(
        (entry) => entry.name === name && (entry.brand?.id ?? null) === owner,
      );
    expect(group("Fog")).toMatchObject({
      record: { name: "Fog" },
      wordId: null,
      productCount: 2,
      ownCount: 1,
      shade: { families: ["Gray"], from: "family" },
    });
    expect(group("Fog")?.products).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: fog.shortcode,
          own: true,
          color: expect.objectContaining({ families: ["Red"] }),
        }),
      ]),
    );
    // The brand has no Storm of its own, so its product joins the shared one.
    expect(group("Storm")).toBeUndefined();
    expect(group("Storm", null)).toMatchObject({
      record: { id: word.id },
      wordId: word.id,
      productCount: 2,
      shade: { hexes: ["#707070"], from: "word" },
    });
    expect(group("Unheard Of")).toMatchObject({
      record: null,
      shade: { pattern: "unknown" },
    });
    expect(tree.words).toMatchObject([{ id: word.id }]);
    expect(tree.families.find(({ family }) => family === "Gray")?.count).toBe(
      3,
    );
    const reds = await readColorTree(ctx.db, { family: "Red" });
    expect(reds.colors).toEqual([]);
    expect(reds.families).toEqual(tree.families);
  });

  it("counts blank-color products whose table shows a color, while keeping held no-color out", async () => {
    const brand = await brandNamed("Synthetic Table Chart");
    await save({ name: "Fog", brandId: brand.shortcode, family: "Gray" });
    const own = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Bottle Fog",
      brandId: brand.id,
      color: "Fog",
    });
    const tableFact = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Tote in Fog",
      brandId: brand.id,
    });
    const tableAttr = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Tray",
      brandId: brand.id,
      attributes: { color: "Matte Fog" },
    });
    const heldNoColor = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Bin in Fog",
      brandId: brand.id,
    });
    const splitTable = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Crate in Black with Yellow Lid",
      brandId: brand.id,
    });
    await getDb(ctx.db)
      .insert(productCatalogEntry)
      .values([
        {
          productId: tableFact.id,
          factsHash: "synthetic-fact",
          facts: { color: { value: "Fog", from: "name" } },
        },
        {
          productId: heldNoColor.id,
          factsHash: "synthetic-held",
          facts: { color: { value: "Fog", from: "name" } },
        },
        {
          productId: splitTable.id,
          factsHash: "synthetic-split",
          facts: { color: { value: "Black with Yellow Lid", from: "name" } },
        },
      ]);
    await updateProduct(
      ctx.db,
      heldNoColor.id,
      { colorFamily: "Gray" },
      ctx.actor,
    );
    await updateProduct(
      ctx.db,
      heldNoColor.id,
      { colorFamily: null },
      ctx.actor,
    );

    const tree = await readColorTree(ctx.db, {});
    const fogGroup = tree.colors.find(
      (entry) => entry.name === "Fog" && entry.brand?.id === brand.shortcode,
    );
    expect(fogGroup).toMatchObject({ productCount: 3 });
    expect(fogGroup?.products.map(({ id }) => id).sort()).toEqual(
      [own.shortcode, tableFact.shortcode, tableAttr.shortcode].sort(),
    );
    // The list behind a slice holds exactly what the slice counts.
    const listed = await readColorProducts(ctx.db, { key: fogGroup!.key });
    expect(listed).toMatchObject({ totalCount: 3, nextCursor: null });
    expect(listed.products.map(({ name }) => name)).toEqual([
      "Synthetic Bottle Fog",
      "Synthetic Tote in Fog",
      "Synthetic Tray",
    ]);
    expect(
      await readColorProducts(ctx.db, { key: "VEN-NONE:gone" }),
    ).toMatchObject({ products: [], totalCount: 0 });
    expect(tree.families.find(({ family }) => family === "Gray")?.count).toBe(
      3,
    );
    expect(tree.families.find(({ family }) => family === "Black")?.count).toBe(
      1,
    );
    expect(tree.families.find(({ family }) => family === "Yellow")?.count).toBe(
      1,
    );
    const splitGroup = tree.colors.find(
      (entry) => entry.name === "Black with Yellow Lid" && entry.brand === null,
    );
    expect(splitGroup).toMatchObject({ productCount: 1 });
    expect(splitGroup?.products.map(({ id }) => id)).toEqual([
      splitTable.shortcode,
    ]);

    const productColor = await readProductColor(ctx.db, {
      productId: parseShortcodeFor("product", own.shortcode),
    });
    expect(productColor.productCount).toBe(fogGroup?.productCount);
  });

  it("proposes, applies and undoes fills for named products", async () => {
    const [apparel] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "apparel"));
    const brand = await brandNamed("Synthetic Fill");
    const make = (facts: Partial<typeof product.$inferInsert>) =>
      insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic ${crypto.randomUUID()}`,
        brandId: brand.id,
        categoryId: apparel!.id,
        ...facts,
      });
    const blank = await make({ name: "Trail Sock Quiet Harbor" });
    const named = await make({ color: "Quiet Harbor" });
    const cleared = await make({ name: "Trail Hat Quiet Harbor" });
    await updateProduct(ctx.db, cleared.id, { color: "Red" }, ctx.actor);
    await updateProduct(ctx.db, cleared.id, { color: null }, ctx.actor);
    await getDb(ctx.db)
      .update(product)
      .set({ colorSwatchHex: "#112233" })
      .where(eq(product.id, named.id));
    const meaning = vi.fn<ColorPorts["meaning"]>(async () => ({
      family: "Blue",
      common: false,
      hex: null,
    }));
    const fake = ports({
      meaning,
      titleColor: async () => ({
        color: "Quiet Harbor",
        answerHash: "synthetic-title",
      }),
    });
    const productIds = [blank, named, cleared].map(({ shortcode }) =>
      parseShortcodeFor("product", shortcode),
    );
    const dry = await fillProductColors(
      ctx.db,
      { productIds, dryRun: true },
      ctx.actor,
      fake,
    );
    expect(meaning).toHaveBeenCalledTimes(1);
    expect(dry).toMatchObject({
      withOwnColor: 1,
      createdColorIds: [],
      filledProductIds: [],
    });
    const find = (out: typeof dry, item: { shortcode: string }) =>
      out.products.find(({ productId }) => productId === item.shortcode);
    expect(find(dry, blank)).toMatchObject({
      color: null,
      proposedColor: "Quiet Harbor",
      colors: [{ id: null, action: "create", shared: false, family: "Blue" }],
    });
    // Only the shade is its own, and it still counts.
    expect(find(dry, named)).toMatchObject({ hasOwnColor: true });
    expect(find(dry, cleared)).toMatchObject({
      proposedColor: null,
      colors: [],
    });
    expect(await rowsOf(brand.id)).toEqual([]);
    expect((await productRow(blank.id)).color).toBeNull();

    const applied = await fillProductColors(
      ctx.db,
      { productIds, dryRun: false },
      ctx.actor,
      fake,
    );
    expect(applied.createdColorIds).toHaveLength(1);
    expect(applied.filledProductIds).toEqual([blank.shortcode]);
    expect((await productRow(blank.id)).color).toBe("Quiet Harbor");
    expect((await productRow(cleared.id)).color).toBeNull();

    const receipt = {
      productIds: applied.filledProductIds,
      colorIds: applied.createdColorIds,
    };
    expect(await undoColorFill(ctx.db, receipt, ctx.actor)).toEqual({
      undone: receipt,
      skipped: [],
    });
    expect((await productRow(blank.id)).color).toBeNull();
    // Undone work can be done again, with the same result.
    const second = await fillProductColors(
      ctx.db,
      { productIds, dryRun: false },
      ctx.actor,
      fake,
    );
    const facts = (out: typeof applied) =>
      out.products.map(({ colors, ...rest }) => ({
        ...rest,
        colors: colors.map(({ id: _id, ...color }) => color),
      }));
    expect(facts(second)).toEqual(facts(applied));
    expect(second.filledProductIds).toEqual(applied.filledProductIds);

    // Anything touched since stays, and says why.
    await updateProduct(ctx.db, blank.id, { color: "Red" }, ctx.actor);
    await save({
      name: "Quiet Harbor",
      brandId: brand.shortcode,
      family: "Navy",
    });
    const colorIds = second.createdColorIds;
    const refused = await undoColorFill(
      ctx.db,
      { productIds: second.filledProductIds, colorIds },
      ctx.actor,
    );
    expect(refused).toMatchObject({
      undone: { productIds: [], colorIds: [] },
      skipped: [
        { id: blank.shortcode, reason: expect.any(String) },
        { id: colorIds[0], reason: expect.stringContaining("first filled") },
      ],
    });
    expect((await productRow(blank.id)).color).toBe("Red");
    expect(await rowOf(colorIds[0]!)).toMatchObject({
      family: "Navy",
      deletedAt: null,
    });
  });

  it("lists only what a failed fill really wrote", async () => {
    const [apparel] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "apparel"));
    const brand = await brandNamed("Synthetic Receipt");
    const make = async (facts: Partial<typeof product.$inferInsert>) =>
      parseShortcodeFor(
        "product",
        (
          await insertFieldsFixture(ctx.db, "product", {
            name: `Synthetic ${crypto.randomUUID()}`,
            brandId: brand.id,
            categoryId: apparel!.id,
            ...facts,
          })
        ).shortcode,
      );
    const fill = (id: Awaited<ReturnType<typeof make>>) =>
      fillProductColors(
        ctx.db,
        { productIds: [id], dryRun: false },
        ctx.actor,
        ports({
          meaning: async () => ({ family: "Blue", common: false, hex: null }),
          titleColor: async () => ({ color: "Tide", answerHash: "title" }),
        }),
      );

    const failing = vi
      .spyOn(colorWrites, "fillTitleColor")
      .mockRejectedValueOnce(new Error("Synthetic outage"));
    const blank = await make({ name: "Trail Sock Tide" });
    expect(await fill(blank)).toMatchObject({
      products: [{ error: "Synthetic outage" }],
      filledProductIds: [],
      createdColorIds: [],
    });
    failing.mockRestore();

    // The second name's entry cannot be saved; the first one's was.
    await getDb(ctx.db).execute(
      sql`ALTER TABLE "Color" ADD CONSTRAINT synthetic_outage CHECK (name <> 'Reef') NOT VALID`,
    );
    try {
      const out = await fill(await make({ color: "Tide / Reef" }));
      expect(out.products[0]?.error).toEqual(expect.any(String));
      expect(out.createdColorIds).toEqual(
        (await rowsOf(brand.id)).map(({ shortcode }) => shortcode),
      );
      expect(out.createdColorIds).toHaveLength(1);
    } finally {
      await getDb(ctx.db).execute(
        sql`ALTER TABLE "Color" DROP CONSTRAINT synthetic_outage`,
      );
    }
  });
});
