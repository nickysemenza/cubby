import { sha256Hex } from "@cubby/schemas/values/sha256";
import { expect, test, type Page } from "@playwright/test";

import { readEvidenceDocument } from "../src/background-evidence.ts";

const orderNumber = "12-34567-89012";
const amazonOrderNumber = "123-4567890-1234567";
const item = {
  "@type": "OrderItem",
  orderQuantity: 2,
  orderedItem: { "@type": "Product", name: "Fixture Kettle" },
  priceSpecification: {
    "@type": "UnitPriceSpecification",
    price: "12.35",
    priceCurrency: "USD",
  },
};
const order = {
  "@context": "https://schema.org",
  "@type": "Order",
  orderNumber,
  orderStatus: "https://schema.org/OrderDelivered",
  price: "24.70",
  priceCurrency: "USD",
  orderedItem: [item],
};

async function read(
  page: Page,
  json: unknown,
  options: {
    allowReceipt?: boolean;
    account?: string;
    retailer?: "amazon" | "ebay";
    linkQuery?: string;
    href?: string;
    label?: string;
    repeated?: boolean;
    checkpoint?: boolean;
    enrolledNext?: boolean;
  } = {},
) {
  const amazon = options.retailer === "amazon";
  const number = amazon ? amazonOrderNumber : orderNumber;
  const account = amazon ? "amzn1.account.FIXTURE1234" : "fixture-buyer";
  const identity = await sha256Hex(`${amazon ? "amazon" : "ebay"}:${account}`);
  const origin = amazon ? "https://www.amazon.com" : "https://www.ebay.com";
  const url = `${origin}${amazon ? "/your-orders/orders" : "/mye/myebay/purchase"}`;
  const detail = amazon
    ? `/your-orders/order-details?orderID=${number}`
    : `https://vod.ebay.com/vod/FetchOrderDetails?orderId=${number}`;
  const profile = amazon ? "/gp/profile/" : "/usr/";
  const body = `<!doctype html><title>Orders</title>
    ${options.checkpoint ? '<form action="/checkpoint/continue"></form>' : ""}
    <script type="application/ld+json">${JSON.stringify(json).replaceAll("<", "\\u003c")}</script>
    <nav id="${amazon ? "nav-al-your-account" : "gh-ug"}">
      <a href="${profile}${options.account ?? account}">Profile</a>
    </nav>
    <main><h1>${amazon ? "Your Orders" : "Purchase history"}</h1>
      <a href="${options.href ?? detail}${options.linkQuery ?? ""}">${options.label ?? "Order details"}</a>
      ${options.repeated ? `<a href="${detail}">Details again</a>` : ""}
      ${options.enrolledNext ? '<a rel="next" href="?page=2">Next</a>' : ""}
      <p>Fixture private notes</p>
    </main>`;
  await page.route("**/*", (route) =>
    route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body })
      : route.abort(),
  );
  await page.goto(url);
  const result = await page.evaluate(
    `(${readEvidenceDocument.toString()})(${JSON.stringify(url)}, ${JSON.stringify(
      {
        kind: "missing_order",
        accountIdentityDigest: identity,
        ...(options.enrolledNext && {
          history: { origin, key: await sha256Hex(url) },
          vendorAccount: "VACCT-2ABC",
        }),
        orderNumber: number,
        page: 1,
      },
    )}${options.allowReceipt === undefined ? "" : `, ${options.allowReceipt}`})`,
  );
  return {
    result,
    found: { kind: "order", identity, orderFound: true, nextPageUrl: null },
  };
}

