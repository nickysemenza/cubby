import { productCreateInput } from "@cubby/schemas/entity-contracts/product";
import { productCategoryCreateInput } from "@cubby/schemas/entity-contracts/productCategory";
import {
  type LedgerPartyShortcode,
  parseShortcodeFor,
  type ProductCategoryShortcode,
} from "@cubby/schemas/identifiers";
import {
  rankingLogExperienceInput,
  rankingUpdateExperienceInput,
} from "@cubby/schemas/ranking";
import { eq } from "drizzle-orm";
import { TEST_ACTOR, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import type { z } from "zod";

import {
  createProductCategory,
  readProductCategory,
  updateProductCategory,
} from "~/domains/product-category/server/repo/product-category";
import {
  createProduct,
  deleteProducts,
  updateProduct,
} from "~/domains/product/server/repo/crud";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  inventoryEntry,
  product,
  purchase,
  rankingComparison,
} from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  recordRankingComparison,
  type RankingActor,
  undoRankingComparison,
} from "./comparisons";
import {
  listProductExperiences,
  logProductExperience,
  moveProductExperiences,
  productRatingScopes,
  updateProductExperience,
} from "./product-experiences";
import {
  createRankingFitCache,
  rankingConsensus,
  rankingLeaderboard,
  rankingNextMatch,
} from "./ranking";

