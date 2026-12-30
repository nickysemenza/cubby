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
/** `scrubbed` stands in for the markup the clip carries; the real one is
 * tested through `handleClip`. */
const judge = (
  documents: readonly unknown[],
  url = PAGE,
  scrubbed: readonly unknown[] = documents,
) =>
  pagePrice(
    url,
    documents.map((document) => JSON.stringify(document)),
    scrubbed,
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
      "a graph whose offer stands apart",
      [
        {
          "@graph": [
            shirt({ "@id": "#offer" }, { "@id": `${PAGE}#product` }),
            offer("19.00", {
              "@id": `${PAGE}#offer`,
              itemOffered: { "@id": "#product" },
            }),
          ],
        },
      ],
      19,
    ],
    [
      "related products with their own SKU",
      [
        shirt(offer("19.00"), {
          sku: "A",
          isRelatedTo: shirt(offer("39.00"), { sku: "B" }),
        }),
      ],
      19,
    ],
  ])("states the price of %s", (_label, documents, usd) => {
    expect(judge(documents)).toEqual(one(usd));
  });

  it("takes the offer of the Product Cubby saves, if the address agrees", () => {
    const documents = (sku: string) => [
      shirt(
        [
          offer("19.00", { sku: "S", ...variant(111) }),
          offer("39.00", { sku: "L", ...variant(222) }),
        ],
        { sku },
      ),
    ];
    const at = `${PAGE}?variant=222&utm_source=mail`;
    // The store still renders S, so Cubby would save S.
    expect(judge(documents("S"), at)).toEqual(UNCLEAR);
    expect(judge(documents("L"), at)).toEqual(one(39));
    expect(
      judge(
        documents("S"),
        "https://www.shop.example.test/collections/new/products/shirt?variant=111",
      ),
    ).toEqual(one(19));
    for (const query of ["?variant=333", "?variant=111&variant=222"])
      expect(judge(documents("S"), PAGE + query)).toEqual(UNCLEAR);
  });

  it.each<[string, object, object]>([
    ["?ref=newsletter&page=2&_pos=1", {}, one(19)],
    ["?color=navy-blue&size=XL", { color: "Navy Blue", size: "XL" }, one(19)],
    ["?sku=SYN-1", { sku: "syn-1" }, one(19)],
    ["?size=L", { size: "XL" }, UNCLEAR],
    ["?attribute_pa_color=red", {}, UNCLEAR],
    ["?variant=222", {}, UNCLEAR],
    ["?skuId=SYN-2", { sku: "SYN-1" }, UNCLEAR],
    ["?selling_plan=9", { sku: "SYN-1" }, UNCLEAR],
    ["#reviews", {}, one(19)],
  ])("checks a lone price against the address %s", (address, patch, out) => {
    expect(judge([shirt(offer(19), patch)], PAGE + address)).toEqual(out);
  });

  it.each(["#product", "#offer", " #offer", "?"])(
    "takes no evidence from the page's own address through %j",
    (reference) => {
      const red = (patch: object) =>
        shirt(offer(19, { sku: "RED", ...patch }), { sku: "RED", size: "S" });
      for (const query of [
        "?sku=BLUE",
        "?variant=222",
        "?size=Large",
        "?selling_plan=999",
      ]) {
        const at = PAGE + query;
        expect(judge([red({ "@id": reference })], at)).toEqual(UNCLEAR);
        expect(judge([red({ url: reference })], at)).toEqual(UNCLEAR);
        const product = { ...red({}), "@id": reference };
        expect(judge([product], at)).toEqual(UNCLEAR);
        expect(judge([{ ...product, offers: undefined }], at)).toEqual(UNCLEAR);
      }
      // Nor the ASIN in its path.
      const listing = "https://market.example.test/dp/B000000001";
      expect(judge([red({ "@id": reference })], listing)).toEqual(UNCLEAR);
    },
  );

  it("still matches graph references at an address with a query", () => {
    const graph = {
      "@graph": [
        shirt({ "@id": "#offer" }, { "@id": "#product", sku: "RED" }),
        offer(19, { "@id": `${PAGE}?sku=RED#offer` }),
      ],
    };
    expect(judge([graph], `${PAGE}?sku=RED`)).toEqual(one(19));
    // A query the markup wrote itself still counts.
    expect(
      judge([shirt(offer(19, variant(111)))], `${PAGE}?variant=111`),
    ).toEqual(one(19));
  });

  it("needs a selection of numbered options in the fragment confirmed", () => {
    const page = "https://shop.example.test/shirt.html";
    const lowest = (url: string) => [
      shirt(offer("19.00", { url }), { url: page }),
    ];
    for (const chosen of ["#93=49&144=168", "#93=49"]) {
      expect(judge(lowest(page), page + chosen)).toEqual(UNCLEAR);
      expect(judge(lowest(page + chosen), page + chosen)).toEqual(one(19));
      expect(judge([shirt(undefined)], page + chosen)).toEqual(UNCLEAR);
    }
    expect(judge(lowest(`${page}#93=50`), `${page}#93=49`)).toEqual(UNCLEAR);
    for (const anchor of ["", "#reviews", "#49", "#tab=2", "#93=49&tab=2"])
      expect(judge(lowest(page), page + anchor)).toEqual(one(19));
  });

  it.each(["Monthly Planner", "Purina Pro Plan Chicken", "12 Per Pack"])(
    "reads no condition in an offer that repeats its Product's name: %s",
    (name) => {
      const named = (title: string, patch: object = {}) =>
        judge([shirt(offer(19, { name: title, ...patch }), { name })]);
      expect(named(name)).toEqual(one(19));
      expect(named(` ${name.toUpperCase()} `)).toEqual(one(19));
      expect(named(`${name}, monthly`)).toEqual(UNCLEAR);
      expect(named(name, { url: "?selling_plan=9" })).toEqual(UNCLEAR);
      expect(named(name, { unitText: "lb" })).toEqual(UNCLEAR);
    },
  );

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
      // An MPN that spells a SKU does not say which offers are other items.
      ["another kind of identifier", { mpn: "SYN-EW" }, UNCLEAR],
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
      ["?Model=SYN-B2", one(39)],
      ["?Model=SYN-W1", UNCLEAR],
      // Not an option of these offers, but it still chooses a variant.
      ["?color=blue", UNCLEAR],
      ["?fit=slim", one(39)],
    ])("refuses an address that selects another: %s", (address, out) => {
      expect(judge(models({ sku: "SYN-B2" }), PAGE + address)).toEqual(out);
    });

    it("needs every other price to be a different item of that Product", () => {
      const main = (other: object) =>
        judge([
          shirt([offer(39, { sku: "A" }), offer(42, other)], { sku: "A" }),
        ]);
      expect(main({ sku: "B" })).toEqual(one(39));
      expect(main({})).toEqual(UNCLEAR);
      expect(main({ "@id": "#b" })).toEqual(UNCLEAR);
      // Cubby saves a group under its first variant, at that one's price.
      const variants = ["A", "B"].map((sku, index) =>
        shirt(offer(39 + index, { sku }), { sku }),
      );
      expect(
        judge([{ "@type": "ProductGroup", hasVariant: variants }]),
      ).toEqual(one(39));
    });
  });

  it("needs every option the offers name", () => {
    const documents = [
      shirt(
        [
          offer(39, { sku: "A", url: "?Model=Wired&Batch=Batch+1" }),
          offer(42, { sku: "B", url: "?Model=Wireless&Batch=Batch+1" }),
        ],
        { sku: "A" },
      ),
    ];
    expect(judge(documents, `${PAGE}?Batch=Batch%201&Model=Wired`)).toEqual(
      one(39),
    );
    expect(judge(documents, `${PAGE}?Model=Wired&Batch=2`)).toEqual(UNCLEAR);
    expect(judge(documents, `${PAGE}?Batch=Batch+1&Model=Wireless`)).toEqual(
      UNCLEAR,
    );
  });

  it("refuses a lone offer for another ASIN, variant or address", () => {
    const listing = "https://market.example.test/dp/B000000001/ref=sr_1";
    const at = (url: string) => [shirt(offer("19.00", { url }))];
    expect(judge(at("/dp/B000000002"), listing)).toEqual(UNCLEAR);
    expect(judge(at("/Shirt/dp/B000000001"), listing)).toEqual(one(19));
    expect(
      judge([shirt(offer("19.00", { sku: "B000000002" }))], listing),
    ).toEqual(UNCLEAR);
    expect(judge([shirt(offer("19.00"))], listing)).toEqual(UNCLEAR);
    expect(
      judge(
        [shirt(offer("19.00", { sku: "B000000001" }), { asin: "B000000002" })],
        listing,
      ),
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
    // Here Cubby saves the bulb, at the bulb's own price.
    expect(judge([bulb, lamp])).toEqual(one(7));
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
    ["a subscription's name", { name: "Monthly subscription" }],
    ["a subscription's address", { url: "?selling_plan=9" }],
    ["a unit price's name", { name: "Price per pound" }],
    ["a price not yet valid", { validFrom: day(2) }],
    ["an offer no longer available", { availabilityEnds: day(-2) }],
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
      "a list price alone",
      {
        price: undefined,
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

  it.each<[string, object]>([
    ["a description", { description: "Everyday cotton, priced per season" }],
    ["a category", { category: "Clothing" }],
    ["a sale", { businessFunction: "http://purl.org/goodrelations/v1#Sell" }],
    ["a past start", { validFrom: "2020-01-01T00:00:00Z" }],
    [
      "current availability",
      { availabilityStarts: "2020-01-01", availabilityEnds: day(0) },
    ],
    ["a lead time", { deliveryLeadTime: { value: 2, unitCode: "DAY" } }],
    ["a region", { areaServed: "US", eligibleRegion: { name: "US" } }],
    ["a warranty", { warranty: { durationOfWarranty: { value: 1 } } }],
    [
      "a crossed-out list price",
      {
        priceSpecification: [
          offer(19, { "@type": "UnitPriceSpecification" }),
          offer(39, {
            "@type": "UnitPriceSpecification",
            priceType: "https://schema.org/ListPrice",
          }),
        ],
      },
    ],
  ])("accepts %s", (_label, patch) => {
    expect(judge([shirt(offer("19.00", patch))])).toEqual(one(19));
  });

  // Ordinary pages of one price, as each platform prints them. These must save.
  it.each<[string, unknown[], string?]>([
    [
      "Shopify",
      [
        {
          "@context": "http://schema.org/",
          "@id": "/products/shirt#product",
          "@type": "Product",
          brand: { "@type": "Brand", name: "Synthetic Shop" },
          category: "Shirts",
          description: "Soft cotton.",
          name: "Synthetic Shirt",
          offers: {
            "@id": "/products/shirt?variant=111#offer",
            "@type": "Offer",
            availability: "http://schema.org/InStock",
            price: "19.00",
            priceCurrency: "USD",
            url: `${PAGE}?variant=111`,
          },
          url: PAGE,
        },
      ],
      `${PAGE}?variant=111`,
    ],
    [
      "WooCommerce, on sale",
      [
        {
          "@context": "https://schema.org/",
          "@graph": [
            {
              "@type": "BreadcrumbList",
              itemListElement: [{ "@type": "ListItem", position: 1 }],
            },
            {
              "@type": "Product",
              "@id": "https://shop.example.test/product/shirt/#product",
              name: "Synthetic Shirt",
              url: "https://shop.example.test/product/shirt/",
              sku: "SYN-1",
              offers: [
                {
                  "@type": "Offer",
                  priceSpecification: [
                    {
                      "@type": "UnitPriceSpecification",
                      price: "19.00",
                      priceCurrency: "USD",
                      validThrough: day(30),
                    },
                    {
                      "@type": "UnitPriceSpecification",
                      price: "39.00",
                      priceCurrency: "USD",
                      validThrough: day(30),
                      priceType: "https://schema.org/ListPrice",
                    },
                  ],
                  priceValidUntil: day(30),
                  availability: "https://schema.org/InStock",
                  url: "https://shop.example.test/product/shirt/",
                  seller: { "@type": "Organization", name: "Synthetic Shop" },
                  price: "19.00",
                  priceCurrency: "USD",
                },
              ],
            },
          ],
        },
      ],
      "https://shop.example.test/product/shirt/",
    ],
    [
      "Squarespace",
      [
        { "@context": "http://schema.org", "@type": "WebSite", name: "Shop" },
        shirt(
          offer(19, {
            url: "https://shop.example.test/store/p/shirt",
            availability: "InStock",
          }),
          { brand: "Synthetic Shop", image: "/shirt.jpg" },
        ),
      ],
      "https://shop.example.test/store/p/shirt",
    ],
    [
      "BigCommerce",
      [
        shirt(
          offer("19", {
            itemCondition: "https://schema.org/NewCondition",
            availability: "https://schema.org/InStock",
            url: "https://shop.example.test/shirt/",
            priceValidUntil: day(365),
          }),
          {
            sku: "SYN-1",
            mpn: "SYN-M1",
            url: "https://shop.example.test/shirt/",
            aggregateRating: { "@type": "AggregateRating", ratingValue: "5" },
            review: [{ "@type": "Review", name: "Good" }],
          },
        ),
      ],
      "https://shop.example.test/shirt/?setCurrencyId=1",
    ],
    [
      "Magento, with a structured-data extension",
      [
        shirt(
          offer("19.00", {
            url: "https://shop.example.test/shirt.html",
            availability: "http://schema.org/InStock",
            itemCondition: "http://schema.org/NewCondition",
          }),
          { sku: "SYN-1", image: "/media/shirt.jpg" },
        ),
      ],
      "https://shop.example.test/men/tops/shirt.html",
    ],
  ])("saves an ordinary %s page", (_label, documents, url) => {
    expect(judge(documents, url)).toEqual(one(19));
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
    const judgeRaw = (scripts: string[]) =>
      pagePrice(PAGE, scripts, [JSON.parse(good)]);
    expect(judgeRaw([good, " "])).toEqual(one(19));
    expect(judgeRaw([good, "{"])).toEqual(UNCLEAR);
    expect(judgeRaw(Array(11).fill(good))).toEqual(UNCLEAR);
    expect(judge([shirt(Array(201).fill(offer("19.00")))])).toEqual(UNCLEAR);
    expect(judgeRaw([good, `"${"x".repeat(1_000_000)}"`])).toEqual(UNCLEAR);
  });

  it("judges the Product the scrubbed markup names, not one it dropped", () => {
    const hat = shirt(offer(7), { name: "Synthetic Hat", sku: "HAT" });
    const list = { "@type": "ItemList", itemListElement: [{ item: hat }] };
    const main = shirt(offer(19), { sku: "A" });
    expect(judge([list, main], PAGE, [main])).toEqual(one(19));
    expect(judge([list, main])).toEqual(one(7));
    expect(judge([list], PAGE, [])).toEqual(UNCLEAR);
  });

  it("says when no price is stated anywhere", () => {
    const none = { kind: "none" };
    expect(judge([])).toEqual(none);
    expect(judge([shirt(undefined)])).toEqual(none);
    expect(
      judge([shirt({ "@type": "Offer", availability: "InStock" })]),
    ).toEqual(none);
    // The page's words would price the variant in its address, not this one.
    expect(
      judge([shirt(undefined, { sku: "S" })], `${PAGE}?variant=222`),
    ).toEqual(UNCLEAR);
  });
});
