import { describe, expect, it } from "vite-plus/test";

import { pagePrice } from "./page-price";

// Every shop, product and price here is synthetic.
const PAGE = "https://shop.example.test/products/shirt";
const offer = (price: unknown, patch: object = {}) => ({
  "@type": "Offer",
  price,
  priceCurrency: "USD",
  ...patch,
});
const shirt = (offers: unknown, patch: object = {}) => ({
  "@type": "Product",
  name: "Synthetic Shirt",
  offers,
  ...patch,
});
const judge = (documents: readonly unknown[], url = PAGE) =>
  pagePrice(
    url,
    documents.map((document) => JSON.stringify(document)),
  );
const one = (usd: number) => ({ kind: "one", usd });
const UNCLEAR = { kind: "unclear" };
const variant = (id: number) => ({ url: `${PAGE}?variant=${id}` });
const DAY = 86_400_000;
const day = (offset: number) =>
  new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);

describe("pagePrice", () => {
  it.each<[string, unknown[], number]>([
    ["one offer", [shirt(offer("19.00"))], 19],
    ["a number", [shirt(offer(19.99))], 19.99],
    ["several offers at one price", [shirt([offer("19"), offer(19)])], 19],
    ["a graph", [{ "@graph": [shirt(offer("19.00"))] }], 19],
    [
      "a range of one price",
      [
        shirt({
          "@type": "AggregateOffer",
          lowPrice: "19.00",
          highPrice: 19,
          offerCount: 3,
          priceCurrency: "USD",
        }),
      ],
      19,
    ],
    [
      "a plain specification alone",
      [
        shirt({
          "@type": "Offer",
          priceSpecification: [
            {
              "@type": "UnitPriceSpecification",
              price: "19.00",
              priceCurrency: "USD",
              valueAddedTaxIncluded: false,
              validThrough: day(30),
            },
          ],
        }),
      ],
      19,
    ],
    [
      "an ordinary shop's delivery, returns and seller",
      [
        shirt(
          offer("19.00", {
            url: "/products/shirt",
            availability: "https://schema.org/InStock",
            priceValidUntil: day(30),
            seller: { "@type": "Organization", name: "Shop", priceRange: "$$" },
            shippingDetails: {
              "@type": "OfferShippingDetails",
              shippingRate: { value: 5, currency: "USD" },
            },
            hasMerchantReturnPolicy: { returnFees: "FreeReturn" },
          }),
        ),
        { "@type": "Review", itemReviewed: { name: "Synthetic Shirt" } },
      ],
      19,
    ],
    [
      "related products at their own addresses",
      [
        shirt(offer("19.00"), { url: PAGE }),
        {
          "@type": "ItemList",
          itemListElement: [
            {
              "@type": "ListItem",
              item: shirt(offer("39.00"), {
                name: "Synthetic Hat",
                url: "/products/hat",
              }),
            },
          ],
        },
      ],
      19,
    ],
  ])("states the price of %s", (_label, documents, usd) => {
    expect(judge(documents)).toEqual(one(usd));
  });

  it("takes the offer the page's address names, over the Product's own SKU", () => {
    const documents = [
      shirt(
        [
          offer("19.00", { sku: "S", ...variant(111) }),
          offer("39.00", { sku: "L", ...variant(222) }),
        ],
        { sku: "S" },
      ),
    ];
    expect(judge(documents, `${PAGE}?variant=222&utm_source=mail`)).toEqual(
      one(39),
    );
    expect(
      judge(
        documents,
        "https://www.shop.example.test/collections/new/products/shirt?variant=111",
      ),
    ).toEqual(one(19));
    expect(judge(documents, `${PAGE}?variant=333`)).toEqual(UNCLEAR);
  });

  it("states the price of a shop with one product at its front page", () => {
    const front = "https://shop.example.test/";
    expect(judge([shirt(offer("19.00"))], front)).toEqual(one(19));
    expect(judge([shirt(offer("19.00", { url: "/" }))], front)).toEqual(
      one(19),
    );
  });

  describe("at an address that selects no offer", () => {
    const models = (patch: object, addressed = true) => [
      shirt(
        [
          ["SYN-B1", 39],
          ["SYN-B2", 39],
          ["SYN-W1", 42],
          ["SYN-EW", 81],
          ["SYN-DUP", 50],
          ["SYN-DUP", 55],
        ].map(([sku, price]) =>
          offer(price, { sku, ...(addressed && { url: `?Model=${sku}` }) }),
        ),
        patch,
      ),
    ];

    it.each<[string, object, object]>([
      ["the base model", { sku: "SYN-B2" }, one(39)],
      ["another model", { sku: "SYN-W1" }, one(42)],
      ["another identifier of the offer", { mpn: "SYN-EW" }, one(81)],
      ["a SKU no offer has", { sku: "SYN-X" }, UNCLEAR],
      ["no SKU", {}, UNCLEAR],
      ["a SKU offered at two prices", { sku: "SYN-DUP" }, UNCLEAR],
    ])(
      "takes the offer the Product says it shows: %s",
      (_label, patch, out) => {
        expect(judge(models(patch))).toEqual(out);
        expect(judge(models(patch, false))).toEqual(out);
        expect(judge(models(patch), `${PAGE}?utm_source=x&gclid=1`)).toEqual(
          out,
        );
      },
    );

    it.each<[string, object]>([
      ["?Model=SYN-W1", one(42)],
      ["?Model=SYN-X", UNCLEAR],
      // Not an option of these offers, but it may still choose a variant.
      ["?color=blue", UNCLEAR],
      ["#SYN-W1", UNCLEAR],
      ["/SYN-W1", one(42)],
    ])("lets an address that selects something win: %s", (address, out) => {
      expect(judge(models({ sku: "SYN-B2" }), PAGE + address)).toEqual(out);
    });

    it("needs every other price to be a different item of that Product", () => {
      const main = (other: object) =>
        judge([
          shirt([offer(39, { sku: "A" }), offer(42, other)], { sku: "A" }),
        ]);
      expect(main({ sku: "B" })).toEqual(one(39));
      expect(main({})).toEqual(UNCLEAR);
      // Being listed first does not make a variant the one on the page.
      const variants = ["A", "B"].map((sku, index) =>
        shirt(offer(39 + index, { sku }), { sku }),
      );
      expect(
        judge([{ "@type": "ProductGroup", hasVariant: variants }]),
      ).toEqual(UNCLEAR);
    });
  });

  it("needs every option the offers name", () => {
    const documents = [
      shirt([
        offer(39, { url: "?Model=Wired&Batch=Batch+1" }),
        offer(39, { url: "?Model=Wired&Batch=Batch+2" }),
        offer(42, { url: "?Model=Wireless&Batch=Batch+1" }),
      ]),
    ];
    expect(judge(documents, `${PAGE}?Model=Wired&Batch=Batch%201`)).toEqual(
      one(39),
    );
    expect(judge(documents, `${PAGE}?Batch=Batch+1&Model=Wireless`)).toEqual(
      one(42),
    );
    expect(judge(documents, `${PAGE}?Model=Wireless`)).toEqual(UNCLEAR);
  });

  it("refuses a lone offer for another ASIN, variant or address", () => {
    const listing = "https://market.example.test/dp/B000000001/ref=sr_1";
    const at = (url: string) => [shirt(offer("19.00", { url }))];
    expect(judge(at("/dp/B000000002"), listing)).toEqual(UNCLEAR);
    expect(judge(at("/Shirt/dp/B000000001"), listing)).toEqual(one(19));
    expect(
      judge([shirt(offer("19.00", { sku: "B000000002" }))], listing),
    ).toEqual(UNCLEAR);
    expect(judge(at("?variant=111"), `${PAGE}?variant=222`)).toEqual(UNCLEAR);
    expect(judge(at("?variant=111"), `${PAGE}#variant=222`)).toEqual(UNCLEAR);
    expect(judge(at("/products/hat"))).toEqual(UNCLEAR);
    // The offer's bare address does not hide the variant its Product names.
    expect(
      judge(
        [shirt(offer(19, { url: PAGE }), variant(111))],
        `${PAGE}?variant=222`,
      ),
    ).toEqual(UNCLEAR);
  });

  const listed = (patch: object) => ({
    "@type": "ItemList",
    itemListElement: [
      { "@type": "ListItem", item: shirt(offer("39.00"), patch) },
    ],
  });
  it.each<[string, unknown[]]>([
    ["same SKU", [listed({ sku: "A" })]],
    ["same SKU elsewhere", [listed({ sku: "A", url: "/sale/shirt-a" })]],
    [
      "same offer @id, untyped",
      [{ "@graph": [{ "@id": "#offer", price: 39, priceCurrency: "USD" }] }],
    ],
    [
      "an unpriced offer",
      [shirt({ "@type": "Offer", availability: "InStock" })],
    ],
    ["same SKU on a loose offer", [offer(39, { sku: "A", url: "/sale" })]],
    [
      "same offer @id written whole",
      [offer(39, { "@id": `${PAGE}#offer`, url: "/sale" })],
    ],
  ])("refuses a second price for the product: %s", (_label, others) => {
    const main = shirt(offer("19.00", { "@id": "#offer", url: PAGE }), {
      sku: "A",
    });
    expect(judge([main, ...others])).toEqual(UNCLEAR);
    expect(judge([...others, main])).toEqual(UNCLEAR);
  });

  it("refuses the price of a Product other than the one Cubby would save", () => {
    const lamp = { "@type": "Product", name: "Synthetic Lamp" };
    const bulb = {
      "@type": "Product",
      name: "Synthetic Bulb",
      offers: offer(7),
    };
    expect(judge([lamp, bulb])).toEqual(UNCLEAR);
    expect(judge([bulb, lamp])).toEqual(UNCLEAR);
    expect(
      judge([
        { ...lamp, url: "/products/lamp" },
        { ...bulb, url: PAGE },
      ]),
    ).toEqual(UNCLEAR);
  });

  it.each<[string, object]>([
    ["no currency", { priceCurrency: undefined }],
    ["CAD", { priceCurrency: "CAD" }],
    ["fractional cents", { price: "19.995" }],
    ["zero", { price: "0.00" }],
    ["a negative amount", { price: "-4.50" }],
    ["a printed sign", { price: "$19.00" }],
    ["words", { price: "TBD" }],
    ["a nested amount", { price: { value: 19, currency: "USD" } }],
    ["an expired price", { priceValidUntil: day(-2) }],
    ["an unreadable expiry", { priceValidUntil: "soon" }],
    ["a unit", { unitText: "lb" }],
    ["a member tier", { validForMemberTier: { name: "Plus" } }],
    ["a customer type", { eligibleCustomerType: "Business" }],
    ["a minimum quantity", { eligibleQuantity: { minValue: 3 } }],
    ["a lease", { businessFunction: "LeaseOut" }],
    ["a low price alone", { price: undefined, lowPrice: 19 }],
    ["a range", { price: undefined, lowPrice: 19, highPrice: 39 }],
    ["a range beside its low price", { lowPrice: 19, highPrice: 39 }],
    ["a text specification", { priceSpecification: "$39" }],
    [
      "a foreign specification",
      { priceSpecification: { priceCurrency: "EUR" } },
    ],
    ["another specification", { priceSpecification: offer(39) }],
    [
      "a list price",
      {
        priceSpecification: {
          "@type": "UnitPriceSpecification",
          priceType: "ListPrice",
          price: 19,
          priceCurrency: "USD",
        },
      },
    ],
    [
      "a plain and a compound specification",
      {
        price: undefined,
        priceSpecification: [
          offer(19, { "@type": "PriceSpecification" }),
          offer(39, { "@type": "CompoundPriceSpecification" }),
        ],
      },
    ],
  ])("refuses %s", (_label, patch) => {
    expect(judge([shirt(offer("19.00", patch))])).toEqual(UNCLEAR);
  });

  it("refuses a price on a wrapper or a bare Product", () => {
    expect(
      judge([
        shirt({
          "@type": "AggregateOffer",
          eligibleCustomerType: "Business",
          offers: [offer(19)],
        }),
      ]),
    ).toEqual(UNCLEAR);
    expect(judge([shirt("$19.00")])).toEqual(UNCLEAR);
    expect(
      judge([shirt(undefined, { price: 19, priceCurrency: "USD" })]),
    ).toEqual(UNCLEAR);
  });

  it("refuses markup it cannot read whole", () => {
    const good = JSON.stringify(shirt(offer("19.00")));
    expect(pagePrice(PAGE, [good, " "])).toEqual(one(19));
    expect(pagePrice(PAGE, [good, "{"])).toEqual(UNCLEAR);
    expect(pagePrice(PAGE, Array(11).fill(good))).toEqual(UNCLEAR);
    expect(judge([shirt(Array(201).fill(offer("19.00")))])).toEqual(UNCLEAR);
    expect(pagePrice(PAGE, [good, `"${"x".repeat(1_000_000)}"`])).toEqual(
      UNCLEAR,
    );
  });

  it("says when no price is stated anywhere", () => {
    const none = { kind: "none" };
    expect(judge([])).toEqual(none);
    expect(judge([shirt(undefined)])).toEqual(none);
    expect(
      judge([shirt({ "@type": "Offer", availability: "InStock" })]),
    ).toEqual(none);
  });
});
