import { buildActorContext } from "@cubby/schemas/context";
import {
  type LedgerPartyId,
  type ProductId,
  type ProductShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  rankingExperiencesInput,
  rankingLeaderboardInput,
  rankingLogExperienceInput,
} from "@cubby/schemas/ranking";
import { testUserId } from "@cubby/schemas/testing";
import {
  logProductUseInput,
  setProductFitInput,
} from "@cubby/schemas/wardrobe";
import { and, asc, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  listProductExperiences,
  logProductExperience,
} from "~/domains/ranking/server/repo/product-experiences";
import {
  createRankingFitCache,
  rankingLeaderboard,
} from "~/domains/ranking/server/repo/ranking";
import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  productCategory,
  productUse,
  user,
} from "~/server/db/schema";
import {
  createLocationFixture,
  makeLocationInput,
} from "~/server/testing/repo.fixtures";

import { insertInventoryEntry, updateInventoryEntry } from "./crud";
import {
  emptyInventoryShelfCare,
  saveInventoryShelfCare,
} from "./inventory-shelf-care";
import { readInventoryShelf } from "./inventory-shelf-read";
import {
  readWardrobeFitComparison,
  readWardrobeFits,
  readWardrobeInsights,
} from "./wardrobe-read";
import {
  logWardrobeProductUse,
  setWardrobeProductFit,
  undoWardrobe,
} from "./wardrobe-write";

const wearDay = "2026-08-15";

function wearRequest(...productIds: ProductShortcode[]) {
  return { productIds, localDate: wearDay, actionId: crypto.randomUUID() };
}

function undoInput(result: { undoToken: string | null }) {
  if (!result.undoToken) throw new Error("Expected a wardrobe undo token.");
  return { undoToken: result.undoToken };
}