for (const retailer of ["amazon", "ebay"] as const) {
  test(`projects the exact ${retailer} receipt and omits private fields`, async ({
    page,
  }) => {
    const number = retailer === "amazon" ? amazonOrderNumber : orderNumber;
    const json = {
      "@context": order["@context"],
      "@graph": [
        { ...order, orderNumber: "00-00000-00000" },
        {
          ...order,
          orderNumber: number,
          customer: { name: "Fixture Customer" },
          billingAddress: { streetAddress: "123 Fixture Avenue" },
          accountId: "private-fixture-account",
        },
      ],
    };
    const { result, found } = await read(page, json, {
      retailer,
      allowReceipt: true,
    });
    expect(result).toEqual({
      ...found,
      receipt: {
        orderNumber: number,
        currency: "USD",
        totalMinor: 2470,
        lines: [{ title: "Fixture Kettle", quantity: 2, unitMinor: 1235 }],
      },
    });
  });
}

test("identical links still identify one order", async ({ page }) => {
  const { result } = await read(page, order, {
    allowReceipt: true,
    repeated: true,
  });
  expect(result).toMatchObject({ receipt: { totalMinor: 2470 } });
});

test("omits receipt by default", async ({ page }) => {
  const { result, found } = await read(page, order);
  expect(result).toEqual(found);
});

test("refuses an account mismatch", async ({ page }) => {
  const { result } = await read(page, order, {
    allowReceipt: true,
    account: "another-fixture-buyer",
  });
  expect(result).toEqual({ kind: "refused", reason: "identity" });
});

for (const [label, href, found] of [
  [
    "a same-origin order summary",
    "/account/order/summary?order_number=" + orderNumber,
    true,
  ],
  [
    "conflicting order keys",
    "/mye/myebay/orderdetails?orderId=" + orderNumber + "&order_id=OTHER",
    false,
  ],
  ["a return action", "/account/orders/return?orderId=" + orderNumber, false],
  [
    "a foreign link",
    "https://store.example/orders/details?orderId=" + orderNumber,
    false,
  ],
  [
    "an action parameter",
    "/mye/myebay/orderdetails?orderId=" + orderNumber + "&action=delete",
    false,
  ],
] as const) {
  test(
    "order detail proof requires a unique read-only reference · " + label,
    async ({ page }) => {
      const response = await read(page, order, { href });
      expect(response.result).toEqual(
        found ? response.found : { kind: "refused", reason: "unavailable" },
      );
    },
  );
}

test("refuses a misleading action label on an exact order link", async ({
  page,
}) => {
  const { result } = await read(page, order, {
    label: "Buy again",
    allowReceipt: true,
  });
  expect(result).toEqual({ kind: "refused", reason: "unavailable" });
});

test("refuses order proof for duplicated order ID query parameters", async ({
  page,
}) => {
  const { result } = await read(page, order, {
    allowReceipt: true,
    linkQuery: "&orderId=00-00000-00000",
  });
  expect(result).toEqual({ kind: "refused", reason: "unavailable" });
});

const unsupported = {
  "other order": { ...order, orderNumber: "00-00000-00000" },
  "conflicting records": [order, { ...order, price: "22.00" }],
  "postal details": {
    ...order,
    orderedItem: [
      {
        ...item,
        orderedItem: { ...item.orderedItem, name: "Label for PO Box 42" },
      },
    ],
  },
  "conflicting order inside an item list": [
    order,
    { itemListElement: [{ item: { ...order, price: "30.00" } }] },
  ],
  "conflicting order below five levels": [
    order,
    [[[[[{ ...order, price: "30.00" }]]]]],
  ],
  "duplicate records": [order, order],
  "redefined schema context": {
    ...order,
    "@context": { Order: "https://example.test/Order" },
  },
  "duplicate lines": { ...order, price: "49.40", orderedItem: [item, item] },
  "missing quantity": {
    ...order,
    orderedItem: [{ ...item, orderQuantity: undefined }],
  },
  "missing explicit unit price": {
    ...order,
    orderedItem: [{ ...item, priceSpecification: undefined }],
  },
  "unreconciled total": { ...order, price: "24.71" },
  "non-USD price": { ...order, priceCurrency: "CAD" },
  "ambiguous status": { ...order, orderStatus: undefined },
  "line cancellation": {
    ...order,
    orderedItem: [{ ...item, orderItemStatus: "OrderCancelled" }],
  },
  "refund evidence": { ...order, refundAmount: "1.00" },
  "discount evidence": { ...order, discount: "1.00" },
  "injected markup in title": {
    ...order,
    orderedItem: [
      {
        ...item,
        orderedItem: { ...item.orderedItem, name: "</script><b>Fixture</b>" },
      },
    ],
  },
  "private data in title": {
    ...order,
    orderedItem: [
      {
        ...item,
        orderedItem: {
          ...item.orderedItem,
          name: "Fixture buyer@example.test",
        },
      },
    ],
  },
};