describe("product ratings", () => {
  const ctx = withTestDb();
  let keys = 0;

  // The ordinary writers, so a field they drop fails here.
  const category = async (
    name: string,
    values: {
      ratingProfile?: "wine";
      parentId?: ProductCategoryShortcode;
      groupOnly?: boolean;
    } = {},
  ) => {
    const { output } = await createProductCategory(
      ctx.db,
      productCategoryCreateInput.parse({ name, ...values }),
      TEST_ACTOR,
    );
    return {
      id: await resolveOrThrow(ctx.db, "productCategory", output.id),
      shortcode: output.id,
    };
  };

  async function setup(ratingProfile: "wine" | undefined = "wine") {
    const [rated, first, second] = [
      await category("Synthetic rated", { ratingProfile }),
      await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Alpha",
        kind: "member",
      }),
      await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic Beta",
        kind: "member",
      }),
    ];
    const as = (code: LedgerPartyShortcode): RankingActor => ({
      actorLedgerPartyShortcode: code,
      direct: true,
    });
    const alpha = as(first.shortcode);
    const beta = as(second.shortcode);
    const facts = (
      name: string,
      vintage?: string,
      more: { size?: string; categoryId?: string } = {},
    ) => ({
      facts: {
        categoryId: rated.shortcode,
        name,
        brand: "Synthetic Maker",
        attributes: vintage ? { vintage } : {},
        ...more,
      },
    });
    const log = (
      target: Record<string, unknown>,
      more: Omit<
        z.input<typeof rankingLogExperienceInput>,
        "target" | "idempotencyKey"
      > & { idempotencyKey?: string } = {},
      actor = alpha,
    ) =>
      logProductExperience(
        ctx.db,
        rankingLogExperienceInput.parse({
          target,
          idempotencyKey: `synthetic-${++keys}`,
          ...more,
        }),
        actor,
        TEST_ACTOR,
      );
    const tried = async (...args: Parameters<typeof log>) => {
      const result = await log(...args);
      const [experience] = result.experiences;
      if (!experience) throw new Error(`not saved: ${result.status}`);
      return experience;
    };
    const both = {
      participants: [
        { ledgerPartyId: first.shortcode },
        { ledgerPartyId: second.shortcode },
      ],
    };
    const vote = (
      a: string,
      b: string,
      actor = alpha,
      categoryId = rated.shortcode,
      key = `synthetic-vote-${++keys}`,
    ) =>
      recordRankingComparison(
        ctx.db,
        {
          scope: "products",
          categoryId,
          targetAId: a,
          targetBId: b,
          outcome: "a",
          isRecheck: false,
          idempotencyKey: key,
        },
        actor,
      );
    const board = (actor = alpha, categoryId = rated.shortcode) =>
      rankingLeaderboard(
        ctx.db,
        {
          scope: "products",
          categoryId,
          recipePool: "tried",
          includeComedy: false,
          includeRecency: true,
          publishedOnly: false,
        },
        actor,
        { cache: createRankingFitCache() },
      );
    const counted = async (...args: Parameters<typeof board>) =>
      (await board(...args)).stats.activeComparisons;
    const match = (actor = alpha, focusTargetIds: string[] = []) =>
      rankingNextMatch(
        ctx.db,
        {
          scope: "products",
          categoryId: rated.shortcode,
          recipePool: "tried",
          includeComedy: false,
          excludePairKeys: [],
          focusTargetIds,
        },
        actor,
      );
    const edit = (
      experienceId: string,
      more: Omit<z.input<typeof rankingUpdateExperienceInput>, "experienceId">,
      actor = alpha,
    ) =>
      updateProductExperience(
        ctx.db,
        rankingUpdateExperienceInput.parse({ experienceId, ...more }),
        actor,
        TEST_ACTOR,
      );
    const move = (
      experienceIds: string[],
      from: string,
      target: Record<string, unknown>,
    ) =>
      moveProductExperiences(
        ctx.db,
        { experienceIds, fromProductId: from, target } as never,
        TEST_ACTOR,
      );
    const undo = (
      input: { comparisonId?: string; categoryId?: ProductCategoryShortcode },
      actor = alpha,
    ) => undoRankingComparison(ctx.db, { scope: "products", ...input }, actor);
    const productId = (code: string) => resolveOrThrow(ctx.db, "product", code);
    const restate = async (code: string, attributes: Record<string, string>) =>
      updateProduct(ctx.db, await productId(code), { attributes }, TEST_ACTOR);
    return {
      rated,
      first,
      second,
      alpha,
      beta,
      facts,
      log,
      tried,
      both,
      vote,
      board,
      counted,
      match,
      edit,
      move,
      undo,
      productId,
      restate,
    };
  }

  it("keeps a category's setup and a Product's attributes through ordinary edits", async () => {
    const group = await category("Synthetic group", { ratingProfile: "wine" });
    const child = await category("Synthetic child", {
      parentId: group.shortcode,
    });
    const setupOf = async (code: ProductCategoryShortcode) => {
      const row = await readProductCategory(ctx.db, code);
      return [row?.ratingProfile, row?.fieldResolutions?.ratingProfile?.value];
    };
    const use = (ratingProfile: "wine" | null) =>
      updateProductCategory(
        ctx.db,
        group.shortcode,
        { ratingProfile },
        TEST_ACTOR,
      );
    expect(await setupOf(group.shortcode)).toEqual(["wine", "wine"]);
    expect(await setupOf(child.shortcode)).toEqual([null, "wine"]);
    await use(null);
    expect(await setupOf(child.shortcode)).toEqual([null, null]);
    await use("wine");
    await updateProductCategory(
      ctx.db,
      group.shortcode,
      { description: "Unrelated edit" },
      TEST_ACTOR,
    );
    expect(await setupOf(group.shortcode)).toEqual(["wine", "wine"]);

    const make = (attributes: Record<string, string>) =>
      createProduct(
        ctx.db,
        {
          ...productCreateInput.parse({ name: "Synthetic Red", attributes }),
          categoryId: child.id,
          ingredientId: null,
          growsPlantId: null,
        },
        TEST_ACTOR,
      );
    const made = await make({ vintage: "2018" });
    expect(made.attributes).toEqual({ vintage: "2018" });
    const id = await resolveOrThrow(ctx.db, "product", made.id);
    const edit = async (data: Parameters<typeof updateProduct>[2]) => {
      await updateProduct(ctx.db, id, data, TEST_ACTOR);
      const [row] = await getDb(ctx.db)
        .select({ attributes: product.attributes })
        .from(product)
        .where(eq(product.id, id));
      return row?.attributes;
    };
    expect(await edit({ attributes: { vintage: "2019" } })).toEqual({
      vintage: "2019",
    });
    expect(await edit({ notes: "Unrelated edit" })).toEqual({
      vintage: "2019",
    });
    expect(await edit({ attributes: {} })).toEqual({});
  });

  it("logs, matches, asks and retries without touching stock or purchases", async () => {
    const t = await setup();
    const place = await insertFieldsFixture(ctx.db, "place", {
      name: "Synthetic Bistro",
      kind: "restaurant",
    });
    const key = "synthetic-retry";
    const red = await t.tried(t.facts("Synthetic Red", "2019"), {
      idempotencyKey: key,
      date: "2026-01-02",
      placeId: place.shortcode,
      participants: [{ score: 8.5, note: "Plummy" }],
    });
    expect(red).toMatchObject({
      date: "2026-01-02",
      place: { name: "Synthetic Bistro" },
      product: { brand: "Synthetic Maker", attributes: { vintage: "2019" } },
      participants: [
        { ledgerPartyId: t.first.shortcode, score: 8.5, note: "Plummy" },
      ],
    });
    expect(
      (await t.tried(t.facts("Ignored"), { idempotencyKey: key })).id,
    ).toBe(red.id);

    // The same facts reuse the Product; an unknown year is a question.
    const again = await t.tried(t.facts("Synthetic Red", "2019"));
    expect(again.product.id).toBe(red.product.id);
    const unclear = await t.log(t.facts("Synthetic Red"));
    expect(unclear).toMatchObject({
      status: "choose",
      experiences: [],
      candidates: [{ id: red.product.id }],
    });
    const unknown = await t.tried({
      ...t.facts("Synthetic Red"),
      createNew: true,
    });
    const nonVintage = await t.tried({
      ...t.facts("Synthetic Red", "NV"),
      createNew: true,
    });
    const magnum = await t.tried({
      ...t.facts("Synthetic Red", "2019", { size: "1.5 L" }),
      createNew: true,
    });
    expect(magnum.product.id).not.toBe(red.product.id);
    expect(magnum.targetId).toBe(red.targetId);
    expect(
      new Set([red.targetId, unknown.targetId, nonVintage.targetId]).size,
    ).toBe(3);
    expect(
      (await t.board()).entries.map(({ target }) => target.label).toSorted(),
    ).toEqual(["Synthetic Red", "Synthetic Red 2019", "Synthetic Red NV"]);

    const db = getDb(ctx.db);
    for (const table of [inventoryEntry, purchase, expense])
      expect(await db.select().from(table)).toEqual([]);
    const listed = await listProductExperiences(
      ctx.db,
      { productId: red.product.id, limit: 2, cursor: 0 },
      t.alpha,
    );
    // Its page covers the other size, and says there is more.
    expect(listed.items).toHaveLength(2);
    expect(listed.nextCursor).toBe(2);
    await expect(
      deleteProducts(ctx.db, [await t.productId(red.product.id)], TEST_ACTOR),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
  });

  it("shares an experience but keeps each member's note, score and comparisons", async () => {
    const t = await setup();
    const a = await t.tried(t.facts("Synthetic Red", "2019"), {
      participants: [
        { ledgerPartyId: t.first.shortcode, score: 9, note: "Mine" },
        { ledgerPartyId: t.second.shortcode },
      ],
    });
    const b = await t.tried(t.facts("Synthetic White", "2020"), t.both);
    await t.edit(
      a.id,
      { participants: [{ score: 4, note: "Theirs" }] },
      t.beta,
    );
    expect(
      (await t.edit(a.id, { date: "2026-02-03" })).participants,
    ).toMatchObject([
      { score: 9, note: "Mine" },
      { score: 4, note: "Theirs" },
    ]);

    // Blind: nothing in the match gives away a score, rank or prior.
    await t.vote(a.targetId, b.targetId);
    const { match } = await t.match(t.alpha, [a.targetId]);
    expect(match).toMatchObject({
      aScore: null,
      bScore: null,
      isRecheck: true,
      targetA: { seedRating: null, entityKind: "product" },
    });

    // Only the voter speaks for themselves.
    const spoken = {
      scope: "products" as const,
      categoryId: t.rated.shortcode,
      ledgerPartyId: t.second.shortcode,
    };
    await expect(
      undoRankingComparison(ctx.db, spoken, t.alpha),
    ).rejects.toMatchObject({ reason: "HOUSEHOLD_MEMBER_REQUIRED" });
    await expect(
      t.vote(a.targetId, b.targetId, { ...t.alpha, direct: false }),
    ).rejects.toMatchObject({ reason: "HOUSEHOLD_MEMBER_REQUIRED" });

    // Leaving drops eligibility; coming back restores the note, score and vote.
    expect(await t.counted()).toBe(1);
    await t.edit(a.id, { removeParticipantIds: [t.first.shortcode] });
    expect(await t.counted()).toBe(0);
    expect(
      (await t.edit(a.id, { participants: [{}] })).participants,
    ).toContainEqual(expect.objectContaining({ score: 9, note: "Mine" }));
    expect(await t.counted()).toBe(1);
    await t.edit(b.id, { removed: true });
    expect(await t.counted()).toBe(0);
    await t.edit(b.id, { removed: false });
    expect(await t.counted()).toBe(1);
    await expect(
      t.edit(b.id, {
        removeParticipantIds: [t.first.shortcode, t.second.shortcode],
      }),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
  });

  it("rates an unconfigured category with one rank per Product, isolated from others", async () => {
    const t = await setup();
    const jam = await category("Synthetic jam");
    const spread = await category("Synthetic spread", {
      parentId: jam.shortcode,
    });
    const empty = await productRatingScopes(ctx.db, {
      categoryId: jam.shortcode,
    });
    expect(empty.scopes).toMatchObject([
      {
        categoryId: jam.shortcode,
        profileKey: null,
        profile: { sameRank: null },
        experienceCount: 0,
      },
    ]);
    expect(empty.profiles.map(({ key }) => key)).toEqual(["wine"]);

    const red = await t.tried(t.facts("Synthetic Red", "2019"), t.both);
    const white = await t.tried(t.facts("Synthetic White", "2019"), t.both);
    const inJam = (name: string) =>
      t.tried(t.facts(name, undefined, { categoryId: jam.shortcode }), t.both);
    const plum = await inJam("Synthetic plum");
    const fig = await inJam("Synthetic fig");
    // Unconfigured parents and children don't mix.
    const nut = await t.tried(
      t.facts("Synthetic nut", undefined, { categoryId: spread.shortcode }),
    );

    await t.vote(red.targetId, white.targetId);
    await t.vote(plum.targetId, fig.targetId, t.alpha, jam.shortcode);
    await expect(t.vote(red.targetId, plum.targetId)).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });
    await expect(
      t.vote(plum.targetId, nut.targetId, t.alpha, jam.shortcode),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    const [reds, jams] = [
      await t.board(),
      await t.board(t.alpha, jam.shortcode),
    ];
    const codes = ({ entries }: typeof reds) =>
      entries.map(({ target }) => target.id).toSorted();
    expect(codes(reds)).toEqual([red.targetId, white.targetId].toSorted());
    expect(codes(jams)).toEqual([plum.targetId, fig.targetId].toSorted());
    expect(reds.recentComparisons).toHaveLength(1);
    expect(reds.revision).not.toBe(jams.revision);
    expect(reds.entries[0]?.stars).toBeNull();

    const consensus = await rankingConsensus(ctx.db, {
      scope: "products",
      categoryId: jam.shortcode,
      recipePool: "tried",
      includeComedy: false,
      minComparisonsPerMember: 1,
    });
    expect(consensus.entries.map(({ target }) => target.id).toSorted()).toEqual(
      codes(jams),
    );
    expect(consensus.participatingMembers).toHaveLength(1);

    // Undo takes back this category's latest vote, not the newest anywhere.
    await undoRankingComparison(
      ctx.db,
      { scope: "products", categoryId: t.rated.shortcode },
      t.alpha,
    );
    expect(await t.counted()).toBe(0);
    expect(await t.counted(t.alpha, jam.shortcode)).toBe(1);
  });

  it("shares a profile's ranking with children that inherit it", async () => {
    const t = await setup();
    const child = await category("Synthetic child", {
      parentId: t.rated.shortcode,
    });
    const { scopes } = await productRatingScopes(ctx.db, {
      categoryId: child.shortcode,
    });
    // One ranking under its owner's name, filing new Products in the child.
    expect(scopes).toMatchObject([
      {
        categoryId: t.rated.shortcode,
        name: "Synthetic rated",
        profileKey: "wine",
        defaultCategoryId: child.shortcode,
      },
    ]);
    const a = await t.tried(t.facts("Synthetic Red", "2019"));
    const b = await t.tried(
      t.facts("Synthetic White", "2019", { categoryId: child.shortcode }),
    );
    await t.vote(a.targetId, b.targetId, t.alpha, child.shortcode);
    expect(await t.counted()).toBe(1);
  });

  it("carries votes through a whole correction and undo", async () => {
    const t = await setup();
    const a = await t.tried(t.facts("Synthetic Red"));
    const b = await t.tried(t.facts("Synthetic White", "2020"));
    await t.vote(a.targetId, b.targetId);
    await t.restate(a.product.id, { vintage: "2019" });
    expect(await t.counted()).toBe(1);
    expect(
      (await t.board()).entries.map(({ target }) => target.label),
    ).toContain("Synthetic Red 2019");
    await t.restate(a.product.id, {});
    expect(await t.counted()).toBe(1);
  });

  it("moves some experiences with their scores and brings them back", async () => {
    const t = await setup();
    const unknown = t.facts("Synthetic Red");
    const a = await t.tried(unknown, { participants: [{ score: 9 }] });
    const b = await t.tried(unknown, { participants: [{ score: 3 }] });
    const other = await t.tried(t.facts("Synthetic White", "2020"));
    await t.vote(a.targetId, other.targetId);

    const moved = await t.move([a.id], a.product.id, {
      ...t.facts("Synthetic Red", "2018"),
      createNew: true,
    });
    const [now] = moved.experiences;
    expect(now).toMatchObject({
      movedFrom: { id: a.product.id },
      participants: [{ score: 9 }],
      product: { attributes: { vintage: "2018" } },
    });
    // The vote drew on both bottles, so it no longer names one rank.
    expect(await t.counted()).toBe(0);
    await expect(
      t.move([a.id], a.product.id, { productId: other.product.id }),
    ).rejects.toMatchObject({ reason: "RECORD_WORK_STALE" });

    const [back] = (
      await t.move([a.id], now!.product.id, { productId: a.product.id })
    ).experiences;
    expect(back).toMatchObject({ movedFrom: null, targetId: b.targetId });
    expect(await t.counted()).toBe(1);
  });

  it.each(["move", "edit"] as const)(
    "never hands old votes to the last year resolved by %s",
    async (how) => {
      const t = await setup();
      const unknown = t.facts("Synthetic Red");
      const a = await t.tried(unknown);
      const b = await t.tried(unknown);
      const other = await t.tried(t.facts("Synthetic White", "2020"));
      const vote = await t.vote(a.targetId, other.targetId);
      const stored = () =>
        getDb(ctx.db)
          .select()
          .from(rankingComparison)
          .where(eq(rankingComparison.id, vote.id as never));
      const before = await stored();

      const {
        experiences: [first],
      } = await t.move([a.id], a.product.id, {
        ...t.facts("Synthetic Red", "2018"),
        createNew: true,
      });
      const last =
        how === "move"
          ? (
              await t.move([b.id], b.product.id, {
                ...t.facts("Synthetic Red", "2019"),
                createNew: true,
              })
            ).experiences[0]!.product.id
          : (await t.restate(b.product.id, { vintage: "2019" }), b.product.id);
      expect(await t.counted()).toBe(0);
      // Removing the first one doesn't settle it either.
      await t.edit(first!.id, { removed: true });
      expect(await t.counted()).toBe(0);
      await t.edit(first!.id, { removed: false });

      if (how === "move")
        await t.move([b.id], last, { productId: b.product.id });
      else await t.restate(b.product.id, {});
      await t.move([a.id], first!.product.id, { productId: a.product.id });
      expect(await t.counted()).toBe(1);
      expect(await stored()).toEqual(before);
    },
  );

  it("follows a Product between categories and back", async () => {
    const t = await setup();
    const jam = await category("Synthetic jam");
    const a = await t.tried(t.facts("Synthetic Red", "2019"));
    const b = await t.tried(t.facts("Synthetic White", "2020"));
    await t.vote(a.targetId, b.targetId);
    const file = async (categoryId: typeof jam.id) =>
      updateProduct(
        ctx.db,
        await t.productId(a.product.id),
        { categoryId },
        TEST_ACTOR,
      );
    await file(jam.id);
    expect(await t.counted()).toBe(0);
    expect((await t.board()).entries).toHaveLength(1);
    expect(await t.counted(t.alpha, jam.shortcode)).toBe(0);
    await file(t.rated.id);
    expect(await t.counted()).toBe(1);

    // Dropping the setup regroups at once and loses nothing.
    const magnum = await t.tried({
      ...t.facts("Synthetic Red", "2019", { size: "1.5 L" }),
      createNew: true,
    });
    expect(magnum.targetId).toBe(a.targetId);
    const use = (ratingProfile: "wine" | null) =>
      updateProductCategory(
        ctx.db,
        t.rated.shortcode,
        { ratingProfile },
        TEST_ACTOR,
      );
    await use(null);
    expect((await t.board()).entries).toHaveLength(3);
    await use("wine");
    expect((await t.board()).entries).toHaveLength(2);
    expect(await t.counted()).toBe(1);
  });

  it("merges duplicates with their history and refuses different years", async () => {
    const t = await setup();
    const a = await t.tried(t.facts("Synthetic Red", "2019"));
    const b = await t.tried(t.facts("Synthetic White", "2020"));
    const spare = await t.tried({
      ...t.facts("Synthetic Red Reserve"),
      createNew: true,
    });
    await t.restate(spare.product.id, { region: "Synthetic Valley" });
    await t.vote(spare.targetId, b.targetId);
    const merge = async (keep: string, lose: string) =>
      mergeProducts(
        ctx.db,
        {
          keepId: parseShortcodeFor("product", keep),
          mergeIds: [parseShortcodeFor("product", lose)],
        },
        TEST_ACTOR,
      );
    await expect(merge(a.product.id, b.product.id)).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });
    await merge(a.product.id, spare.product.id);
    expect(await t.counted()).toBe(1);
    const [kept] = await getDb(ctx.db)
      .select({ attributes: product.attributes })
      .from(product)
      .where(eq(product.id, await t.productId(a.product.id)));
    expect(kept?.attributes).toEqual({
      vintage: "2019",
      region: "Synthetic Valley",
    });
  });

  const merge = (keep: string, ...lose: string[]) =>
    mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", keep),
        mergeIds: lose.map((code) => parseShortcodeFor("product", code)),
      },
      TEST_ACTOR,
    );

  it("merges a Product into its bare namesake, but never into a third one's identity", async () => {
    const t = await setup();
    const wine = (vintage?: string, size?: string) =>
      t.tried({
        ...t.facts("Synthetic Red", vintage, { size }),
        createNew: true,
      });
    const bare = await wine();
    const stated = await wine("2019", "750 ml");
    await merge(bare.product.id, stated.product.id);
    const [kept] = await getDb(ctx.db)
      .select({ size: product.size, attributes: product.attributes })
      .from(product)
      .where(eq(product.id, await t.productId(bare.product.id)));
    expect(kept).toEqual({ size: "750 ml", attributes: { vintage: "2019" } });

    // Together these two would be the Product just merged.
    const sized = await wine(undefined, "750 ml");
    const dated = await wine("2019");
    await expect(merge(sized.product.id, dated.product.id)).rejects.toThrow(
      bare.product.id,
    );
    await merge(bare.product.id, sized.product.id, dated.product.id);
    expect((await t.board()).entries).toHaveLength(1);
  });

  it("brings back an experience removed before its Product was merged", async () => {
    const t = await setup();
    const kept = await t.tried(t.facts("Synthetic Red", "2019"));
    const spare = await t.tried({
      ...t.facts("Synthetic Red Reserve", "2019"),
      createNew: true,
    });
    const white = await t.tried(t.facts("Synthetic White", "2020"));
    await t.vote(spare.targetId, white.targetId);
    await t.edit(spare.id, { removed: true });
    await merge(kept.product.id, spare.product.id);
    expect(await t.counted()).toBe(0);
    expect(await t.edit(spare.id, { removed: false })).toMatchObject({
      product: { id: kept.product.id },
    });
    expect(await t.counted()).toBe(1);
  });

  it("splits a year off an unknown one without offering where it already is", async () => {
    const t = await setup();
    const unknown = t.facts("Synthetic Red");
    const a = await t.tried(unknown);
    await t.tried(unknown);
    await expect(t.move([a.id], a.product.id, unknown)).rejects.toThrow(
      "already on that Product",
    );
    const moved = await t.move(
      [a.id],
      a.product.id,
      t.facts("Synthetic Red", "2018"),
    );
    expect(moved).toMatchObject({
      status: "saved",
      experiences: [
        {
          product: { attributes: { vintage: "2018" } },
          movedFrom: { id: a.product.id },
        },
      ],
    });
  });

  it("names the categories a group-only ranking files Products in", async () => {
    const group = await category("Synthetic group", {
      ratingProfile: "wine",
      groupOnly: true,
    });
    const scopesOf = async (categoryId?: ProductCategoryShortcode) =>
      (await productRatingScopes(ctx.db, { categoryId })).scopes;
    expect(await scopesOf(group.shortcode)).toMatchObject([
      { assignableCategories: [], defaultCategoryId: null },
    ]);
    const red = await category("Synthetic reds", { parentId: group.shortcode });
    expect(await scopesOf()).toMatchObject([
      {
        categoryId: group.shortcode,
        assignableCategories: [{ categoryId: red.shortcode }],
        defaultCategoryId: red.shortcode,
      },
    ]);
    const white = await category("Synthetic whites", {
      parentId: group.shortcode,
    });
    expect(await scopesOf()).toMatchObject([
      {
        categoryId: group.shortcode,
        assignableCategories: [
          { categoryId: red.shortcode },
          { categoryId: white.shortcode },
        ],
        defaultCategoryId: null,
      },
    ]);
    expect(await scopesOf(white.shortcode)).toMatchObject([
      { categoryId: group.shortcode, defaultCategoryId: white.shortcode },
    ]);
  });

  it("refuses a stored vote that names no experiences", async () => {
    const t = await setup();
    const a = await t.tried(t.facts("Synthetic Red", "2019"));
    const b = await t.tried(t.facts("Synthetic White", "2020"));
    const { id } = await t.vote(a.targetId, b.targetId);
    for (const side of ["experienceAIds", "experienceBIds"] as const)
      await expect(
        getDb(ctx.db)
          .update(rankingComparison)
          .set({ [side]: null })
          .where(eq(rankingComparison.id, id as never)),
      ).rejects.toMatchObject({
        cause: { constraint: "RankingComparison_scope_targets_check" },
      });
  });

  it("undoes the latest vote that still counts, in its own category", async () => {
    const t = await setup();
    const jam = await category("Synthetic jam");
    const a = await t.tried(t.facts("Synthetic Red", "2019"));
    const magnum = await t.tried({
      ...t.facts("Synthetic Red", "2018", { size: "1.5 L" }),
      createNew: true,
    });
    const b = await t.tried(t.facts("Synthetic White", "2020"));
    const c = await t.tried(t.facts("Synthetic Rose", "2020"));
    const visible = await t.vote(a.targetId, b.targetId);
    const collapsed = await t.vote(a.targetId, magnum.targetId);
    const gone = await t.vote(b.targetId, c.targetId);
    await t.restate(magnum.product.id, { vintage: "2019" });
    await t.edit(c.id, { removed: true });
    expect(await t.counted()).toBe(1);
    await expect(
      t.undo({ comparisonId: visible.id, categoryId: jam.shortcode }),
    ).rejects.toMatchObject({ reason: "INVALID_INPUT" });
    for (const { id } of [collapsed, gone])
      await expect(
        t.undo({ comparisonId: id, categoryId: t.rated.shortcode }),
      ).rejects.toMatchObject({ reason: "INVALID_INPUT" });
    expect(await t.undo({ categoryId: t.rated.shortcode })).toMatchObject({
      id: visible.id,
    });
    await expect(
      t.undo({ categoryId: t.rated.shortcode }),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
  });

  it("never revives a removed experience's vote for a later one", async () => {
    const t = await setup();
    const a = await t.tried(t.facts("Synthetic Red", "2019"));
    const b = await t.tried(t.facts("Synthetic White", "2020"));
    await t.vote(a.targetId, b.targetId);
    await t.edit(a.id, { removed: true });
    await t.tried(t.facts("Synthetic Red", "2019"));
    expect(await t.counted()).toBe(0);
    await t.edit(a.id, { removed: false });
    expect(await t.counted()).toBe(1);
  });

  it("takes only a Product that ranks in the category meant", async () => {
    const t = await setup();
    const jam = await category("Synthetic jam");
    const child = await category("Synthetic child", {
      parentId: t.rated.shortcode,
    });
    const red = await t.tried(t.facts("Synthetic Red", "2019"));
    const plum = await t.tried(
      t.facts("Synthetic plum", undefined, { categoryId: jam.shortcode }),
    );
    const known = (productId: string, categoryId?: string) => ({
      productId,
      categoryId,
    });
    await expect(
      t.log(known(plum.product.id, t.rated.shortcode)),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    await expect(
      t.move(
        [red.id],
        red.product.id,
        known(plum.product.id, t.rated.shortcode),
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    // A subcategory in the same ranking is fine, and so is naming none.
    await t.tried(known(red.product.id, child.shortcode));
    await t.tried(known(plum.product.id));

    const {
      experiences: [moved],
    } = await t.move([red.id], red.product.id, known(plum.product.id));
    await updateProduct(
      ctx.db,
      await t.productId(red.product.id),
      { categoryId: null },
      TEST_ACTOR,
    );
    await expect(t.log(known(red.product.id))).rejects.toThrow(
      "has no category",
    );
    // Undo still puts it back where it was.
    expect(
      await t.move([red.id], moved!.product.id, known(red.product.id)),
    ).toMatchObject({ status: "saved" });
  });

  it("reads an unspecified maker as no maker", async () => {
    const t = await setup();
    const unbranded = (brand: string | null) => ({
      facts: { ...t.facts("Synthetic Red", "2019").facts, brand },
    });
    const first = await t.tried(unbranded(null));
    const again = await t.tried(unbranded("(unspecified)"));
    expect(again.product).toMatchObject({ id: first.product.id, brand: null });
  });

  it("shows another size's photo for a rank whose own Product has none", async () => {
    const t = await setup();
    const plain = await t.tried(t.facts("Synthetic Red", "2019"));
    const photo = await insertFieldsFixture(ctx.db, "image", {
      key: "synthetic/magnum.png",
      filename: "magnum.png",
      contentType: "image/png",
      size: 128,
      status: "UPLOADED",
    });
    await t.tried(
      {
        ...t.facts("Synthetic Red", "2019", { size: "1.5 L" }),
        createNew: true,
      },
      {
        imageId: photo.shortcode,
        participants: [{ ledgerPartyId: t.second.shortcode }],
      },
    );
    const [entry] = (await t.board()).entries;
    expect(entry?.target).toMatchObject({
      id: plain.targetId,
      photoUrl: expect.stringContaining("synthetic/magnum.png"),
    });
  });
});
