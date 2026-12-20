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
    period?: string;
    orderDomain?: string | null;
    mainHtml?: string;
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
    : `/mye/myebay/orderdetails?orderId=${number}`;
  const profile = amazon ? "/gp/profile/" : "/usr/";
  const body = `<!doctype html><title>Orders</title>
    ${options.checkpoint ? '<form action="/checkpoint/continue"></form>' : ""}
    <script type="application/ld+json">${JSON.stringify(json).replaceAll("<", "\\u003c")}</script>
    <nav id="${amazon ? "nav-al-your-account" : "gh-ug"}">
      <a href="${profile}${options.account ?? account}">Profile</a>
    </nav>
    <main><h1>${amazon ? "Your Orders" : "Purchase history"}</h1>
      ${options.period ? `<select><option selected>${options.period}</option></select>` : ""}
      ${
        options.mainHtml ??
        `<a href="${options.href ?? detail}${options.linkQuery ?? ""}">${options.label ?? "Order details"}</a>`
      }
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
        ...((options.enrolledNext || options.period) && {
          history: { origin, key: await sha256Hex(url) },
          vendorAccount: "VACCT-2ABC",
        }),
        orderNumber: number,
        page: 1,
      },
    )}, ${options.allowReceipt}, false, undefined, false, null, ${JSON.stringify(options.orderDomain)})`,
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