for (const [name, json] of Object.entries(unsupported)) {
  test(`omits receipt for ${name}`, async ({ page }) => {
    const { result, found } = await read(page, json, { allowReceipt: true });
    expect(result).toEqual(found);
  });
}

test("stops at an Amazon checkpoint even with an exact order link", async ({
  page,
}) => {
  const { result } = await read(page, order, {
    retailer: "amazon",
    checkpoint: true,
  });
  expect(result).toEqual({
    kind: "refused",
    reason: "challenge",
    accessIssue: "Account checkpoint",
  });
});

test("an order outside the visible Amazon history does not disprove identity", async ({
  page,
}) => {
  const { result } = await read(page, order, {
    retailer: "amazon",
    linkQuery: "0",
  });
  expect(result).toEqual({ kind: "refused", reason: "unavailable" });
});

test("an enrolled index can continue through a visible next link on a known host", async ({
  page,
}) => {
  const { result } = await read(page, order, {
    retailer: "amazon",
    linkQuery: "0",
    enrolledNext: true,
  });
  expect(result).toMatchObject({
    kind: "order",
    orderFound: false,
    nextPageUrl: "https://www.amazon.com/your-orders/orders?page=2",
  });
});

test("a detail route still accepts its single explicit query key", async ({
  page,
}) => {
  const { result, found } = await read(page, order, {
    href: "/orders/details?orderId=" + orderNumber,
  });
  expect(result).toEqual(found);
});