describe("wardrobe history", () => {
  const ctx = withTestDb();

  async function login(label: string) {
    const id = testUserId(`synthetic-wardrobe-${label}`);
    await getDb(ctx.db)
      .insert(user)
      .values({
        id,
        name: `Synthetic ${label}`,
        email: `wardrobe-${label}@example.test`,
      });
    return buildActorContext(id);
  }

  async function closet() {
    const [apparel] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(
        and(
          eq(productCategory.feature, "apparel"),
          notDeleted(productCategory),
        ),
      );
    if (!apparel)
      throw new Error("No Apparel category in the fixture database.");
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic Garments",
      parentId: apparel.id,
    });
    const first = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic First Wearer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const secondActor = await login("second");
    const second = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Second Wearer",
      kind: "member",
      userId: secondActor.userId,
    });
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic Wardrobe Shelf" }),
      ctx.actor,
    );
    const variant = (name: string, size = "M") =>
      insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic ${name}`,
        categoryId: category.id,
        colorFamily: "Navy",
        size,
      });
    const stock = (
      productId: ProductId,
      ownerLedgerPartyId: LedgerPartyId,
      value = 1,
    ) =>
      insertInventoryEntry(
        ctx.db,
        {
          productId,
          locationId: location.entityId,
          amount: { value, unit: "each" },
          ownershipMode: "explicit",
          ownerLedgerPartyId,
        },
        ctx.actor,
      );
    return { category, first, second, secondActor, variant, stock };
  }

  const liveUses = () =>
    getDb(ctx.db)
      .select({
        id: productUse.id,
        productId: productUse.productId,
        memberId: productUse.memberId,
        authorUserId: productUse.authorUserId,
        localDate: productUse.localDate,
      })
      .from(productUse)
      .where(notDeleted(productUse))
      .orderBy(asc(productUse.localDate), asc(productUse.productId));

  it("keeps fit verdicts scoped to the wearer and undoes only the author's current change", async () => {
    const { first, second, secondActor, variant, stock } = await closet();
    const shirt = await variant("Shirt");
    const otherSize = await variant("Shirt", "L");
    await stock(shirt.id, first.id);
    await stock(shirt.id, second.id);
    await stock(otherSize.id, second.id);

    const input = setProductFitInput.parse({
      actionId: crypto.randomUUID(),
      productId: shirt.shortcode,
      verdict: "fits",
    });
    const [original, replayed] = await Promise.all([
      setWardrobeProductFit(ctx.db, ctx.actor, input),
      setWardrobeProductFit(ctx.db, ctx.actor, input),
    ]);
    expect(original.undoToken).toBe(input.actionId);
    expect(replayed).toEqual(original);
    const other = await setWardrobeProductFit(ctx.db, secondActor, {
      ...input,
      actionId: crypto.randomUUID(),
      verdict: "afterAlterations",
    });
    await expect(
      setWardrobeProductFit(ctx.db, ctx.actor, {
        ...input,
        verdict: "tooLarge",
      }),
    ).rejects.toThrow(/action ID/);
    await expect(
      logWardrobeProductUse(ctx.db, ctx.actor, {
        ...wearRequest(shirt.shortcode),
        actionId: input.actionId,
      }),
    ).rejects.toThrow(/action ID/);
    const noChangeInput = { ...input, actionId: crypto.randomUUID() };
    const noChange = await setWardrobeProductFit(
      ctx.db,
      ctx.actor,
      noChangeInput,
    );
    expect(noChange).toEqual({
      fit: original.fit,
      undoToken: null,
    });
    await expect(
      setWardrobeProductFit(ctx.db, ctx.actor, {
        actionId: crypto.randomUUID(),
        productId: otherSize.shortcode,
        verdict: "fits",
      }),
    ).rejects.toThrow("no longer in your wardrobe");
    expect(await undoWardrobe(ctx.db, ctx.actor, undoInput(other))).toEqual({
      undone: false,
    });

    const read = () =>
      readWardrobeFits(ctx.db, secondActor, { productId: shirt.shortcode });
    expect(await read()).toMatchObject({
      viewerMemberId: second.shortcode,
      fits: expect.arrayContaining([
        expect.objectContaining({
          memberId: first.shortcode,
          verdict: "fits",
          canEdit: false,
        }),
        expect.objectContaining({
          memberId: second.shortcode,
          verdict: "afterAlterations",
          canEdit: true,
        }),
      ]),
    });
    expect(
      await readWardrobeFitComparison(ctx.db, secondActor, {
        memberId: first.shortcode,
      }),
    ).toMatchObject({
      confirmed: [{ productId: shirt.shortcode }],
      altered: [],
      unconfirmed: [],
    });
    expect(
      await readWardrobeFitComparison(ctx.db, secondActor, {}),
    ).toMatchObject({
      confirmed: [],
      altered: [{ productId: shirt.shortcode }],
      unconfirmed: [{ productId: otherSize.shortcode, verdict: null }],
    });

    const clearInput = {
      ...input,
      actionId: crypto.randomUUID(),
      verdict: null,
    };
    const cleared = await setWardrobeProductFit(ctx.db, ctx.actor, clearInput);
    expect(cleared).toEqual({ fit: null, undoToken: clearInput.actionId });
    expect(await setWardrobeProductFit(ctx.db, ctx.actor, clearInput)).toEqual(
      cleared,
    );
    expect(await setWardrobeProductFit(ctx.db, ctx.actor, input)).toEqual(
      original,
    );
    expect(
      await setWardrobeProductFit(ctx.db, ctx.actor, noChangeInput),
    ).toEqual(noChange);
    expect((await read()).fits).toMatchObject([
      {
        memberId: second.shortcode,
        verdict: "afterAlterations",
        canEdit: true,
      },
    ]);
    const changed = await setWardrobeProductFit(ctx.db, ctx.actor, {
      ...input,
      actionId: crypto.randomUUID(),
      verdict: "tooSmall",
    });
    await expect(
      undoWardrobe(ctx.db, ctx.actor, undoInput(cleared)),
    ).rejects.toThrow("changed after this action");
    expect(await undoWardrobe(ctx.db, ctx.actor, undoInput(changed))).toEqual({
      undone: true,
    });
    expect(await undoWardrobe(ctx.db, ctx.actor, undoInput(cleared))).toEqual({
      undone: true,
    });
    expect(
      (await readWardrobeFits(ctx.db, ctx.actor, { memberId: first.shortcode }))
        .fits,
    ).toEqual([original.fit]);
  });

  it("preserves history on a member's login change while keeping writes with the original author", async () => {
    const { first, second, secondActor, variant, stock } = await closet();
    const shirt = await variant("Shirt");
    await stock(shirt.id, first.id);
    await stock(shirt.id, second.id);
    const fitInput = setProductFitInput.parse({
      actionId: crypto.randomUUID(),
      productId: shirt.shortcode,
      verdict: "fits",
    });
    const fit = await setWardrobeProductFit(ctx.db, ctx.actor, fitInput);
    const request = wearRequest(shirt.shortcode);
    const wear = await logWardrobeProductUse(ctx.db, ctx.actor, request);
    const secondWear = await logWardrobeProductUse(
      ctx.db,
      secondActor,
      request,
    );
    expect(secondWear.recordedProductIds).toEqual([shirt.shortcode]);
    expect(
      await undoWardrobe(ctx.db, secondActor, undoInput(secondWear)),
    ).toEqual({ undone: true });

    const replacement = await login("replacement");
    await getDb(ctx.db)
      .update(ledgerParty)
      .set({ userId: replacement.userId })
      .where(eq(ledgerParty.id, first.id));

    expect(await readWardrobeFits(ctx.db, replacement, {})).toMatchObject({
      viewerMemberId: first.shortcode,
      fits: [{ memberId: first.shortcode, verdict: "fits", canEdit: false }],
    });
    await expect(
      setWardrobeProductFit(ctx.db, replacement, {
        ...fitInput,
        verdict: null,
      }),
    ).rejects.toThrow("Only the original author");
    await expect(
      setWardrobeProductFit(ctx.db, ctx.actor, fitInput),
    ).rejects.toThrow("Link your login");
    await expect(
      undoWardrobe(ctx.db, ctx.actor, undoInput(wear)),
    ).rejects.toThrow("Link your login");
    for (const change of [fit, wear]) {
      expect(
        await undoWardrobe(ctx.db, replacement, undoInput(change)),
      ).toEqual({ undone: false });
    }
    expect(await logWardrobeProductUse(ctx.db, replacement, request)).toEqual({
      recordedProductIds: [],
      undoToken: null,
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Reassigned Wearer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await expect(
      setWardrobeProductFit(ctx.db, ctx.actor, fitInput),
    ).rejects.toThrow(/action ID/);
    await expect(
      logWardrobeProductUse(ctx.db, ctx.actor, request),
    ).rejects.toThrow(/action ID/);
    expect(await liveUses()).toMatchObject([
      {
        memberId: first.id,
        authorUserId: ctx.actor.userId,
        localDate: wearDay,
      },
    ]);
    expect(await readWardrobeInsights(ctx.db, secondActor, {})).toMatchObject({
      viewerMemberId: second.shortcode,
      wear: [],
    });
    expect(await readWardrobeInsights(ctx.db, replacement, {})).toMatchObject({
      wear: [{ productId: shirt.shortcode, loggedDays: 1 }],
    });
  });

  it("keeps private stock notes out of household wardrobe reads", async () => {
    const { first, secondActor, variant, stock } = await closet();
    const scarf = await variant("Scarf");
    const entry = await stock(scarf.id, first.id);
    const note = "Synthetic private tailoring note";
    const inventoryId = parseShortcodeFor("inventory", entry.shortcode);
    await saveInventoryShelfCare(ctx.db, entry.id, {
      ...emptyInventoryShelfCare,
      notes: note,
    });
    await logWardrobeProductUse(
      ctx.db,
      ctx.actor,
      wearRequest(scarf.shortcode),
    );

    expect(
      await readInventoryShelf(ctx.db, ctx.actor, { inventoryId }),
    ).toMatchObject({
      items: [{ care: { notes: note } }],
    });
    expect(
      await readInventoryShelf(ctx.db, secondActor, { inventoryId }),
    ).toMatchObject({
      items: [{ care: { notes: null } }],
    });
    const filter = { memberId: first.shortcode };
    const unconfirmed = await readWardrobeFitComparison(
      ctx.db,
      secondActor,
      filter,
    );
    expect(unconfirmed).toMatchObject({
      confirmed: [],
      unconfirmed: [{ productId: scarf.shortcode, verdict: null }],
    });
    await setWardrobeProductFit(ctx.db, ctx.actor, {
      actionId: crypto.randomUUID(),
      productId: scarf.shortcode,
      verdict: "fits",
    });
    const householdReads = await Promise.all([
      readWardrobeFits(ctx.db, secondActor, filter),
      readWardrobeFitComparison(ctx.db, secondActor, filter),
      readWardrobeInsights(ctx.db, secondActor, filter),
    ]);
    expect(JSON.stringify([unconfirmed, ...householdReads])).not.toContain(
      note,
    );
  });

  it("leaves product rankings and unscored experiences intact after fit and wear", async () => {
    const { category, first, variant, stock } = await closet();
    const rated = await variant("Previously Tried Shirt");
    const unrated = await variant("Wardrobe Only Shirt");
    await stock(rated.id, first.id);
    await stock(unrated.id, first.id);
    const rankingActor = {
      actorLedgerPartyShortcode: first.shortcode,
      direct: true,
    };
    expect(
      await logProductExperience(
        ctx.db,
        rankingLogExperienceInput.parse({
          idempotencyKey: crypto.randomUUID(),
          target: { productId: rated.shortcode },
          date: wearDay,
          participants: [{ note: "Synthetic unscored experience" }],
        }),
        rankingActor,
        ctx.actor,
      ),
    ).toMatchObject({ status: "saved" });
    const board = () =>
      rankingLeaderboard(
        ctx.db,
        rankingLeaderboardInput.parse({
          scope: "products",
          categoryId: category.shortcode,
          asOf: "2026-08-16T00:00:00.000Z",
        }),
        rankingActor,
        { cache: createRankingFitCache() },
      );
    const experiences = () =>
      listProductExperiences(
        ctx.db,
        rankingExperiencesInput.parse({ categoryId: category.shortcode }),
        rankingActor,
      );
    const before = await board();
    const tried = await experiences();
    expect(before.entries.map(({ target }) => target.entityRef)).toEqual([
      rated.shortcode,
    ]);
    expect(tried.items).toMatchObject([
      { targetId: rated.shortcode, participants: [{ score: null }] },
    ]);

    for (const item of [rated, unrated]) {
      await setWardrobeProductFit(ctx.db, ctx.actor, {
        actionId: crypto.randomUUID(),
        productId: item.shortcode,
        verdict: "fits",
      });
    }
    await logWardrobeProductUse(
      ctx.db,
      ctx.actor,
      wearRequest(rated.shortcode, unrated.shortcode),
    );
    expect(await board()).toEqual(before);
    expect(await experiences()).toEqual(tried);
  });

  it("records one use per variant and local day across duplicate copies and concurrent requests", async () => {
    const { first, second, variant, stock } = await closet();
    const shirt = await variant("Shirt");
    const foreign = await variant("Coat");
    const supply = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Storage Bin",
    });
    await stock(shirt.id, first.id, 2);
    await stock(foreign.id, second.id);
    await stock(supply.id, first.id);

    const a = wearRequest(shirt.shortcode, shirt.shortcode);
    const b = wearRequest(shirt.shortcode);
    const [resultA, resultB] = await Promise.all([
      logWardrobeProductUse(ctx.db, ctx.actor, a),
      logWardrobeProductUse(ctx.db, ctx.actor, b),
    ]);
    expect([resultA, resultB]).toEqual(
      expect.arrayContaining([
        {
          recordedProductIds: [shirt.shortcode],
          undoToken: expect.any(String),
        },
        { recordedProductIds: [], undoToken: null },
      ]),
    );
    expect(resultA.undoToken ?? resultB.undoToken).toBe(
      resultA.undoToken ? a.actionId : b.actionId,
    );
    expect(await logWardrobeProductUse(ctx.db, ctx.actor, a)).toEqual(resultA);
    expect(await logWardrobeProductUse(ctx.db, ctx.actor, b)).toEqual(resultB);
    expect(
      await logWardrobeProductUse(
        ctx.db,
        ctx.actor,
        wearRequest(shirt.shortcode),
      ),
    ).toEqual({
      recordedProductIds: [],
      undoToken: null,
    });
    await expect(
      logWardrobeProductUse(
        ctx.db,
        ctx.actor,
        wearRequest(shirt.shortcode, foreign.shortcode),
      ),
    ).rejects.toThrow("no longer in your wardrobe");
    await expect(
      logWardrobeProductUse(ctx.db, ctx.actor, wearRequest(supply.shortcode)),
    ).rejects.toThrow("no longer in your wardrobe");
    expect(await liveUses()).toMatchObject([
      { productId: shirt.id, memberId: first.id, localDate: wearDay },
    ]);
  });

  it("undoes only new uses from a batch and leaves a later re-log live", async () => {
    const { first, second, secondActor, variant, stock } = await closet();
    const shirt = await variant("Shirt");
    const hat = await variant("Hat");
    await stock(shirt.id, first.id);
    await stock(hat.id, first.id);
    await stock(hat.id, second.id);
    await logWardrobeProductUse(
      ctx.db,
      ctx.actor,
      wearRequest(shirt.shortcode),
    );
    await logWardrobeProductUse(
      ctx.db,
      secondActor,
      wearRequest(hat.shortcode),
    );
    const prior = await liveUses();
    const request = wearRequest(shirt.shortcode, hat.shortcode);
    const batch = await logWardrobeProductUse(ctx.db, ctx.actor, request);
    expect(batch).toEqual({
      recordedProductIds: [hat.shortcode],
      undoToken: request.actionId,
    });
    expect(await undoWardrobe(ctx.db, secondActor, undoInput(batch))).toEqual({
      undone: false,
    });
    const batchRows = await liveUses();
    expect(batchRows).toHaveLength(3);
    const undoneUse = batchRows.find(
      (row) => row.productId === hat.id && row.memberId === first.id,
    );
    expect(undoneUse).toMatchObject({ localDate: wearDay });

    expect(await undoWardrobe(ctx.db, ctx.actor, undoInput(batch))).toEqual({
      undone: true,
    });
    expect(await liveUses()).toEqual(prior);
    expect(await logWardrobeProductUse(ctx.db, ctx.actor, request)).toEqual(
      batch,
    );
    expect(await liveUses()).toEqual(prior);

    const newRequest = wearRequest(hat.shortcode);
    expect(await logWardrobeProductUse(ctx.db, ctx.actor, newRequest)).toEqual({
      recordedProductIds: [hat.shortcode],
      undoToken: newRequest.actionId,
    });
    expect(await undoWardrobe(ctx.db, ctx.actor, undoInput(batch))).toEqual({
      undone: false,
    });
    const rows = await liveUses();
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(expect.arrayContaining(prior));
    const relogged = rows.find(
      (row) => row.productId === hat.id && row.memberId === first.id,
    );
    expect(relogged).toMatchObject({ localDate: wearDay });
    expect(relogged?.id).not.toBe(undoneUse?.id);
  });

  it("uses supplied local dates across midnight and attributes wears after a stock transfer", async () => {
    const { first, second, secondActor, variant, stock } = await closet();
    const coat = await variant("Coat");
    const entry = await stock(coat.id, first.id, 2);
    await stock(coat.id, second.id);
    await setWardrobeProductFit(ctx.db, ctx.actor, {
      actionId: crypto.randomUUID(),
      productId: coat.shortcode,
      verdict: "fits",
    });
    const beforeMidnight = new Date("2026-08-16T06:59:00.000Z");
    const afterMidnight = new Date("2026-08-16T07:01:00.000Z");
    const pacificDays = [beforeMidnight, afterMidnight].map(householdLocalDate);
    const tokyoDay = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(beforeMidnight);
    expect(pacificDays).toEqual([wearDay, "2026-08-16"]);
    expect(tokyoDay).toBe("2026-08-16");
    await withTransactionDatabase(ctx.db, async (db) => {
      await getDb(db).execute(
        sql`select set_config('TimeZone', 'Asia/Tokyo', true)`,
      );
      for (const localDate of pacificDays) {
        expect(
          await logWardrobeProductUse(
            db,
            ctx.actor,
            logProductUseInput.parse({
              ...wearRequest(coat.shortcode),
              localDate,
            }),
          ),
        ).toMatchObject({ recordedProductIds: [coat.shortcode] });
      }
    });
    await withTransactionDatabase(ctx.db, async (db) => {
      await getDb(db).execute(
        sql`select set_config('TimeZone', 'America/Los_Angeles', true)`,
      );
      await logWardrobeProductUse(db, secondActor, {
        ...wearRequest(coat.shortcode),
        localDate: tokyoDay,
      });
    });

    const own = await readWardrobeInsights(ctx.db, ctx.actor, {});
    expect(own).toMatchObject({
      viewerMemberId: first.shortcode,
      colors: [{ label: "Navy", count: 2, productIds: [coat.shortcode] }],
      wear: [{ productId: coat.shortcode, loggedDays: 2 }],
    });
    const dates = { startDate: wearDay, endDate: wearDay };
    expect(await readWardrobeInsights(ctx.db, ctx.actor, dates)).toMatchObject({
      wear: [{ productId: coat.shortcode, loggedDays: 1 }],
    });
    expect(
      await readWardrobeInsights(ctx.db, secondActor, dates),
    ).toMatchObject({ wear: [] });

    await updateInventoryEntry(
      ctx.db,
      entry.id,
      { ownerLedgerPartyId: second.id },
      ctx.actor,
    );
    expect(await readWardrobeInsights(ctx.db, secondActor, {})).toMatchObject({
      colors: [{ label: "Navy", count: 3, productIds: [coat.shortcode] }],
      wear: [{ productId: coat.shortcode, loggedDays: 1 }],
    });
    expect(
      await readWardrobeInsights(ctx.db, secondActor, {
        memberId: first.shortcode,
      }),
    ).toMatchObject({
      colors: [],
      wear: [{ productId: coat.shortcode, loggedDays: 2 }],
    });
    expect(
      await readWardrobeFitComparison(ctx.db, secondActor, {}),
    ).toMatchObject({
      confirmed: [],
      unconfirmed: [{ productId: coat.shortcode, verdict: null }],
    });
    expect(
      await readWardrobeFitComparison(ctx.db, secondActor, {
        memberId: first.shortcode,
      }),
    ).toMatchObject({
      confirmed: [{ productId: coat.shortcode, verdict: "fits" }],
    });
  });
});
