import {
  browserPageReference,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  SaveProductCoverRequest,
  SaveProductCoverResult,
} from "@cubby/schemas/repair-writes";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import {
  createOrReuseAttachedImage,
  createPendingImageRecord,
} from "~/domains/image/server/repo/image";
import { productionImageStoragePorts } from "~/domains/image/server/repo/image-storage";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import * as mediaStore from "~/server/clients/s3";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, image, product, run } from "~/server/db/schema";

import { readRunRepairWrites } from "../repo/repair-writes";
import {
  HOST,
  itemizePurchaseFixture,
  productLinkFixture,
} from "./itemize-purchase.fixtures";
import { saveProductCover } from "./save-product-cover";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a repair Run's purchase from a stored page", () => {
  const ctx = withTestDb();
  const { setRepairWritesSwitch, q, stateOf, undoWrite } =
    itemizePurchaseFixture(ctx);

  describe("linking items to Products", () => {
    const {
      LISTING,
      listed,
      orderPage,
      itemized,
      stocked,
      storeBeside,
      keepAddress,
    } = productLinkFixture(ctx);

    describe("saving a Product's cover", () => {
      const PNG = [
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMIAAAAUgBR9yHZtwAAAABJRU5ErkJggg==",
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNYAAAAogCh3I2xzAAAAABJRU5ErkJggg==",
      ].map((photo) => Buffer.from(photo, "base64"));
      const storage = productionImageStoragePorts.objectStorage;
      /** Object keys that were stored and not deleted since. */
      let stored: Map<string, Buffer>;
      let verifier: MockInstance<typeof runFeature.runStructuredFeature>;
      beforeEach(() => {
        stored = new Map();
        const get = async (key: string) =>
          new Response(new Uint8Array(stored.get(key)!));
        vi.spyOn(mediaStore, "getS3ObjectRange").mockImplementation(get);
        vi.spyOn(storage, "getObject").mockImplementation(get);
        vi.spyOn(storage, "upload").mockImplementation(async (file) => {
          stored.set(file.key, Buffer.from(file.body as Uint8Array));
        });
        vi.spyOn(storage, "deleteObject").mockImplementation(async (key) => {
          stored.delete(key);
        });
        verifier = vi
          .spyOn(runFeature, "runStructuredFeature")
          .mockResolvedValue({ verdict: "product_photo" });
      });
      afterEach(() => void vi.restoreAllMocks());

      type Page = Partial<BrowserCommandObservation>;
      /** A bought item with a Product, and its listing's page with a photo. */
      async function photographed(
        options: {
          name?: string;
          product?: string;
          seen?: string | null;
          order?: Page;
          page?: Page;
          names?: string[];
        } = {},
      ) {
        const { name = "Pine mug", seen = LISTING } = options;
        const item = await itemized([name, ...(options.names ?? [])], {
          page: orderPage(name, {
            links: [listed(LISTING, name)],
            ...options.order,
          }),
        });
        const { home, run: active, target } = item;
        await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
        await q()
          .update(run)
          .set({
            input: sql`${run.input} || '{"includedOnly": true}'::jsonb`,
          })
          .where(eq(run.id, active.id));
        const productShortcode = await stocked(
          home,
          options.product ?? name,
          seen ? { seen } : {},
        );
        await updateExpense(
          ctx.db,
          item.code,
          { productId: productShortcode },
          ctx.actor,
        );
        const [read] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.runId, active.id));
        const stage = async (at = 0) => {
          const key = crypto.randomUUID();
          const image = await createPendingImageRecord(ctx.db, {
            key,
            filename: "photo.png",
            size: PNG[at]!.length,
            contentType: "image/png",
          });
          stored.set(key, PNG[at]!);
          await q().insert(browserMediaReservation).values({
            imageId: image.id,
            grantId: read!.targetGrantId!,
            userId: ctx.actor.userId,
            ledgerPartyId: home.party.id,
            contentType: "image/png",
            byteLength: PNG[at]!.length,
          });
          return { ...image, key };
        };
        /** Follow the order page's link to a page that shows one photo. */
        const show = async (photo: { shortcode: string }, page: Page = {}) => {
          const id = crypto.randomUUID();
          await q()
            .insert(browserAgentCommand)
            .values({
              ...read!,
              id,
              piTaskId: id,
              kind: "follow",
              url: LISTING,
              observation: {
                ...read!.observation!,
                url: LISTING,
                finalUrl: LISTING,
                kind: "product",
                title: name,
                headings: [name],
                text: name,
                links: [],
                tables: [],
                images: [
                  {
                    ref: "i1",
                    alt: name,
                    src: `${LISTING}.png`,
                    width: 24,
                    height: 24,
                    stagedMediaKey: parseShortcodeFor("image", photo.shortcode),
                  },
                ],
                ...page,
              },
            });
          return browserPageReference(id);
        };
        const photo = await stage();
        const request: SaveProductCoverRequest = {
          requestKey: "cover",
          purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          productShortcode,
          pageRef: await show(photo, options.page),
          coverKey: parseShortcodeFor("image", photo.shortcode),
        };
        const save = (change: Partial<SaveProductCoverRequest> = {}) =>
          saveProductCover(
            ctx.db,
            { ...ctx.actor, writeSource: "pi_repair" },
            (db, work) =>
              withTransactionDatabase(db, (tx) =>
                work(tx, {
                  runId: active.id,
                  generation: active.dispatchEventId,
                }),
              ),
            { ...request, ...change },
          );
        return {
          ...item,
          productShortcode,
          orderPageRef: await browserPageReference(read!.id),
          photo,
          stage,
          show,
          save,
        };
      }
      type Photographed = Awaited<ReturnType<typeof photographed>>;
      const covers = async (code: string) =>
        q()
          .select({ image: image.shortcode })
          .from(entityAttachment)
          .innerJoin(image, eq(image.id, entityAttachment.imageId))
          .innerJoin(product, eq(product.id, entityAttachment.entityId))
          .where(
            and(eq(product.shortcode, code), notDeleted(entityAttachment)),
          );
      const saved = (result: SaveProductCoverResult) => {
        if (result.status !== "applied")
          throw new Error(JSON.stringify(result));
        return result;
      };
      /** Refused, with nothing written and the photo kept for another try. */
      const refusedAs = async (
        { productShortcode, photo, target }: Photographed,
        attempt: () => Promise<SaveProductCoverResult>,
        reason: string,
        coversBefore = 0,
      ) => {
        const before = await stateOf(target.id);
        const files = [...stored.keys()];
        expect(await attempt()).toMatchObject({ status: "refused", reason });
        expect(await covers(productShortcode)).toHaveLength(coversBefore);
        expect(await stateOf(target.id)).toEqual(before);
        expect([...stored.keys()]).toEqual(files);
        expect(stored.has(photo.key)).toBe(true);
      };

      it("saves the first cover once, moves no money, and undo removes it", async () => {
        const item = await photographed();
        const { home, target, productShortcode, photo, save } = item;
        const before = await stateOf(target.id);
        const receipt = saved(await save());
        expect(receipt).toMatchObject({ productShortcode, replayed: false });
        const own = [{ image: receipt.imageShortcode }];
        expect(await covers(productShortcode)).toEqual(own);
        expect(await stateOf(target.id)).toEqual(before);
        // The staged file is gone, and the Product's own copy stays.
        expect(stored.has(photo.key)).toBe(false);
        expect(stored.size).toBe(1);
        expect(verifier).toHaveBeenCalledOnce();

        expect(await save()).toEqual({ ...receipt, replayed: true });
        await expect(save({ orderPageRef: item.orderPageRef })).rejects.toThrow(
          "already used",
        );
        expect(await covers(productShortcode)).toEqual(own);
        expect(await readRunRepairWrites(ctx.db, item.run.id)).toMatchObject([
          { kind: "save_product_cover", productShortcode, undone: false },
        ]);

        await undoWrite(home, target.id, receipt.receiptRef);
        expect(await covers(productShortcode)).toEqual([]);
        expect(await stateOf(target.id)).toEqual(before);
        expect(await save()).toMatchObject({ replayed: true, undone: true });
        // What a member took off stays off.
        const next = await item.stage(1);
        const again = {
          requestKey: "again",
          pageRef: await item.show(next),
          coverKey: parseShortcodeFor("image", next.shortcode),
        };
        expect(await save(again)).toMatchObject({ reason: "held" });
        expect(await covers(productShortcode)).toEqual([]);
      });

      it("needs the order page for a Product without a listing", async () => {
        const item = await photographed({ seen: null });
        const { save, orderPageRef, productShortcode } = item;
        await refusedAs(item, save, "wrong_target");
        saved(await save({ orderPageRef }));
        expect(await covers(productShortcode)).toHaveLength(1);
      });

      it.each<[string, Parameters<typeof photographed>[0]]>([
        [
          "another size's listing is saved on the Product",
          {
            name: "Pine flour 15 lb",
            page: { title: "Pine flour 4.5 lb" },
          },
        ],
        [
          "the Product is another size than the item",
          { name: "Pine flour 15 lb", product: "Pine flour 4.5 lb" },
        ],
        [
          "the listing is another version",
          {
            name: "Fruit yogurt Strawberry",
            page: { title: "Fruit yogurt Blueberry" },
          },
        ],
        [
          "the page is not the saved listing",
          { page: { finalUrl: `${LISTING}-2` } },
        ],
        [
          "the Product has another listing at this store",
          { seen: `${LISTING}-old` },
        ],
        [
          "the order page links the item to two places",
          {
            seen: null,
            order: {
              links: [listed(), listed(`${LISTING}-2`, "Pine mug", "link_2")],
            },
          },
        ],
        [
          "the order page links another item there too",
          {
            seen: null,
            names: ["Oak tray"],
            order: { links: [listed(), listed(LISTING, "Oak tray", "link_2")] },
          },
        ],
        ["two items share the title", { seen: null, names: ["Pine mug"] }],
      ])("refuses when %s", async (_, options) => {
        const item = await photographed(options);
        await refusedAs(
          item,
          () => item.save({ orderPageRef: item.orderPageRef }),
          "wrong_target",
        );
        expect(verifier).not.toHaveBeenCalled();
      });

      it("refuses a listing two Products have", async () => {
        const item = await photographed();
        await stocked(item.home, "Red cup", { seen: LISTING });
        await refusedAs(item, item.save, "wrong_target");
        expect(verifier).not.toHaveBeenCalled();
      });

      const OLD = `https://${HOST}/items/old-mug`;
      it.each<[string, string, (item: Photographed) => Promise<unknown>]>([
        ...(["seen", "sold"] as const).map(
          (how): [string, string, (item: Photographed) => Promise<unknown>] => [
            `another Product has the page as ${how} at another store`,
            "Another Product has this page",
            async ({ home }) => {
              const { id } = await storeBeside(home, how === "seen");
              const cup = await stocked(home, "Red cup");
              await keepAddress(home, cup, LISTING, { [how]: id });
            },
          ],
        ),
        [
          "its listing is on another host of the store",
          "another listing at this store",
          ({ home, productShortcode }) =>
            keepAddress(
              home,
              productShortcode,
              OLD.replace("https://", "https://www."),
            ),
        ],
        [
          "its listing is at a store that shares the orders",
          "another listing at this store",
          async ({ home, productShortcode }) => {
            const { id } = await storeBeside(home, true);
            const old = "https://wholefoodsmarket.com/items/old-mug";
            await keepAddress(home, productShortcode, old, { seen: id });
          },
        ],
        [
          "its listing on that store's host names no store",
          "another listing at this store",
          async ({ home, productShortcode }) => {
            await storeBeside(home, true);
            const old = "https://www.wholefoodsmarket.com/items/old-mug";
            await keepAddress(home, productShortcode, old);
          },
        ],
      ])("refuses when %s", async (_, detail, change) => {
        const item = await photographed({ seen: null });
        const { orderPageRef, productShortcode } = item;
        await change(item);
        expect(await item.save({ orderPageRef })).toMatchObject({
          status: "refused",
          reason: "wrong_target",
          detail: expect.stringContaining(detail),
        });
        expect(await covers(productShortcode)).toEqual([]);
        expect(verifier).not.toHaveBeenCalled();
      });

      it("allows a Product that an unrelated store lists too", async () => {
        const item = await photographed({ seen: null });
        const { home, orderPageRef, productShortcode } = item;
        const { id } = await storeBeside(home);
        const elsewhere = "https://outlet.example/items/pine-mug";
        await keepAddress(home, productShortcode, elsewhere, { sold: id });
        saved(await item.save({ orderPageRef }));
        expect(await covers(productShortcode)).toHaveLength(1);
      });

      it("refuses a Product that is on no item, or has a cover", async () => {
        const item = await photographed();
        const other = await stocked(item.home, "Red cup");
        await refusedAs(
          item,
          () => item.save({ productShortcode: other }),
          "wrong_target",
        );
        expect(await covers(other)).toEqual([]);
        saved(await item.save());
        const next = await item.stage(1);
        const again = {
          requestKey: "again",
          pageRef: await item.show(next),
          coverKey: parseShortcodeFor("image", next.shortcode),
        };
        await refusedAs(
          { ...item, photo: next },
          () => item.save(again),
          "already_done",
          1,
        );
        expect(verifier).toHaveBeenCalledOnce();
      });

      it.each<
        [string, string | RegExp, (item: Photographed) => Promise<unknown>]
      >([
        [
          "the photo is not the Product's",
          "Failed visual product verification",
          async () => verifier.mockResolvedValue({ verdict: "wrong_product" }),
        ],
        [
          "the photo was used already",
          "no live member reservation",
          () =>
            q().update(browserMediaReservation).set({ consumedAt: new Date() }),
        ],
        [
          "the photo is used while the model looks",
          /(?:The photo is gone\.|no live member reservation)/u,
          async () =>
            verifier.mockImplementation(async () => {
              await q()
                .update(browserMediaReservation)
                .set({ consumedAt: new Date() });
              return { verdict: "product_photo" };
            }),
        ],
        [
          "the photo is swapped after the model looked",
          "The photo is gone.",
          async ({ photo }) =>
            verifier.mockImplementation(async () => {
              stored.set(photo.key, PNG[1]!);
              return { verdict: "product_photo" };
            }),
        ],
      ])("refuses when %s", async (_, detail, change) => {
        const item = await photographed();
        await change(item);
        const files = [...stored.keys()];
        await expect(item.save()).resolves.toMatchObject({
          status: "refused",
          reason: "source_unusable",
          detail: expect.stringMatching(detail),
        });
        expect(await covers(item.productShortcode)).toEqual([]);
        expect([...stored.keys()]).toEqual(files);
      });

      it.each<
        [string, (item: Photographed) => Promise<unknown>, string | RegExp]
      >([
        [
          "the browser is revoked",
          () =>
            q().update(browserCompanionGrant).set({ revokedAt: new Date() }),
          /browser|scope|revoked|no completed page/iu,
        ],
        [
          "the Product gets a cover",
          async ({ productShortcode }) => {
            const [row] = await q()
              .select({ id: product.id })
              .from(product)
              .where(eq(product.shortcode, productShortcode));
            await createOrReuseAttachedImage(
              ctx.db,
              {
                key: "synthetic/own.png",
                filename: "own.png",
                contentType: "image/png",
                size: 10,
              },
              { entity: "product", id: row!.id },
            );
          },
          "already_done",
        ],
        [
          "the Product is renamed",
          ({ productShortcode }) =>
            q()
              .update(product)
              .set({ name: "Pine mug, blue glaze" })
              .where(eq(product.shortcode, productShortcode)),
          "unavailable",
        ],
        [
          "another Product claims the listing",
          ({ home }) => stocked(home, "Red cup", { seen: LISTING }),
          "wrong_target",
        ],
        [
          "the household stops changes",
          () => setRepairWritesSwitch(ctx.db, { enabled: false }),
          "stopped",
        ],
      ])(
        "writes nothing when, before the write, %s",
        async (_, change, expected) => {
          const item = await photographed();
          // Everything but the write itself already happened.
          const upload = vi.mocked(storage.upload).getMockImplementation()!;
          vi.mocked(storage.upload).mockImplementationOnce(async (file) => {
            await upload(file);
            await change(item);
          });
          const outcome = await item
            .save()
            .then(
              (result) =>
                result.status === "refused" ? result.reason : "applied",
              String,
            );
          expect(outcome).toMatch(expected);
          expect(await readRunRepairWrites(ctx.db, item.run.id)).toEqual([]);
          // Only the staged file is left.
          expect([...stored.keys()]).toEqual([item.photo.key]);
        },
      );

      it("refuses undo once the cover was changed", async () => {
        const item = await photographed();
        const { home, target, productShortcode } = item;
        const receipt = saved(await item.save());
        await q().update(entityAttachment).set({ sortOrder: 10 });
        await expect(
          undoWrite(home, target.id, receipt.receiptRef),
        ).rejects.toThrow("cover changed");
        expect(await covers(productShortcode)).toHaveLength(1);
      });
    });
  });
});
