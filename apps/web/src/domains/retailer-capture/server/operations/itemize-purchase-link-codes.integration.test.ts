import { type ProductId } from "@cubby/schemas/identifiers";
import { linkProductsInput } from "@cubby/schemas/repair-writes";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { browserProductEvidence } from "~/server/db/browser-companion-schema";
import { entityExternalId, expense, product } from "~/server/db/schema";

import {
  HOST,
  type Household,
  type Item,
  itemizePurchaseFixture,
  productLinkFixture,
} from "./itemize-purchase.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a repair Run's purchase from a stored page", () => {
  const ctx = withTestDb();
  const { setRepairWritesSwitch, q, undoWrite } = itemizePurchaseFixture(ctx);

  describe("linking items to Products", () => {
    const {
      LISTING,
      listed,
      orderPage,
      itemized,
      stocked,
      reasons,
      linked,
      newMug,
      mugRow,
      readAgain,
    } = productLinkFixture(ctx);

    /** Another saved listing, which shows where the store's addresses have
     * their code. */
    const cupListed = async (home: Household, query = "") => {
      const cup = await stocked(home, "Red cup", { sku: "CUP-9" });
      await q()
        .update(entityExternalId)
        .set({ url: `https://${HOST}/items/CUP-9${query}` })
        .where(eq(entityExternalId.externalId, "CUP-9"));
      return cup;
    };
    // A repeat purchase: the Product has the store's code, but no saved page.
    it.each([
      ["prints", "SKU MUG-1", LISTING],
      ["has in the item's address", "Blue", `https://${HOST}/items/MUG-1`],
    ])(
      "links the one Product with the code the page %s, and undo forgets the page",
      async (_, cell, href) => {
        const { home, target, code, link } = await itemized(
          undefined,
          mugRow(cell, href),
        );
        const existing = await stocked(home, "Pine mug", { sku: "MUG-1" });
        await cupListed(home);
        const before = await q().select().from(entityExternalId);
        const receipt = linked(
          await link([{ expenseShortcode: code, choices: [{ existing }] }]),
        );
        expect(receipt.productShortcode).toBe(existing);
        const seen = () =>
          q()
            .select({ url: browserProductEvidence.url })
            .from(browserProductEvidence);
        expect(await seen()).toEqual([{ url: href }]);
        await undoWrite(home, target.id, receipt.receiptRef);
        expect(await seen()).toEqual([]);
        expect(await q().select().from(entityExternalId)).toEqual(before);
        const again = await link(
          [{ expenseShortcode: code, choices: [{ existing }] }],
          "again",
        );
        expect(reasons(again)).not.toContain("applied");
      },
    );

    it.each<
      [string, string, string, (item: Item, id: ProductId) => Promise<unknown>]
    >([
      [
        "size",
        "Pine syrup 8 oz",
        "SKU MUG-1",
        (_, id) =>
          q().update(product).set({ size: "16 oz" }).where(eq(product.id, id)),
      ],
      [
        "version beside the title",
        "Fruit yogurt",
        "SKU MUG-1 Blueberry",
        (_, id) =>
          q()
            .update(product)
            .set({ size: "Strawberry" })
            .where(eq(product.id, id)),
      ],
      [
        "brand",
        "Zeta pine mug",
        "SKU MUG-1",
        async (_, id) => {
          const [acme, zeta] = [
            await insert(ctx.db, "vendor", { name: "Acme" }),
            await insert(ctx.db, "vendor", { name: "Zeta" }),
          ];
          await insert(ctx.db, "product", { name: "Cup", brandId: zeta.id });
          await q()
            .update(product)
            .set({ brandId: acme.id })
            .where(eq(product.id, id));
        },
      ],
      [
        "name",
        "Pine mug",
        "SKU MUG-1",
        (_, id) =>
          q()
            .update(product)
            .set({ name: "Pine mug, boxed" })
            .where(eq(product.id, id)),
      ],
      [
        "letter size",
        "Pine shirt",
        "SKU MUG-1 Size: S",
        (_, id) =>
          q().update(product).set({ size: "XL" }).where(eq(product.id, id)),
      ],
      [
        "color",
        "Blue pine mug",
        "SKU MUG-1",
        (_, id) =>
          q().update(product).set({ color: "Red" }).where(eq(product.id, id)),
      ],
      [
        "suffix in its name",
        "Ear pods 2",
        "SKU MUG-1",
        (_, id) =>
          q()
            .update(product)
            .set({ name: "Ear pods 2+" })
            .where(eq(product.id, id)),
      ],
      [
        "model",
        "Ear pods",
        "SKU MUG-1 Model: EP-13",
        (_, id) =>
          q().update(product).set({ model: "EP-12" }).where(eq(product.id, id)),
      ],
      [
        "model without a colon",
        "Ear pods",
        "SKU MUG-1 Model EP-13",
        (_, id) =>
          q().update(product).set({ model: "EP-12" }).where(eq(product.id, id)),
      ],
      [
        "color beside the title",
        "Pine shirt",
        "SKU MUG-1 Color: Blue",
        (_, id) =>
          q().update(product).set({ color: "Red" }).where(eq(product.id, id)),
      ],
      [
        "pack count beside the title",
        "Paper cups 12 pack",
        "SKU MUG-1 Pack: 6",
        async () => undefined,
      ],
      [
        "pack count in its size",
        "Paper cups",
        "SKU MUG-1 6 pack",
        (_, id) =>
          q()
            .update(product)
            .set({ size: "Pack: 12" })
            .where(eq(product.id, id)),
      ],
      [
        "holder of the code",
        "Pine mug",
        "SKU MUG-1",
        async ({ home }) => {
          await stocked(home, "Red cup", { seen: `${LISTING}-red` });
          await q().update(browserProductEvidence).set({ sku: "MUG-1" });
        },
      ],
    ])(
      "asks when a repeat purchase has another %s",
      async (_, name, cell, change) => {
        const item = await itemized([name], mugRow(cell, LISTING, name));
        const existing = await stocked(item.home, name, { sku: "MUG-1" });
        const [known] = await q()
          .select({ id: product.id })
          .from(product)
          .where(eq(product.shortcode, existing));
        await change(item, known!.id);
        const asked = [
          { expenseShortcode: item.code, choices: [{ existing }] },
        ];
        expect(reasons(await item.link(asked))).toEqual(["needs_member"]);
      },
    );

    // Cubby's names are tidied, so the title seldom equals one. The code in the
    // item's address says which Product it is, unless the names disagree.
    it.each([
      [
        "applied",
        "Acme Farm, Organic Oat Rings, 8.8 Ounce",
        "Acme Farm Organic Oat Rings, 8.8 Ounce",
      ],
      [
        "applied",
        "Acme Farm Crunchy Oat Rings (Pack of 12), Whole Grain Breakfast for Kids",
        "Acme Farm Oat Rings, 12 Pack",
      ],
      ["applied", "Acme Farm Oat Rings 8.8oz", "Oat Rings Acme Farm 8.8 Oz"],
      ["applied", "Acme Farm Oat Rings", "Acme Farm Oat Rings Cereal"],
      ["needs_member", "Oat Rings", "Oat Rings Honey Crunch"],
      [
        "needs_member",
        "Acme Farm Mint Oat Rings",
        "Acme Farm Cinnamon Oat Rings",
      ],
      [
        "needs_member",
        "Acme Farm Oak Bread Board",
        "Acme Farm Pine Bread Board",
      ],
      ["needs_member", "Oat Rings (Pack of 12)", "Oat Rings, 6 Pack"],
      ["needs_member", "Oat Rings 8 oz", "Oat Rings 16 oz"],
      ["needs_member", "Acme Studio Ear Pods 2", "Acme Studio Ear Pods 3"],
      ["needs_member", "Acme Studio Ear Pods 2", "Acme Studio Ear Pods 2+"],
      ["needs_member", "Acme Studio Ear Pods 2+", "Acme Studio Ear Pods 2"],
      ["needs_member", "Acme Farm Blue Pine Mug", "Acme Farm Red Pine Mug"],
      ["needs_member", "Acme Farm Pine Shirt L", "Acme Farm Pine Shirt XL"],
      [
        "needs_member",
        "Acme Farm Pine Shirt Large",
        "Acme Farm Pine Shirt Small",
      ],
      ["needs_member", "Red clay bowl", "Pine mug"],
      [
        "applied",
        "Acme Farm Tonic, 12 Fluid Ounces",
        "Acme Farm Tonic 12 fl oz",
      ],
      ["applied", "Acme Pine Tray, 8x12 Inches", "Acme Pine Tray 8 x 12 in"],
      [
        "needs_member",
        "Acme Farm Tonic 12 oz (6 Bottles)",
        "Acme Farm Tonic 12 Pack",
      ],
      ["needs_member", "Acme Pine Tray 8 x 12 in", "Acme Pine Tray 8 x 12 cm"],
      ["needs_member", "Acme Lamp 60 Volts", "Acme Lamp 60 Watts"],
    ])(
      "is %s for “%s” with the code of “%s”",
      async (expected, name, known) => {
        const { home, code, link } = await itemized(
          [name],
          mugRow("1", `https://${HOST}/items/MUG-1`, name),
        );
        const existing = await stocked(home, known, { sku: "MUG-1" });
        await cupListed(home);
        const choices = [{ existing }];
        expect(
          reasons(await link([{ expenseShortcode: code, choices }])),
        ).toEqual([expected]);
      },
    );

    it.each([
      ["a variant", "/items/MUG-1?variant=11", "", ""],
      ["another code", "/items/MUG-1?sku=MUG-2", "", ""],
      [
        "a region only another Product has",
        "/items/MUG-1?region_country=US",
        "?region_country=US",
        "",
      ],
      [
        "another region",
        "/items/MUG-1?region_country=US",
        "?region_country=CA",
        "",
      ],
      ["no code, which the page prints", "/items/pine-mug", "", "SKU MUG-1"],
    ])(
      "settles a repeat purchase whose address has %s",
      async (_, path, query, cell) => {
        const name = "Acme Farm Pine Mug";
        const { home, code, link } = await itemized(
          [name],
          mugRow(cell || "1", `https://${HOST}${path}`, name),
        );
        const existing = await stocked(home, "Pine Mug", { sku: "MUG-1" });
        await cupListed(home, query);
        // Its code is in no address either.
        if (cell)
          await q()
            .update(entityExternalId)
            .set({ url: `https://${HOST}/items/pine-mug?v=9` })
            .where(eq(entityExternalId.externalId, "CUP-9"));
        const choices = [{ existing }];
        expect(
          reasons(await link([{ expenseShortcode: code, choices }])),
        ).toEqual(["needs_member"]);
      },
    );

    // Every way to prove a Product, against everything that can deny it. With a
    // printed code the names are equal, so only the rest can differ.
    type Known = Partial<typeof product.$inferInsert> & { name: string };
    type Denial = [string, string, string, Known, string?];
    const DENIALS: Denial[] = [
      [
        "nothing",
        "Acme Pine Tray 8 x 12 in",
        "",
        { name: "Acme Pine Tray", size: "8 x 12 Inches" },
      ],
      [
        "nothing",
        "Acme Tonic (Pack of 12)",
        "",
        { name: "Acme Tonic", size: "Pack: 12" },
      ],
      [
        "nothing",
        "Acme Tonic 12 oz",
        "",
        { name: "Acme Tonic", size: "12 fl oz" },
      ],
      ["nothing", "Acme Rings 1 lb", "", { name: "Acme Rings", size: "16 oz" }],
      [
        "nothing",
        "Acme Pine Shirt 2XL",
        "",
        { name: "Acme Pine Shirt", size: "XX-Large" },
      ],
      [
        "nothing",
        "Acme Large Eggs, 12 Count",
        "",
        { name: "Acme Large Eggs", size: "12 ct" },
      ],
      [
        "a variant",
        "Acme Pine Mug",
        "",
        { name: "Acme Pine Mug" },
        "?variant=12",
      ],
      [
        "another code",
        "Acme Pine Mug",
        "",
        { name: "Acme Pine Mug" },
        "?sku=MUG-2",
      ],
      [
        "a letter size",
        "Acme Pine Shirt S",
        "",
        { name: "Acme Pine Shirt", size: "L" },
      ],
      ["a letter size", "Acme Pine Shirt S", "", { name: "Acme Pine Shirt L" }],
      [
        "a letter size",
        "Acme Pine Shirt Large",
        "",
        { name: "Acme Pine Shirt", size: "X-Large" },
      ],
      [
        "a letter size below",
        "Acme Pine Shirt",
        "Size: S",
        { name: "Acme Pine Shirt", size: "L" },
      ],
      [
        "a letter size below",
        "Acme Pine Shirt",
        "Size S",
        { name: "Acme Pine Shirt", size: "L" },
      ],
      [
        "a count",
        "Acme Tonic 12 oz (6 Bottles)",
        "",
        { name: "Acme Tonic", size: "12 pack" },
      ],
      [
        "a count",
        "Acme Tonic 12 oz (6 Bottles)",
        "",
        { name: "Acme Tonic 12 Pack" },
      ],
      [
        "a unit",
        "Acme Pine Tray 8 x 12 in",
        "",
        { name: "Acme Pine Tray", size: "8 x 12 cm" },
      ],
      [
        "a unit",
        "Acme Pine Tray 8 x 12 in",
        "",
        { name: "Acme Pine Tray 8 x 12 cm" },
      ],
      [
        "a unit below",
        "Acme Pine Tray",
        "Size: 8 x 12 in",
        { name: "Acme Pine Tray", size: "8 x 12 cm" },
      ],
      ["a brand", "Zeta Pine Mug", "", { name: "Zeta Pine Mug" }],
      [
        "a color",
        "Acme Pine Mug Blue",
        "",
        { name: "Acme Pine Mug", color: "Red" },
      ],
      [
        "a color below",
        "Acme Pine Mug",
        "Color: Blue",
        { name: "Acme Pine Mug", color: "Red" },
      ],
      [
        "nothing",
        "Acme Pine Shirt",
        "Size: L",
        { name: "Acme Pine Shirt", size: "L" },
      ],
      [
        "nothing",
        "Acme Pine Shirt",
        "Size\nL",
        { name: "Acme Pine Shirt", size: "L" },
      ],
      [
        "nothing",
        "Acme Pine Shirt",
        "Blue / L",
        { name: "Acme Pine Shirt", size: "L", color: "Blue" },
      ],
      [
        "nothing",
        "Acme Pine Tray",
        "Qty 2",
        { name: "Acme Pine Tray", size: "8 x 12 cm" },
      ],
      [
        "nothing",
        "Acme Tonic",
        "2 x $5.00",
        { name: "Acme Tonic", size: "8 oz" },
      ],
      [
        "nothing",
        "Acme Pine Shirt",
        "Sold by S Goods",
        { name: "Acme Pine Shirt", size: "L" },
      ],
      ...[
        "S / Blue",
        "Blue, S",
        "S | Blue",
        "Blue · S",
        "S/Blue",
        "Size\nS",
        "Size:\nS",
      ].map((line): Denial => [
        "a letter size below",
        "Acme Pine Shirt",
        line,
        { name: "Acme Pine Shirt", size: "L" },
      ]),
      ...["S / Blue", "Blue, S", "S | Blue", "Blue · S", "Color\nBlue"].map(
        (line): Denial => [
          "a color below",
          "Acme Pine Shirt",
          line,
          { name: "Acme Pine Shirt", color: "Red" },
        ],
      ),
      [
        "a unit below",
        "Acme Pine Tray",
        "Size 8 x 12 in",
        { name: "Acme Pine Tray", size: "8 x 12 cm" },
      ],
      [
        "a unit below",
        "Acme Pine Tray",
        "8 x 12 in",
        { name: "Acme Pine Tray", size: "9 x 12 in" },
      ],
      [
        "a count below",
        "Acme Tonic",
        "6 Bottles",
        { name: "Acme Tonic", size: "12 pack" },
      ],
    ];
    const PROOFS = ["saved listing", "code in the address", "printed code"];
    it.each<[string, string, string, string, Known, string]>(
      PROOFS.flatMap((proof) =>
        DENIALS.filter(
          ([, title, , { name }]) => proof !== "printed code" || title === name,
        ).map(
          ([denial, title, line, known, query = ""]): [
            string,
            string,
            string,
            string,
            Known,
            string,
          ] => [proof, denial, title, line, known, query],
        ),
      ),
    )(
      "weighs a %s against %s: “%s” %s",
      async (proof, denial, title, line, known, query) => {
        const byListing = proof === "saved listing";
        const path = `https://${HOST}/items/${proof === "code in the address" ? "MUG-1" : "pine"}`;
        const { home, code, link } = await itemized([title], {
          page: orderPage(
            `${title}${proof === "printed code" ? " SKU MUG-1" : ""}\n${line}`,
            { links: [listed(path + query, title)] },
          ),
        });
        const existing = await stocked(
          home,
          known.name,
          byListing
            ? { seen: query ? `${path}?variant=11` : path }
            : { sku: "MUG-1" },
        );
        // Another Product has the item's own variant.
        await cupListed(home, "?variant=12");
        const acme = await insert(ctx.db, "vendor", { name: "Acme" });
        const zeta = await insert(ctx.db, "vendor", { name: "Zeta" });
        await insert(ctx.db, "product", { name: "Lamp", brandId: zeta.id });
        await q()
          .update(product)
          .set({ ...known, brandId: acme.id })
          .where(eq(product.shortcode, existing));
        const choices = [{ existing }];
        expect(
          reasons(await link([{ expenseShortcode: code, choices }])),
        ).toEqual([denial === "nothing" ? "applied" : "needs_member"]);
      },
    );

    it.each([
      [["S / Blue", "1", "$5.00"], "needs_member"],
      [["S", "2"], "needs_member"],
      [["Size", "S"], "needs_member"],
      [["L / Blue", "1", "$5.00"], "applied"],
      [["L", "2"], "applied"],
    ])("reads the cells %j beside a title as %s", async (cells, expected) => {
      const name = "Acme Pine Shirt";
      const { home, code, link } = await itemized([name], {
        page: orderPage("", {
          tables: [{ rows: [[name, ...cells]] }],
          links: [listed(LISTING, name)],
        }),
      });
      const existing = await stocked(home, name, { seen: LISTING });
      await q().update(product).set({ size: "L" });
      const choices = [{ existing }];
      expect(
        reasons(await link([{ expenseShortcode: code, choices }])),
      ).toEqual([expected]);
    });

    // Failure: a store reuses one listing, code and title for every vintage, so
    // a new order was linked to the vintage bought before.
    it.each([
      ["listing", "wine", "Pine red", false],
      ["listing", "wine", "Pine red 2019", false],
      ["listing", "wine", "Pine red 2018", true],
      ["listing", null, "Pine red", true],
      ["code", "wine", "Pine red", false],
      ["code", "wine", "Pine red 2018", true],
      ["code", null, "Pine red", true],
      ["name", "wine", "Pine red", false],
      ["name", null, "Pine red", true],
    ] as const)(
      "weighs the %s of a 2018 in a %s category for “%s”: links %s",
      async (by, ratingProfile, title, links) => {
        const href = by === "code" ? `https://${HOST}/items/RED-1` : LISTING;
        const { home, code, link } = await itemized([title], {
          page:
            by === "name"
              ? orderPage(title)
              : mugRow("SKU RED-1", href, title).page,
        });
        const existing = await stocked(home, "Pine red", {
          ...(by === "listing" && { seen: LISTING }),
          ...(by === "code" && { sku: "RED-1" }),
        });
        await cupListed(home);
        const category = await insert(ctx.db, "productCategory", {
          name: "Synthetic cellar",
          ratingProfile,
        });
        await q()
          .update(product)
          .set({ categoryId: category.id, attributes: { vintage: "2018" } })
          .where(eq(product.shortcode, existing));
        const result = await link([
          { expenseShortcode: code, choices: [{ existing }] },
        ]);
        expect(reasons(result)).toEqual([links ? "applied" : "needs_member"]);
      },
    );

    it.each<[string, string, string, Partial<typeof product.$inferInsert>]>([
      ["color", "Pine Mug Blue", "Pine Mug Red", {}],
      ["size", "Pine Shirt Size S", "Pine Shirt", { size: "L" }],
      ["brand", "Zeta Pine Mug", "Pine Mug", {}],
    ])(
      "asks when the Product with the listing has another %s",
      async (_, name, known, facts) => {
        const { home, code, link } = await itemized(
          [name],
          mugRow("1", LISTING, name),
        );
        const existing = await stocked(home, known, { seen: LISTING });
        const acme = await insert(ctx.db, "vendor", { name: "Acme" });
        const zeta = await insert(ctx.db, "vendor", { name: "Zeta" });
        await insert(ctx.db, "product", { name: "Lamp", brandId: zeta.id });
        await q()
          .update(product)
          .set({ brandId: acme.id, ...facts })
          .where(eq(product.shortcode, existing));
        for (const choices of [[{ existing }], [{ existing }, newMug]])
          expect(
            reasons(
              await link(
                [{ expenseShortcode: code, choices }],
                `${choices.length}`,
              ),
            ),
          ).toEqual(["needs_member"]);
      },
    );

    it.each([
      ["Pinecraft Supply", "applied"],
      ["Oakworks", "needs_member"],
    ])(
      "reads a title that starts with Pinecraft, for a Product of %s, as %s",
      async (brand, expected) => {
        const name = "Pinecraft Phone Stand, Adjustable";
        const { home, code, link } = await itemized(
          [name],
          mugRow("1", `https://${HOST}/items/MUG-1`, name),
        );
        const existing = await stocked(home, "Phone Stand", { sku: "MUG-1" });
        await cupListed(home);
        const short = await insert(ctx.db, "vendor", { name: "Pinecraft" });
        await insert(ctx.db, "product", { name: "Lamp", brandId: short.id });
        const its = await insert(ctx.db, "vendor", { name: brand });
        await q()
          .update(product)
          .set({ brandId: its.id })
          .where(eq(product.shortcode, existing));
        const choices = [{ existing }];
        expect(
          reasons(await link([{ expenseShortcode: code, choices }])),
        ).toEqual([expected]);
      },
    );

    it.each([
      ["listing", LISTING, { seen: LISTING }],
      ["code", `https://${HOST}/items/MUG-1`, { sku: "MUG-1" }],
    ])(
      "counts no choice that the item's %s rules out",
      async (_, href, ids) => {
        const { home, code, link } = await itemized(
          undefined,
          mugRow("1", href),
        );
        const existing = await stocked(home, "Pine mug", ids);
        const cup = await cupListed(home);
        const choices = [newMug, { existing: cup }, { existing }];
        expect(await link([{ expenseShortcode: code, choices }])).toMatchObject(
          {
            lines: [{ status: "applied", productShortcode: existing }],
          },
        );
      },
    );

    it.each([
      ["?ref_=od_1&utm_source=mail", "applied"],
      ["?ref_=od_1&pid=2", "needs_member"],
    ])("compares a page saved with %s: %s", async (query, expected) => {
      const { home, code, link } = await itemized();
      const existing = await stocked(home, "Pine mug", {
        seen: `${LISTING}${query}`,
      });
      const choices = [{ existing }];
      expect(
        reasons(await link([{ expenseShortcode: code, choices }])),
      ).toEqual([expected]);
    });

    it.each([
      ["another item's color above, and none of its own", "", "needs_member"],
      ["its own color below", "\nColor: Red", "applied"],
    ])(
      "settles a repeat purchase with %s as %s",
      async (_, below, expected) => {
        const title = "Pine shirt";
        const text = `Oak shirt\nColor: Blue\n${title} SKU MUG-1${below}`;
        const { home, codes, link } = await itemized(["Oak shirt", title], {
          page: orderPage(text, { links: [listed(LISTING, title)] }),
        });
        const existing = await stocked(home, title, { sku: "MUG-1" });
        await q().update(product).set({ color: "red" });
        const choices = [{ existing }];
        expect(
          reasons(await link([{ expenseShortcode: codes[1]!, choices }])),
        ).toEqual([expected]);
      },
    );

    it.each([
      ["another place", "/items/v2/MUG-9", { sku: "V2" }],
      ["a place no saved listing has", "/shop/MUG-1", { sku: "MUG-1" }],
    ])("asks for a code that an address has in %s", async (_, path, ids) => {
      const { home, code, link } = await itemized(
        undefined,
        mugRow("Blue", `https://${HOST}${path}`),
      );
      const existing = await stocked(home, "Pine mug", ids);
      await cupListed(home);
      const choices = [{ existing }];
      expect(
        reasons(await link([{ expenseShortcode: code, choices }])),
      ).toEqual(["needs_member"]);
    });

    // What the title says stands. A neighbour's size says nothing about it.
    it.each<[string, string, string[], number | null]>([
      ["its own size", "Pine syrup 8 oz", ["Pine syrup 8 oz"], 0],
      ["no size in Cubby", "Pine syrup", ["Pine syrup"], 0],
      ["no Product yet", "Pine syrup 8 oz", [], 0],
      [
        "one Product of its size",
        "Pine syrup 8 oz",
        ["Pine syrup 16 oz", "Pine syrup 8 oz"],
        1,
      ],
      [
        "two Products of its size",
        "Pine syrup 8 oz",
        ["Oak syrup 8 oz", "Pine syrup 8 oz"],
        1,
      ],
      [
        "a weight its title leaves out",
        "Pine syrup 2 pack",
        ["Pine syrup 2 pack 8 oz"],
        null,
      ],
    ])(
      "settles %s beside other sizes",
      async (_, name, candidates, expected) => {
        const { home, code, link } = await itemized([name], {
          page: orderPage(`${name}\nJar 16 oz\nJar 32 oz`, {
            links: [listed(LISTING, name)],
          }),
        });
        const known: Awaited<ReturnType<typeof stocked>>[] = [];
        for (const [at, one] of candidates.entries())
          known.push(
            await stocked(
              home,
              one,
              at === candidates.length - 1 ? { seen: LISTING } : {},
            ),
          );
        const choices = known.length
          ? known.map((existing) => ({ existing }))
          : [newMug];
        const result = await link([{ expenseShortcode: code, choices }]);
        expect(reasons(result)).toEqual([
          expected === null ? "needs_member" : "applied",
        ]);
        const persistedProductId =
          expected !== null && known.length === 0
            ? (
                await q()
                  .select({ productId: expense.productId })
                  .from(expense)
                  .where(eq(expense.shortcode, code))
              )[0]?.productId
            : null;
        expect({
          matched:
            expected !== null && known.length > 0
              ? result.lines[0]?.status === "applied"
                ? result.lines[0].productShortcode
                : null
              : null,
          created:
            expected !== null && known.length === 0
              ? linked(result).created
              : null,
          persisted:
            expected !== null && known.length === 0
              ? Boolean(persistedProductId)
              : null,
        }).toEqual({
          matched:
            expected !== null && known.length > 0 ? known[expected] : null,
          created: expected !== null && known.length === 0 ? true : null,
          persisted: expected !== null && known.length === 0 ? true : null,
        });
      },
    );

    it.each([
      ["8 oz or 16 oz", "Fruit yogurt 8 oz", null],
      ["Flavor: Strawberry or Blueberry", "Fruit yogurt Strawberry", null],
      ["16 oz", "Fruit yogurt", "8 oz"],
    ])("asks when a line says %s of %s", async (cell, productName, size) => {
      const name = "Fruit yogurt";
      const { home, code, link } = await itemized(
        [name],
        mugRow(cell, LISTING, name),
      );
      const existing = await stocked(home, productName, { seen: LISTING });
      await q()
        .update(product)
        .set({ size })
        .where(eq(product.shortcode, existing));
      expect(
        reasons(
          await link([{ expenseShortcode: code, choices: [{ existing }] }]),
        ),
      ).toEqual(["needs_member"]);
    });

    it("creates nothing when two reads differ after a code's first word", async () => {
      const { code, link, run } = await itemized(
        undefined,
        mugRow("SKU MUG RED"),
      );
      await readAgain(run, mugRow("SKU MUG BLUE").page);
      expect(
        reasons(await link([{ expenseShortcode: code, choices: [newMug] }])),
      ).toEqual(["needs_member"]);
    });

    it.each([
      ["product", 1],
      ["order", 0],
    ] as const)(
      "saves a link Chrome marks as of kind %s as a listing %d times",
      async (kind, listings) => {
        const { code, link } = await itemized(undefined, {
          page: orderPage("Pine mug", { links: [{ ...listed(), kind }] }),
        });
        expect(
          reasons(await link([{ expenseShortcode: code, choices: [newMug] }])),
        ).toEqual(["applied"]);
        expect(await q().$count(browserProductEvidence)).toBe(listings);
      },
    );

    it("takes each item once per request", () => {
      const line = {
        expenseShortcode: "EXP-0001",
        choices: [newMug],
      };
      const parsed = linkProductsInput.shape.lines.safeParse([line, line]);
      expect(JSON.stringify(parsed.error?.issues)).toContain(
        "Give each item once",
      );
    });

    it("makes one Product when two purchases create it at once", async () => {
      const first = await itemized();
      const second = await itemized(undefined, {
        home: first.home,
        orderId: "TEST-1002",
      });
      const results = await Promise.all(
        [first, second].map(({ code, link }) =>
          link([{ expenseShortcode: code, choices: [newMug] }]),
        ),
      );
      expect(results.flatMap(reasons).toSorted()).toEqual([
        "applied",
        "needs_member",
      ]);
      expect(await q().$count(product)).toBe(1);
    });

    it("stops at the switch while undo keeps working", async () => {
      const { home, target, codes, link } = await itemized([
        "Pine mug",
        "Oak tray",
      ]);
      const [mug, tray] = codes;
      const receipt = linked(
        await link([{ expenseShortcode: mug!, choices: [newMug] }]),
      );
      await setRepairWritesSwitch(ctx.db, { enabled: false });
      const choices = [{ create: {} }];
      expect(
        reasons(await link([{ expenseShortcode: tray!, choices }], "tray")),
      ).toEqual(["stopped"]);
      expect(await undoWrite(home, target.id, receipt.receiptRef)).toEqual({
        replayed: false,
      });
    });
  });
});