test("reads an order path only with an independently printed matching number", async ({
  page,
}) => {
  const origin = "https://shop.example";
  const url = origin + "/account/purchases";
  const identity = await sha256Hex(
    JSON.stringify([origin, "/people/buyer-82"]),
  );
  const target = {
    kind: "missing_order",
    accountIdentityDigest: identity,
    orderNumber: "PO-8321",
    page: 1,
    history: { origin, key: await sha256Hex(url) },
    vendorAccount: "VACCT-2ABC",
  };
  await page.route("**/*", (route) =>
    route.request().url() === url
      ? route.fulfill({
          contentType: "text/html",
          body: '<nav aria-label="My account" data-account-id="buyer-82"><a rel="me" href="/people/buyer-82">Profile</a></nav><main><div role="heading" aria-level="1">My orders</div><section></section></main>',
        })
      : route.abort(),
  );
  await page.goto(url);
  const observe = async (html: string, orderNumber = target.orderNumber) => {
    await page.locator("main section").evaluate((section, value) => {
      section.innerHTML = value;
    }, html);
    return page.evaluate(
      `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify({ ...target, orderNumber })})`,
    );
  };
  expect(
    await observe(
      '<a href="/orders/cancel-123">Order #cancel-123</a>',
      "cancel-123",
    ),
  ).toMatchObject({ kind: "refused" });
  const other = '<a href="/orders/PO-4444">Order #PO-4444</a>';
  expect(
    await observe(
      other + '<a class="pagination__next" href="?page=2">&rsaquo;</a>',
    ),
  ).toMatchObject({ nextPageUrl: url + "?page=2" });
  const numbered = (controls: string) =>
    other +
    '<nav aria-label="Order pages"><span aria-current="page">1</span>' +
    controls +
    "</nav>";
  expect(
    await observe(numbered('<a href="?page=2">2</a><a href="?page=3">3</a>')),
  ).toMatchObject({
    kind: "order",
    orderFound: false,
    nextPageUrl: url + "?page=2",
  });
  for (const controls of [
    "<button>2</button>",
    '<a href="?page=3">3</a>',
    '<a href="?page=2" aria-label="Cancel order">2</a>',
    '<a href="?page=2">2</a><a href="?page=4">Next</a>',
    '<a href="?page=2" aria-label="Page 3">2</a>',
  ])
    expect(await observe(numbered(controls)), controls).toMatchObject({
      kind: "refused",
      reason: "unavailable",
    });
  const exact = '<a href="/orders/PO-8321">Order #PO-8321</a>';
  for (const incomplete of [
    '<div aria-busy="true">Updating account</div>',
    '<nav><span aria-current="page">2</span></nav>',
    '<nav><span aria-current="page">1</span><span aria-current="page">2</span></nav>',
  ]) {
    expect(await observe(exact + incomplete), incomplete).toMatchObject({
      kind: "refused",
      reason: "unavailable",
    });
  }
  for (const pending of [
    '<button aria-label="Go to next page"></button>',
    '<button title="Next page">…</button>',
    '<nav aria-label="Pagination"><a href="?page=2">2</a></nav>',
    '<nav><span aria-current="page">3</span></nav>',
    '<nav><span aria-current="page">3</span><a href="?page=2">2</a></nav>',
    "<button>Load more orders</button>",
    '<div role="button" aria-label="Next page">›</div>',
    '<button aria-label="Older purchases">More</button>',
    '<a href="?page=2" aria-label="Buy now">Next</a>',
    '<div aria-busy="true">Loading orders</div>',
  ]) {
    expect(await observe(other + pending), pending).toMatchObject({
      kind: "refused",
      reason: "unavailable",
    });
  }
  expect(
    await observe(other + "<button disabled>Next page</button>"),
  ).toMatchObject({ kind: "order", orderFound: false, nextPageUrl: null });
  expect(
    await observe(other + '<a href="?page=2">Load more orders</a>'),
  ).toMatchObject({
    kind: "order",
    orderFound: false,
    nextPageUrl: url + "?page=2",
  });
  for (const invalid of [
    '<a href="/orders/PO-8321">Order #PO-83210</a>',
    '<a href="/orders/PO-8321?orderId=PO-8321">Order #PO-8321</a>',
    '<a href="/orders/PO-8321?orderId=PO-8321">Order details</a>',
    '<a href="/orders/PO-8321" aria-label="Cancel order">Order #PO-8321</a>',
    '<a href="/orders/PO-8321">Details</a>',
    '<a href="/account/remove/orders/PO-8321">Order #PO-8321</a>',
    '<a href="https://other.example/orders/PO-8321">Order #PO-8321</a>',
  ])
    expect(await observe(invalid), invalid).toMatchObject({ kind: "refused" });
  expect(
    await observe('<a href="/account/orders/PO-8321">Order #PO-8321</a>'),
  ).toEqual({ kind: "order", identity, orderFound: true, nextPageUrl: null });
  const readRegion = async (html: string) => {
    await page.locator("#mount").evaluate((el, content) => {
      el.innerHTML = content;
    }, html);
    return page.evaluate(
      `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(target)})`,
    );
  };
  await page.locator("main").evaluate((el) => {
    el.outerHTML = '<div id="mount"></div>';
  });
  const region = `<section role="region"><h2>Order history</h2>${exact}</section>`;
  const siblingPager =
    '<nav aria-label="Pagination"><span aria-current="page">1</span><a href="?page=2">Next</a></nav>';
  const partial = `<section><h2>Order history</h2>${other}</section>`;
  expect(
    await readRegion(`<main>${partial}${siblingPager}${exact}</main>`),
  ).toMatchObject({
    kind: "order",
    orderFound: false,
    nextPageUrl: url + "?page=2",
  });
  expect(
    await readRegion(
      `<main>${region}${siblingPager}<nav inert><span aria-current="page">2</span></nav></main>`,
    ),
  ).toMatchObject({
    kind: "order",
    orderFound: true,
  });
  expect(
    await readRegion(
      `<main>${region}<div aria-busy="true">Updating</div></main>`,
    ),
  ).toMatchObject({ kind: "refused", reason: "unavailable" });
  expect(
    await readRegion("<main><h1>Orders</h1><p>No orders found.</p></main>"),
  ).toMatchObject({ kind: "order", orderFound: false, nextPageUrl: null });
  for (const empty of [
    "<p inert>No orders found</p>",
    '<p style="opacity:0">No orders found</p>',
    "<p>No orders found. Try again later.</p>",
    "<p>No orders found<span hidden>.</span></p>",
  ])
    expect(
      await readRegion(`<main><h1>Orders</h1>${empty}</main>`),
      empty,
    ).toMatchObject({ kind: "refused", reason: "unavailable" });
  for (const filter of [
    '<input role="searchbox" aria-label="Order search" value="kettle">',
    '<button aria-pressed="true">Shipped</button>',
    '<button aria-haspopup="listbox" aria-label="Past 30 days">Period</button>',
    '<div role="status">Showing 1 – 10 of 1,200 orders</div>',
    '<select aria-label="Order period"><option selected>Past 90 days</option></select>',
    '<div role="tab" aria-selected="true">Open orders</div>',
    '<p role="status">Showing 1–10 of 35 orders</p>',
    "<p>Orders placed in the last 3 months</p>",
    '<input type="search" aria-label="Search orders" value="mug">',
  ]) {
    expect(
      await readRegion(`<main>${filter}${partial}</main>`),
      filter,
    ).toMatchObject({ kind: "refused", reason: "unavailable" });
    expect(
      await readRegion(`<main>${filter}${region}</main>`),
      filter,
    ).toMatchObject({ kind: "order", orderFound: true });
    expect(
      await readRegion(`<main>${filter}${partial}${siblingPager}</main>`),
      filter,
    ).toMatchObject({ kind: "order", nextPageUrl: url + "?page=2" });
  }
  for (const complete of [
    "<article><p>Delivered</p><p>2025</p><button>Open</button></article>",
    '<select aria-label="Order period"><option>Past 90 days</option><option selected>All time</option></select>',
    '<div role="tab" aria-selected="false">Open orders</div>',
    '<p role="status">Showing 1–10 of 10 orders</p>',
    '<p role="status">Showing 1–1,200 of 1,200 orders</p>',
    "<p inert>Orders placed in the last 3 months</p>",
    '<input type="search" aria-label="Search orders">',
  ]) {
    expect(
      await readRegion(`<main>${complete}${partial}</main>`),
      complete,
    ).toMatchObject({ kind: "order", orderFound: false, nextPageUrl: null });
  }
  for (const wrapper of ["section", "div", "main"]) {
    expect(
      await readRegion(
        `<${wrapper}><h1>My purchases</h1>${exact}</${wrapper}>`,
      ),
    ).toMatchObject({ kind: "order", orderFound: true });
  }
  expect(
    await readRegion("<main hidden><h1>Orders</h1></main>" + region),
  ).toMatchObject({ kind: "order", orderFound: true });
  for (const ambiguous of [
    region + `<main><h1>Orders</h1>${other}</main>`,
    `<main><h1 style="opacity:0">Orders</h1>${exact}</main>`,
    `<section><h2>Orders</h2></section><section>${exact}</section>`,
    `<aside>${region}</aside>`,
  ])
    expect(await readRegion(ambiguous)).toMatchObject({
      kind: "refused",
      reason: "unavailable",
    });
});
