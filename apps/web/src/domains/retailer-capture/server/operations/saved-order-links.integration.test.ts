import { browserPageReference } from "@cubby/schemas/browser-repair";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { createPendingImageRecord } from "~/domains/image/server/repo/image";
import { productionImageStoragePorts } from "~/domains/image/server/repo/image-storage";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import * as mediaStore from "~/server/clients/s3";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityAttachment,
  expense,
  image,
  price,
  product,
} from "~/server/db/schema";

import { readUndoableWrites } from "../repo/repair-writes";
import { enrichSavedOrder } from "./book-saved-order";
import type { BoundOrderLine } from "./clip-handler";
import {
  HOST,
  itemizePurchaseFixture,
  ORDER,
  productLinkFixture,
} from "./itemize-purchase.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("adding the links and photos of a booked order's page", () => {
  const ctx = withTestDb();
  const { q, undoWrite } = itemizePurchaseFixture(ctx);
  const { LISTING, itemized, stocked } = productLinkFixture(ctx);

  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMIAAAAUgBR9yHZtwAAAABJRU5ErkJggg==",
    "base64",
  );
  /** Happens once, while the staged photo is read. */
  let meanwhile: (() => Promise<unknown>) | null = null;
  beforeEach(() => {
    const stored = new Map<string, Buffer>();
    const storage = productionImageStoragePorts.objectStorage;
    const get = async (key: string) => {
      const other = meanwhile;
      meanwhile = null;
      await other?.();
      return new Response(new Uint8Array(stored.get(key) ?? PNG));
    };
    vi.spyOn(mediaStore, "getS3ObjectRange").mockImplementation(get);
    vi.spyOn(storage, "getObject").mockImplementation(get);
    vi.spyOn(storage, "upload").mockImplementation(async (file) => {
      stored.set(file.key, Buffer.from(file.body as Uint8Array));
    });
    vi.spyOn(storage, "deleteObject").mockResolvedValue(undefined);
  });
  afterEach(() => {
    meanwhile = null;
    vi.restoreAllMocks();
  });

  /** One booked item, and the page of its order in a Run. */
  async function ordered(
    beforeCommit?: () => Promise<void>,
    title = "Pine mug",
  ) {
    const item = await itemized([title]);
    const { home, target, run: active } = item;
    const [read] = await q()
      .select()
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, active.id));
    const member = { userId: ctx.actor.userId, ledgerPartyId: home.party.id };
    const stage = async () => {
      const staged = await createPendingImageRecord(ctx.db, {
        key: crypto.randomUUID(),
        filename: "photo.png",
        size: PNG.length,
        contentType: "image/png",
      });
      await q()
        .insert(browserMediaReservation)
        .values({
          imageId: staged.id,
          grantId: read!.targetGrantId!,
          ...member,
          contentType: "image/png",
          byteLength: PNG.length,
        });
      return parseShortcodeFor("image", staged.shortcode);
    };
    const purchaseShortcode = parseShortcodeFor("purchase", target.shortcode);
    /** Add what the page's row for the item cites. */
    const enrich = async (row: Partial<BoundOrderLine> = {}, isAsked = false) =>
      enrichSavedOrder(
        ctx.db,
        { ...ctx.actor, writeSource: "pi_repair" },
        { grantId: read!.targetGrantId!, member },
        {
          kind: "enrich",
          observationId: null,
          purchaseId: target.id,
          purchaseShortcode,
          reviewReasons: [],
          vendor: {
            vendorId: home.vendor.id,
            vendorShortcode: home.vendor.shortcode,
            vendorName: home.vendor.name,
            domains: [HOST],
            vendorIds: [home.vendor.id],
          },
          lines: [{ title, amount: 5, ...row }],
          memory: null,
        },
        {
          enter: (db, work) =>
            withTransactionDatabase(db, async (tx) => {
              const result = await work(tx, {
                runId: active.id,
                generation: active.dispatchEventId,
              });
              await beforeCommit?.();
              return result;
            }),
          requestKey: "items",
          pageRef: await browserPageReference(read!.id),
          commandId: read!.id,
        },
        {
          pageUrl: `https://${HOST}/orders/${ORDER}`,
          linkUnlinkedProducts: isAsked,
        },
      );
    const photo = async () => ({
      imageUrl: `https://${HOST}/img/pine-mug.png`,
      stagedMediaKey: await stage(),
    });
    const linkedTo = async (seen?: string) => {
      const productId = await stocked(home, "Pine mug", seen ? { seen } : {});
      await updateExpense(ctx.db, item.code, { productId }, ctx.actor);
      return productId;
    };
    const offered = () =>
      readUndoableWrites(ctx.db, home.party.id, purchaseShortcode);
    const line = async () => {
      const [row] = await q()
        .select({ productId: expense.productId, cost: expense.cost })
        .from(expense)
        .where(eq(expense.shortcode, item.code));
      return row!;
    };
    return {
      ...item,
      grantId: read!.targetGrantId!,
      enrich,
      photo,
      linkedTo,
      offered,
      line,
    };
  }
  const listings = async () =>
    (
      await q()
        .select({ url: browserProductEvidence.url })
        .from(browserProductEvidence)
    ).map(({ url }) => url);
  const covers = (code: string) =>
    q()
      .select({ shortcode: image.shortcode })
      .from(entityAttachment)
      .innerJoin(image, eq(image.id, entityAttachment.imageId))
      .innerJoin(product, eq(product.id, entityAttachment.entityId))
      .where(and(eq(product.shortcode, code), notDeleted(entityAttachment)));

  it.each([true, false])(
    "keeps the browser grant locked through a listing write (linked %s)",
    async (linked) => {
      const available = async () =>
        q()
          .select({ id: browserCompanionGrant.id })
          .from(browserCompanionGrant)
          .where(eq(browserCompanionGrant.id, saved.grantId))
          .for("no key update", { skipLocked: true });
      let checked = false;
      const saved = await ordered(async () => {
        // A different connection cannot update revokedAt until this write commits.
        expect(await available()).toEqual([]);
        checked = true;
      });
      if (linked) await saved.linkedTo();
      expect(await available()).toHaveLength(1);
      await saved.enrich({ productUrl: LISTING }, true);
      expect(checked).toBe(true);
      expect(await listings()).toEqual([LISTING]);
      expect(await available()).toHaveLength(1);
    },
  );

  it.each([
    { label: "pack count", row: { quantity: 2 } },
    {
      label: "measured quantity",
      row: { quantity: 2, measured: true as const },
    },
  ])(
    "creates a Product from a printed $label without copying a price",
    async ({ row }) => {
      const saved = await ordered();
      expect((await saved.line()).productId).toBeNull();

      const enriched = await saved.enrich(row, true);
      expect(enriched?.linkedProductsCount).toBe(1);
      const { productId } = await saved.line();
      expect(productId).not.toBeNull();
      const [created] = await q()
        .select({ price: product.price })
        .from(product)
        .where(eq(product.id, productId!));
      expect(created?.price).toBeNull();
      const savedPrices = await q()
        .select({ id: price.id })
        .from(price)
        .where(eq(price.productId, productId!));
      expect(savedPrices).toEqual([]);
    },
  );

  it("cannot link an item after its browser grant is revoked", async () => {
    const saved = await ordered();
    await q()
      .update(browserCompanionGrant)
      .set({ revokedAt: new Date() })
      .where(eq(browserCompanionGrant.id, saved.grantId));
    await expect(saved.enrich({ productUrl: LISTING }, true)).rejects.toThrow(
      "revoked",
    );
    expect((await saved.line()).productId).toBeNull();
    expect(await listings()).toEqual([]);
    expect(await saved.offered()).toEqual([]);
  });

  it("gives each its own receipt, and never adds what a member took back", async () => {
    const { home, target, enrich, photo, linkedTo, offered, line } =
      await ordered();
    const code = await linkedTo();
    const before = await line();
    const added = await enrich({ productUrl: LISTING, ...(await photo()) });
    expect(added).toMatchObject({
      matchedLineCount: 1,
      attachedCoversCount: 1,
    });
    expect(await listings()).toEqual([LISTING]);
    // The receipt has the photo that was attached, not the staged one.
    expect(await covers(code)).toEqual(
      added!.attachedMedia.map((shortcode) => ({ shortcode })),
    );
    const writes = await offered();
    expect(writes).toMatchObject([
      { kind: "save_product_cover", productShortcode: code },
      { kind: "link_products", productShortcode: code, pageOnly: true },
    ]);
    expect(await line()).toEqual(before);

    const [cover, listing] = writes;
    await undoWrite(home, target.id, cover!.receiptRef);
    expect(await covers(code)).toEqual([]);
    expect(await listings()).toEqual([LISTING]);
    expect(
      await enrich({ productUrl: LISTING, ...(await photo()) }),
    ).toMatchObject({ attachedCoversCount: 0 });
    await undoWrite(home, target.id, listing!.receiptRef);
    await enrich({ productUrl: LISTING, ...(await photo()) });
    expect(await listings()).toEqual([]);
    expect(await covers(code)).toEqual([]);
    expect(await offered()).toEqual([]);
    expect(await line()).toEqual(before);
  });

  it.each([
    ["another Product has this listing", LISTING, undefined],
    ["the Product has another one at this store", undefined, `${LISTING}-old`],
  ])("saves neither listing nor cover when %s", async (_, theirs, own) => {
    const { home, enrich, photo, linkedTo, offered } = await ordered();
    const code = await linkedTo(own);
    if (theirs) await stocked(home, "Pine cup", { seen: theirs });
    const before = await listings();
    expect(
      await enrich({ productUrl: LISTING, ...(await photo()) }),
    ).toMatchObject({ enrichedProductsCount: 0, attachedCoversCount: 0 });
    expect(await listings()).toEqual(before);
    expect(await covers(code)).toEqual([]);
    expect(await offered()).toEqual([]);
  });

  it("leaves a cover that was added while the photo was read", async () => {
    const { enrich, photo, linkedTo, offered } = await ordered();
    const code = await linkedTo();
    const other = await insert(ctx.db, "image", {
      key: "synthetic/pine-mug.jpg",
      filename: "pine-mug.jpg",
      contentType: "image/jpeg",
      size: 1,
      sha256: "a".repeat(64),
      status: "UPLOADED",
    });
    meanwhile = async () => {
      const [owner] = await q()
        .select({ id: product.id })
        .from(product)
        .where(eq(product.shortcode, code));
      await q()
        .insert(entityAttachment)
        .values({
          entityKind: "product",
          entityId: owner!.id,
          imageId: parseEntityId("image", other.id),
          purpose: "item",
        });
    };
    expect(await enrich(await photo())).toMatchObject({
      attachedCoversCount: 0,
    });
    expect(await covers(code)).toEqual([{ shortcode: other.shortcode }]);
    expect(await offered()).toEqual([]);
  });

  it.each([
    ["one it finds by name", true],
    ["a new one", false],
  ])(
    "links an item to %s when asked, until a member undoes it",
    async (_, isStocked) => {
      const { home, target, enrich, offered, line } = await ordered();
      if (isStocked) await stocked(home, "Pine mug");
      const products = () => q().$count(product, notDeleted(product));
      const before = await products();
      expect(await enrich({ productUrl: LISTING })).toMatchObject({
        linkedProductsCount: 0,
      });
      expect((await line()).productId).toBeNull();

      const asked = () => enrich({ productUrl: LISTING }, true);
      expect(await asked()).toMatchObject({ linkedProductsCount: 1 });
      expect(await line()).toEqual({
        productId: expect.any(String),
        cost: 500n,
      });
      expect(await listings()).toEqual([LISTING]);
      expect(await products()).toBe(isStocked ? before : before + 1);
      const [receipt, ...more] = await offered();
      expect(receipt).toMatchObject({ kind: "link_products" });
      expect(more).toEqual([]);

      await undoWrite(home, target.id, receipt!.receiptRef);
      expect(await asked()).toMatchObject({ linkedProductsCount: 0 });
      expect((await line()).productId).toBeNull();
      expect(await listings()).toEqual([]);
      expect(await products()).toBe(before);
    },
  );

  // A store reuses one listing, SKU and title for every variant it sells.
  describe("beside a Product that is one variant", () => {
    /** The one Product known by this title, SKU or listing. */
    async function known(
      title: string,
      ids: { sku?: string; seen?: string },
      isVaried = true,
    ) {
      const saved = await ordered(undefined, title);
      const category = await insert(ctx.db, "productCategory", {
        name: "Synthetic cellar",
        ratingProfile: isVaried ? "wine" : null,
      });
      // Reordered, the name alone does not find it.
      const name = ids.sku || ids.seen ? `${title.slice(10)} Synthetic` : title;
      const red = await stocked(saved.home, name, ids);
      await q()
        .update(product)
        .set({
          categoryId: parseEntityId("productCategory", category.id),
          attributes: { vintage: "2018" },
        })
        .where(eq(product.shortcode, red));
      const productOf = async () => {
        const { productId } = await saved.line();
        if (!productId) return null;
        const [row] = await q()
          .select({ shortcode: product.shortcode })
          .from(product)
          .where(eq(product.id, productId));
        return row!.shortcode;
      };
      return { ...saved, red, productOf };
    }
    const SKU = "SYN-RED-1";
    const paths = [
      ["listing", { seen: LISTING }, { productUrl: LISTING }],
      ["SKU", { sku: SKU }, { productUrl: LISTING, sku: SKU }],
      ["title", {}, {}],
    ] as const;

    it.each(
      paths.flatMap(([path, ids, row]) => [
        { path, ids, row, says: "omits", title: "Synthetic Red" },
        { path, ids, row, says: "contradicts", title: "Synthetic Red 2019" },
      ]),
    )(
      "holds an item found by $path when its title $says the variant",
      async ({ ids, row, title }) => {
        const { enrich, productOf, offered } = await known(title, ids);
        const before = [await listings(), await q().$count(product)];
        expect(await enrich(row, true)).toMatchObject({
          ambiguousLineCount: 1,
          linkedProductsCount: 0,
        });
        expect(await productOf()).toBeNull();
        expect([await listings(), await q().$count(product)]).toEqual(before);
        expect(await offered()).toEqual([]);
      },
    );

    it.each(
      paths.flatMap(([path, ids, row]) => [
        {
          path,
          ids,
          row,
          of: "that names it",
          title: "Synthetic Red 2018",
          isVaried: true,
        },
        {
          path,
          ids,
          row,
          of: "of an ordinary Product",
          title: "Synthetic Red",
          isVaried: false,
        },
      ]),
    )(
      "links an item $of, found by $path",
      async ({ ids, row, title, isVaried }) => {
        const { enrich, productOf, red } = await known(title, ids, isVaried);
        expect(await enrich(row, true)).toMatchObject({
          ambiguousLineCount: 0,
          linkedProductsCount: 1,
        });
        expect(await productOf()).toBe(red);
      },
    );

    it("still adds the listing to the variant a member linked", async () => {
      const saved = await known("Synthetic Red", {});
      await updateExpense(
        ctx.db,
        saved.code,
        { productId: saved.red },
        ctx.actor,
      );
      expect(await saved.enrich({ productUrl: LISTING }, true)).toMatchObject({
        ambiguousLineCount: 0,
        enrichedProductsCount: 1,
      });
      expect(await saved.productOf()).toBe(saved.red);
      expect(await listings()).toEqual([LISTING]);
    });
  });
});