test("cross-origin eBay VOD links require a paired sibling reference and never project receipts", async ({
  page,
}) => {
  const vodHref = `https://vod.ebay.com/vod/FetchOrderDetails?orderId=${orderNumber}`;
  const paired = (number: string, href = vodHref) =>
    `<section role="region"><div><span>Order number:</span><span>${number}</span></div><a href="${href}">View order details</a></section>`;
  const inspect = (mainHtml: string, orderDomain: string | null = "ebay.com") =>
    read(page, order, { allowReceipt: true, mainHtml, orderDomain });
  const hit = await inspect(paired(orderNumber));
  expect(hit.result).toEqual(hit.found);
  const refusal = { kind: "refused", reason: "unavailable" };
  expect((await inspect(paired(orderNumber), null)).result).toEqual(refusal);
  for (const html of [
    `<a href="${vodHref}">View order details</a>`,
    paired("00-00000-00000"),
    paired(orderNumber, vodHref + "&orderId=00-00000-00000"),
    paired(orderNumber, vodHref + "&orderId=" + orderNumber),
  ])
    expect((await inspect(html)).result, html).toEqual(refusal);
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

test("an enrolled history distinguishes a selected period from all time", async ({
  page,
}) => {
  const options = { retailer: "amazon", linkQuery: "0" } as const;
  expect(
    (await read(page, order, { ...options, period: "Past 3 months" })).result,
  ).toEqual({ kind: "refused", reason: "unavailable" });
  expect(
    (await read(page, order, { ...options, period: "All time" })).result,
  ).toMatchObject({ kind: "order", orderFound: false, nextPageUrl: null });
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
  for (const row of [
    "<table><tr><td>#PO-<span>8321</span></td></tr></table>",
    "<article>Order PO-8321. Details unavailable</article>",
    '<p>PO-8321</p><a href="?page=2">Next</a>',
    '<li>PO-8321 <a href="/details/opaque">View details</a></li>',
  ]) {
    expect(await observe(other + row), row).toEqual({
      kind: "refused",
      reason: "unavailable",
    });
  }
  expect(
    await observe(other + "<p>PO-83210</p><span hidden>PO-8321</span>"),
  ).toMatchObject({ kind: "order", orderFound: false, nextPageUrl: null });
  const numbered = (controls: string) =>
    other +
    '<nav aria-label="Order pages"><span aria-current="page">1</span>' +
    controls +
    "</nav>";
  expect(await observe(other + '<a href="?page=2">Next →</a>')).toMatchObject({
    nextPageUrl: url + "?page=2",
  });
  for (const text of ["Next →", "Older orders →", "Load more ➜"])
    expect(await observe(other + `<button>${text}</button>`)).toMatchObject({
      kind: "refused",
      reason: "unavailable",
    });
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
  for (const href of ["/account/orders/PO-8321", "/details?orderId=PO-8321"]) {
    for (const caption of ["#PO-8321", "Order #PO-8321"]) {
      expect
        .soft(await observe(`<a href="${href}">${caption}</a>`), href + caption)
        .toMatchObject({ kind: "order", orderFound: true });
    }
    for (const caption of ["#PO-9999", "Order #PO-9999"]) {
      expect
        .soft(
          await observe(
            `<a href="${href}" aria-label="View details">${caption}</a>`,
          ),
          href + caption,
        )
        .toMatchObject({ kind: "refused" });
    }
  }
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
    "<p>23 orders placed in past 3 months</p>",
    "<span>Showing 23 orders placed in past 3 months.</span>",
    "<select hidden><option>All time</option></select><div>Past 3 months (23) ▾</div>",
    '<span role="button" aria-haspopup="listbox">2025 (12)</span>',
    '<span>23 orders placed in</span><span role="button" aria-haspopup="listbox">past 3 months</span>',
    '<button aria-haspopup="listbox" aria-label="23 orders placed in past 3 months">Period</button>',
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

// Synthetic navigation exposes a separate account identifier without an English label.
const person = (
  id = "customer-42",
  {
    item = "",
    link = "",
    type = "https://schema.org/Person",
    itemid = "",
  } = {},
) =>
  `<nav aria-label="Compte"><div itemscope itemtype="${type}" itemid="${itemid || "/members/" + id}"${item}><span itemprop="identifier">${id}</span><a rel="me"${link} href="/members/${id}">Profil</a></div></nav>`;
const labelled = (id = "customer-42", attrs = "") =>
  `<nav aria-label="My account" data-account-id="${id}"${attrs}><a rel="me" href="/members/${id}">Profile</a></nav>`;
const orders =
  '<main><h1>Orders</h1><a href="/orders/SO-4567">Order #SO-4567</a></main>';
const accountDigest = (origin: string, id = "customer-42") =>
  sha256Hex(JSON.stringify([origin, "/members/" + id]));

async function accountPage(page: Page, origin: string, markup: string) {
  const url = origin + "/orders";
  await page.route("**/*", (route) =>
    route.request().url() === url
      ? route.fulfill({ contentType: "text/html", body: markup + orders })
      : route.abort(),
  );
  await page.goto(url);
  const target = {
    kind: "missing_order",
    orderNumber: "SO-4567",
    page: 1,
    history: { origin, key: await sha256Hex(url) },
    vendorAccount: "VACCT-2ABC",
  };
  return {
    target,
    show: (html: string) => page.setContent(html + orders),
    read: (value: object) =>
      page.evaluate(
        `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(value)})`,
      ),
  };
}

for (const [scenario, markup] of [
  ["non-English menu", person()],
  [
    "unnamed navigation item",
    '<nav itemscope itemtype="https://schema.org/Person" itemid="/members/customer-42"><span itemprop="identifier">customer-42</span><a rel="me" href="/members/customer-42">プロフィール</a></nav>',
  ],
  [
    "self link as the item",
    '<div role="navigation" data-account-id="customer-42"><a rel="me" itemscope itemtype="http://schema.org/Person" itemid="/members/customer-42" href="/members/customer-42/">Perfil</a></div>',
  ],
  [
    "absolute identifier with trailing slash",
    person(undefined, {
      itemid: "https://atelier.example/members/customer-42/",
      link: ' itemprop="url"',
    }),
  ],
  ["agreeing labelled menu", labelled() + person()],
  [
    "agreeing repeated ID",
    person().replace("<nav ", '<nav data-account-id="customer-42" '),
  ],
  [
    "labelled menu without repeated ID",
    person().replace('aria-label="Compte"', 'aria-label="My account"'),
  ],
  [
    "cross-origin social link",
    person() +
      '<nav><a rel="me" href="https://social.example/@atelier">@</a></nav>',
  ],
  [
    "hidden competing item",
    person() + person("customer-99").replace("<nav ", "<nav hidden "),
  ],
  [
    "competitor inside order content",
    person() + "<article>" + person("customer-99") + "</article>",
  ],
] as const) {
  test(
    "microdata account proof enrolls an unseen store · " + scenario,
    async ({ page }) => {
      const origin = "https://atelier.example";
      const { read, target } = await accountPage(page, origin, markup);
      const identity = await accountDigest(origin);
      expect(await read({ kind: "enroll_order" })).toEqual({
        kind: "profile",
        identity,
      });
      expect(
        await read({ ...target, accountIdentityDigest: identity }),
      ).toMatchObject({ kind: "order", identity, orderFound: true });
      for (const other of [
        await accountDigest("https://other.example"),
        await accountDigest(origin, "customer-99"),
      ])
        expect(await read({ ...target, accountIdentityDigest: other })).toEqual(
          { kind: "refused", reason: "identity" },
        );
    },
  );
}

for (const [scenario, markup] of [
  [
    "shared session path",
    '<nav><div itemscope itemtype="https://schema.org/Person" itemid="/account"><a rel="me" href="/account">Profil</a></div></nav>',
  ],
  ["single-segment self link", person("account").replaceAll("/members/", "/")],
  [
    "single-segment labelled menu",
    labelled("account").replaceAll("/members/", "/"),
  ],
  [
    "identifier borrowed from link",
    person()
      .replace("customer-42</span><a", "<a")
      .replace("Profil</a>", "customer-42</a></span>"),
  ],
  [
    "identifier inside link",
    person()
      .replace(/<span.*?<\/span>/u, "")
      .replace("Profil", '<span itemprop="identifier">customer-42</span>'),
  ],
  ["missing separate account ID", person().replace(/<span.*?<\/span>/u, "")],
  [
    "conflicting account ID",
    person().replace(">customer-42<", ">customer-99<"),
  ],
  ["hidden account ID", person().replace("<span ", "<span hidden ")],
  [
    "duplicate account IDs",
    person().replace(
      "<span ",
      '<span itemprop="identifier">customer-99</span><span ',
    ),
  ],
  ["no rel=me", person().replace(' rel="me"', "")],
  ["no identifier", person().replace(/ itemid="[^"]*"/u, "")],
  ["empty identifier", person(undefined, { itemid: " " })],
  [
    "identifier names another account",
    person(undefined, { itemid: "/members/customer-99" }),
  ],
  [
    "cross-origin identifier",
    person(undefined, {
      itemid: "https://other.example/members/customer-42",
    }),
  ],
  [
    "cross-origin self link",
    person().replace('href="/members/', 'href="https://other.example/members/'),
  ],
  [
    "identifier with query",
    person(undefined, { itemid: "/members/customer-42?session=1" }),
  ],
  [
    "self link with fragment",
    person().replace('customer-42">Profil', 'customer-42#me">Profil'),
  ],
  [
    "self link is the history page",
    person("orders").replaceAll("/members/orders", "/orders"),
  ],
  [
    "organization",
    person(undefined, { type: "https://schema.org/Organization" }),
  ],
  [
    "two item types",
    person(undefined, {
      type: "https://schema.org/Person https://schema.org/Organization",
    }),
  ],
  [
    "foreign vocabulary",
    person(undefined, { type: "https://example.test/Person" }),
  ],
  ["forged seller property", person(undefined, { item: ' itemprop="seller"' })],
  [
    "person nested in an order",
    person()
      .replace(
        "<div ",
        '<div itemscope itemtype="https://schema.org/Order"><div ',
      )
      .replace("</div>", "</div></div>"),
  ],
  [
    "item outside the navigation",
    '<div itemscope itemtype="https://schema.org/Person" itemid="/members/customer-42"><nav><a rel="me" href="/members/customer-42">Profil</a></nav></div>',
  ],
  [
    "self link belongs to a nested item",
    person()
      .replace(
        "<a ",
        '<span itemprop="worksFor" itemscope itemtype="https://schema.org/Person" itemid="/members/customer-42"><a ',
      )
      .replace("</a>", "</a></span>"),
  ],
  [
    "self link declares another property",
    person(undefined, { link: ' itemprop="knows"' }),
  ],
  ["hidden self link", person(undefined, { link: " hidden" })],
  ["transparent self link", person(undefined, { link: ' style="opacity:0"' })],
  ["item in order content", "<article>" + person() + "</article>"],
  ["competing item", person() + person("customer-99")],
  ["competing labelled menu", person() + labelled("customer-99")],
  [
    "disagreeing repeated ID",
    person().replace("<nav ", '<nav data-account-id="customer-99" '),
  ],
  [
    "competing unlabelled self link",
    person() + '<nav><a rel="me" href="/members/customer-99">Profil</a></nav>',
  ],
  [
    "competing self link with query",
    person() +
      '<nav><a rel="me" href="/members/customer-42?as=customer-99">Profil</a></nav>',
  ],
  [
    "unresolved English label",
    person().replace(
      'aria-label="Compte"',
      'aria-label="My account" aria-labelledby="missing"',
    ),
  ],
] as const) {
  test("microdata account proof refuses · " + scenario, async ({ page }) => {
    const origin = "https://atelier.example";
    const { read, target } = await accountPage(page, origin, markup);
    const identity = await accountDigest(origin);
    expect(await read({ kind: "enroll_order" })).toEqual({
      kind: "refused",
      reason: "identity",
    });
    expect(await read({ ...target, accountIdentityDigest: identity })).toEqual({
      kind: "refused",
      reason: "identity",
    });
  });
}

test("an enrolled labelled-menu digest survives a move to microdata", async ({
  page,
}) => {
  const origin = "https://atelier.example";
  const { read, show, target } = await accountPage(page, origin, labelled());
  const enrolled = await read({ kind: "enroll_order" });
  const identity = await accountDigest(origin);
  expect(enrolled).toEqual({ kind: "profile", identity });
  await show(person());
  const saved = { ...target, accountIdentityDigest: identity };
  expect(await read(saved)).toMatchObject({
    kind: "order",
    identity,
    orderFound: true,
  });
  expect(
    await read({ kind: "enroll_order", accountIdentityDigest: identity }),
  ).toEqual({ kind: "profile", identity });
  await show(person("customer-99"));
  expect(await read(saved)).toEqual({ kind: "refused", reason: "identity" });
});

test("microdata keeps the previous store namespace digest", async ({
  page,
}) => {
  const origin = "https://www.ebay.com";
  const previous =
    '<nav id="gh-ug"><a href="/usr/customer-42">Profile</a></nav>';
  const { read, show, target } = await accountPage(
    page,
    origin,
    previous + person(),
  );
  const legacy = await sha256Hex("ebay:customer-42");
  const identity = await accountDigest(origin);
  expect(await read({ kind: "enroll_order" })).toEqual({
    kind: "profile",
    identity,
    previousIdentity: legacy,
  });
  expect(
    await read({ ...target, accountIdentityDigest: legacy }),
  ).toMatchObject({ kind: "order", identity: legacy, orderFound: true });
  for (const markup of [
    previous + person("customer-99"),
    previous.replace("customer-42", "customer-99") + person(),
  ]) {
    await show(markup);
    expect(await read({ kind: "enroll_order" })).toEqual({
      kind: "refused",
      reason: "identity",
    });
    expect(await read({ ...target, accountIdentityDigest: legacy })).toEqual({
      kind: "refused",
      reason: "identity",
    });
  }
});

test("printed order references on sibling hosts prove only a hit in a single nested history", async ({
  page,
}) => {
  const origin = "https://shop.example",
    url = origin + "/orders";
  const identity = await sha256Hex(
    JSON.stringify([origin, "/people/buyer-82"]),
  );
  const target = {
    kind: "missing_order",
    accountIdentityDigest: identity,
    orderNumber,
    page: 1,
    history: { origin, key: await sha256Hex(url) },
    vendorAccount: "VACCT-2ABC",
  };
  await page.route("**/*", (route) =>
    route.request().url() === url
      ? route.fulfill({
          contentType: "text/html",
          body: `<script type="application/ld+json">${JSON.stringify(order).replaceAll("<", "\\u003c")}</script><nav aria-label="My account" data-account-id="buyer-82"><a rel="me" href="/people/buyer-82">Profile</a></nav><main></main>`,
        })
      : route.abort(),
  );
  await page.goto(url);
  const href =
    "https://details.shop.example/show?orderId=" +
    orderNumber +
    "&purchaseOrderId=756743";
  const vodHref =
    "https://vod.shop.example/vod/FetchOrderDetails?orderId=" + orderNumber;
  const field =
    "<div><span>Order number:</span><span>" + orderNumber + "</span></div>";
  const link =
    '<a aria-label="Fixture Kettle" href="' + href + '">View order details</a>';
  const block = '<section role="region">' + field + link + "</section>";
  const history =
    "<h1>Purchases</h1><section><h2>Orders</h2>" + block + "</section>";
  const vodHistory = history.replace(href, vodHref);
  const readBlock = async (
    html: string,
    domain: string | null = "shop.example",
  ) => {
    await page.locator("main").evaluate((main, body) => {
      main.innerHTML = body;
    }, html);
    return page.evaluate(
      `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(target)},true,false,undefined,false,null,${JSON.stringify(domain)})`,
    );
  };
  expect(await readBlock(history)).toEqual({
    kind: "order",
    identity,
    orderFound: true,
    nextPageUrl: null,
  });
  expect(await readBlock(vodHistory)).toEqual({
    kind: "order",
    identity,
    orderFound: true,
    nextPageUrl: null,
  });
  expect(await readBlock(history, null)).toMatchObject({ kind: "refused" });
  for (const invalid of [
    history.replace(block, block + block.replace("756743", "123456")),
    history.replace(field, field + field),
    history.replace(field, field.replace(orderNumber, "PO-9876")),
    history.replace(field, ""),
    history.replace(link, link + link),
    history.replace("details.shop.example", "details.shop.example.invalid"),
    history.replace("https:", "http:"),
    history.replace("show?", "cancel?"),
    history.replace("756743", "756743&redirect=x"),
    history.replace("Fixture Kettle", "Buy again"),
    history.replace("<span>", "<span hidden>"),
    history.replace("<a ", "<a onclick='return false' "),
    history + "<section><h2>Orders</h2></section>",
    history.replace(block, "") + block,
    vodHistory.replace(field, ""),
    vodHistory.replace(field, field.replace(orderNumber, "PO-9876")),
    vodHistory.replace(vodHref, `${vodHref}&orderId=00-00000-00000`),
    vodHistory.replace(vodHref, `${vodHref}&orderId=${orderNumber}`),
  ])
    expect(await readBlock(invalid), invalid).toMatchObject({
      kind: "refused",
    });
});
