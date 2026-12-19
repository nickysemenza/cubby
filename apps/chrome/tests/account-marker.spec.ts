import { expect, test } from "@playwright/test";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { readEvidenceDocument } from "../src/background-evidence.ts";

const self = '<a rel="me" href="/members/customer-42">My profile</a>';
const nav =
  '<nav data-account-id="customer-42" aria-label="My account">' +
  self +
  "</nav>";
const digest = (origin: string) =>
  sha256Hex(JSON.stringify([origin, "/members/customer-42"]));

test("local inspection distinguishes missing and conflicting accounts without returning profile values", async ({
  page,
}) => {
  const url = "https://studio.example/requests";
  await page.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html", body: "<main>Orders</main>" }),
  );
  await page.goto(url);
  const read = () =>
    page.evaluate(
      `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},{kind:"inspect_order"})`,
    );
  expect(await read()).toEqual({
    kind: "access",
    badge: false,
    accountProof: "missing",
    accountSignals: {
      selfLink: false,
      accountId: false,
      person: false,
      identifier: false,
    },
  });
  await page.setContent(
    '<header><a rel="me" href="/members/private">Profile</a><span hidden data-account-id="private">User</span></header><main>' +
      nav +
      "</main>",
  );
  expect(await read()).toEqual({
    kind: "access",
    badge: false,
    accountProof: "missing",
    accountSignals: {
      selfLink: true,
      accountId: false,
      person: false,
      identifier: false,
    },
  });
  await page.setContent(nav);
  expect(await read()).toEqual({
    kind: "access",
    badge: false,
    accountProof: "origin",
  });
  await page.setContent(nav + nav.replaceAll("customer-42", "customer-43"));
  expect(await read()).toEqual({
    kind: "access",
    badge: false,
    accountProof: "invalid_or_conflicting",
    accountSignals: {
      selfLink: true,
      accountId: true,
      person: false,
      identifier: false,
    },
  });
});

for (const [scenario, markup, valid] of [
  ["signed account", nav, true],
  [
    "profile with trailing slash",
    nav.replace('/customer-42"', '/customer-42/"'),
    true,
  ],
  [
    "conflicting profile nested in an order",
    '<nav aria-label="My account" data-account-id="customer-42"><article>' +
      self +
      "</article></nav>",
    false,
  ],
  ["transparent account", '<div style="opacity:0">' + nav + "</div>", false],
  [
    "transparent account name",
    nav.replace(
      'aria-label="My account">',
      'aria-labelledby="a"><h2 id="a">My <span style="opacity:0">account</span></h2>',
    ),
    false,
  ],
  [
    "unresolved heading on a second identity",
    nav +
      nav
        .replaceAll("customer-42", "customer-97")
        .replace("<nav ", '<nav aria-labelledby="missing" '),
    false,
  ],
  [
    "SVG heading",
    nav.replace(
      'aria-label="My account">',
      'aria-labelledby="menu-label"><svg id="menu-label" width="40" height="30"><text>My account</text></svg>',
    ),
    false,
  ],
  [
    "visible account heading",
    nav.replace(
      'aria-label="My account">',
      'aria-labelledby="menu-label"><h2 id="menu-label">Your account</h2>',
    ),
    true,
  ],
  [
    "hidden account heading",
    nav.replace(
      'aria-label="My account">',
      'aria-labelledby="menu-label"><h2 hidden id="menu-label">My account</h2>',
    ),
    false,
  ],
  [
    "seller heading overrides account label",
    nav
      .replace("aria-label=", 'aria-labelledby="menu-label" aria-label=')
      .replace(self, '<h2 id="menu-label">Seller</h2>' + self),
    false,
  ],
  [
    "ambiguous heading",
    nav.replace(
      'aria-label="My account">',
      'aria-labelledby="menu-label"><h2 id="menu-label">My account</h2><h2 id="menu-label">Seller</h2>',
    ),
    false,
  ],
  [
    "account label inside order",
    nav.replace('aria-label="My account"', 'aria-labelledby="menu-label"') +
      '<article id="menu-label">My account</article>',
    false,
  ],
  [
    "conflicting account header",
    nav +
      nav
        .replace("customer-42", "customer-43")
        .replace(
          'aria-label="My account">',
          'aria-labelledby="menu-label"><h2 id="menu-label">Your account</h2>',
        ),
    false,
  ],
  [
    "conflicting identities",
    nav + nav.replaceAll("customer-42", "customer-46"),
    false,
  ],
  ["untrusted content", "<article>" + nav + "</article>", false],
  ["seller", nav.replace("My account", "Seller"), false],
  [
    "without independent identifier",
    nav.replace('data-account-id="customer-42"', ""),
    false,
  ],
  ["hidden marker", nav.replace("rel=", "hidden rel="), false],
  [
    "redirect",
    nav.replace("/members/", "https://foreign.example/members/"),
    false,
  ],
  [
    "shared settings",
    nav.replace("/members/customer-42", "/account/settings"),
    false,
  ],
  [
    "query token",
    nav.replace("/customer-42", "/customer-42?token=secret"),
    false,
  ],
] as const) {
  test("a store without an adapter · " + scenario, async ({ page }) => {
    const origin = "https://studio.example";
    const url = origin + "/requests";
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          markup +
          '<main><h1>Orders</h1><a href="/docs/summary?order_number=SO-4567">View receipt</a></main>',
      }),
    );
    await page.goto(url);
    const read = (target: object) =>
      page.evaluate(
        `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(target)})`,
      );
    const identity = await digest(origin);
    expect(await read({ kind: "enroll_order" })).toEqual(
      valid
        ? { kind: "profile", identity }
        : { kind: "refused", reason: "identity" },
    );
    if (!valid) return;
    const target = {
      kind: "missing_order",
      orderNumber: "SO-4567",
      accountIdentityDigest: identity,
      page: 1,
    };
    expect(await read(target)).toEqual({
      kind: "order",
      identity,
      orderFound: true,
      nextPageUrl: null,
    });
    expect(
      await read({
        ...target,
        accountIdentityDigest: await digest("https://other.example"),
      }),
    ).toEqual({ kind: "refused", reason: "identity" });
  });
}

for (const origin of ["https://www.amazon.com", "https://www.ebay.com"]) {
  test(
    "origin-bound account proof survives a navigation redesign at " + origin,
    async ({ page }) => {
      const url = origin + "/orders";
      await page.route("**/*", (route) =>
        route.fulfill({
          contentType: "text/html",
          body:
            nav +
            '<main><h1>Orders</h1><a href="/orders/SO-4567">Order #SO-4567</a></main>',
        }),
      );
      await page.goto(url);
      const read = (target: object) =>
        page.evaluate(
          `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(target)})`,
        );
      const identity = await digest(origin);
      expect(await read({ kind: "enroll_order" })).toEqual({
        kind: "profile",
        identity,
      });
      const target = {
        kind: "missing_order",
        orderNumber: "SO-4567",
        page: 1,
        accountIdentityDigest: identity,
        history: { origin, key: await sha256Hex(url) },
        vendorAccount: "VACCT-2ABC",
      };
      expect(await read(target)).toMatchObject({
        kind: "order",
        identity,
        orderFound: true,
      });
      await page.locator("nav").evaluate((el) => {
        el.setAttribute("data-account-id", "customer-43");
        el.querySelector("a")!.href = "/members/customer-43";
      });
      expect(await read(target)).toEqual({
        kind: "refused",
        reason: "identity",
      });
    },
  );
}

test("a matching older marker cannot displace the enrolled origin and path", async ({
  page,
}) => {
  const origin = "https://www.ebay.com";
  const url = origin + "/orders";
  const previous =
    '<nav id="gh-ug"><a href="/usr/customer-42">Profile</a></nav>';
  const orders =
    '<main><h1>Orders</h1><a href="/orders/SO-4567">Order #SO-4567</a></main>';
  await page.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html", body: nav + orders }),
  );
  await page.goto(url);
  const read = (target: object) =>
    page.evaluate(
      `(${readEvidenceDocument.toString()})("${url}",${JSON.stringify(target)})`,
    );
  const identity = await digest(origin);
  const enrollment = { kind: "enroll_order", accountIdentityDigest: identity };
  const target = {
    kind: "missing_order",
    orderNumber: "SO-4567",
    page: 1,
    history: { origin, key: await sha256Hex(url) },
    vendorAccount: "VACCT-2ABC",
    accountIdentityDigest: identity,
  };
  expect(await read({ kind: "enroll_order" })).toEqual({
    kind: "profile",
    identity,
  });
  expect(await read({ ...target, accountIdentityDigest: undefined })).toEqual({
    kind: "refused",
    reason: "identity",
  });
  await page.setContent(previous + nav + orders);
  expect(await read(target)).toMatchObject({
    kind: "order",
    identity,
    orderFound: true,
  });
  expect(await read(enrollment)).toEqual({ kind: "profile", identity });
  const legacy = await sha256Hex("ebay:customer-42");
  expect(
    await read({ ...target, accountIdentityDigest: legacy }),
  ).toMatchObject({ kind: "order", identity: legacy, orderFound: true });
  for (const markup of [
    previous,
    previous + nav.replace("/members/", "/different/"),
    previous + nav.replaceAll("customer-42", "customer-99"),
  ]) {
    await page.setContent(markup + orders);
    expect(await read(target)).toEqual({ kind: "refused", reason: "identity" });
    expect(await read(enrollment)).toEqual({
      kind: "refused",
      reason: "identity",
    });
  }
});

test("an older account grant cannot override a conflicting current profile", async ({
  page,
}) => {
  const url = "https://www.ebay.com/orders";
  const legacy = '<nav id="gh-ug"><a href="/usr/customer-42">Profile</a></nav>';
  await page.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html", body: legacy + nav }),
  );
  await page.goto(url);
  const read = (target: object) =>
    page.evaluate(
      `(${readEvidenceDocument.toString()})("${url}",${JSON.stringify(target)})`,
    );
  const identity = await sha256Hex("ebay:customer-42");
  expect(await read({ kind: "enroll_order" })).toEqual({
    kind: "profile",
    identity: await digest(new URL(url).origin),
    previousIdentity: identity,
  });
  expect(
    await read({ kind: "enroll_order", accountIdentityDigest: identity }),
  ).toEqual({
    kind: "profile",
    identity,
  });
  expect(await read({ kind: "inspect_order" })).toEqual({
    kind: "access",
    badge: false,
    accountProof: "both",
  });
  await page.setContent(legacy);
  expect(await read({ kind: "inspect_order" })).toEqual({
    kind: "access",
    badge: false,
    accountProof: "legacy",
    accountSignals: {
      selfLink: false,
      accountId: false,
      person: false,
      identifier: false,
    },
  });
  for (const marker of [
    nav.replaceAll("customer-42", "customer-99"),
    nav.replace(
      'data-account-id="customer-42"',
      'data-account-id="customer-99"',
    ),
    nav + nav.replaceAll("customer-42", "customer-99"),
  ]) {
    await page.setContent(legacy + marker);
    expect(await read({ kind: "enroll_order" })).toEqual({
      kind: "refused",
      reason: "identity",
    });
    expect(
      await read({
        kind: "missing_order",
        page: 1,
        orderNumber: "SO-4567",
        accountIdentityDigest: identity,
      }),
    ).toEqual({ kind: "refused", reason: "identity" });
  }
});

test("a generic profile cannot resolve conflicting previous identities", async ({
  page,
}) => {
  const url = "https://www.ebay.com/orders";
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body:
        nav +
        '<nav id="gh-ug"><a href="/usr/buyer-a">Profile</a><a href="/usr/buyer-b">Profile</a></nav>',
    }),
  );
  await page.goto(url);
  expect(
    await page.evaluate(
      `(${readEvidenceDocument.toString()})("${url}",{kind:"enroll_order"})`,
    ),
  ).toEqual({ kind: "refused", reason: "identity" });
});

for (const origin of [
  "https://www.amazon.com",
  "https://www.ebay.com",
  "https://studio.example",
]) {
  test(
    "verifies the visible order heading and detail link in the same row at " +
      origin,
    async ({ page }) => {
      const url = origin + "/orders";
      await page.route("**/*", (route) =>
        route.request().url() === url
          ? route.fulfill({
              contentType: "text/html",
              body:
                nav +
                '<main><h1>Purchase history</h1><a href="/orders/PO-300">Order #PO-300</a><section></section></main>',
            })
          : route.abort(),
      );
      await page.goto(url);
      const identity = await digest(origin);
      const target = {
        kind: "missing_order",
        orderNumber: "SO-4567",
        accountIdentityDigest: identity,
        page: 1,
        history: { origin, key: await sha256Hex(url) },
        vendorAccount: "VACCT-2ABC",
      };
      const read = async (markup: string) => {
        await page.locator("section").evaluate((node, html) => {
          node.innerHTML = html;
        }, markup);
        return page.evaluate(
          `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(target)})`,
        );
      };
      const heading = "<h2>Order #SO-4567</h2>";
      const detail = '<a href="/orders/SO-4567">View details</a>';
      for (const row of [
        "<article>" + heading + detail + "</article>",
        '<table><tr><th scope="row">Order #SO-4567</th><td>' +
          detail +
          "</td></tr></table>",
        "<li>" + heading + detail + "</li>",
        '<article><h2>Order Details</h2><a href="/details?orderId=SO-4567">View details</a></article>',
        "<article><h2>Order number: SO-4567</h2>" + detail + "</article>",
        "<article>" +
          heading +
          '<a href="/details?orderId=SO-4567">View details</a><a aria-disabled="true" href="/invoice/SO-4567">Invoice</a></article>',
        "<article>" + heading + detail + detail + "</article>",
      ]) {
        expect(await read(row)).toEqual({
          kind: "order",
          identity,
          orderFound: true,
          nextPageUrl: null,
        });
      }
      for (const row of [
        heading + "</article><article>" + detail,
        '<h2 style="opacity:0">Order #SO-4567</h2>' + detail,
        '<h2>Order #<span style="opacity:0">SO-4567</span></h2>' + detail,
        '<div style="opacity:0">' + heading + "</div>" + detail,
        heading +
          detail +
          '<a href="/orders/SO-4568" title="View order details">↗</a>',
        '<h2>Order number: SO-4567</h2><a href="/orders/%53O-4567">View details</a>',
        heading + "<article>" + detail + "</article>",
        heading +
          detail +
          '<a href="/orders/SO-4568" aria-label="View details">↗</a>',
        heading + detail + '<a href="/orders/SO-4568">Order #SO-4568</a>',
        heading + "<h3>Order #SO-4568</h3>" + detail,
        '<h2 aria-hidden="true">Order #SO-4567</h2>' + detail,
        heading + detail.replace("View details", "Cancel order"),
        heading + detail.replace("/orders/", "/purchases/"),
        heading + detail.replace("SO-4567", "SO-45670"),
        heading + detail.replace("SO-4567", "SO-4567?delete=1"),
        heading +
          detail.replace(
            "View details",
            "View details</a><a href='/orders/SO-4568'>Order details",
          ),
        heading + detail.replace("href=", 'title="Buy again" href='),
        heading +
          detail
            .replace("href=", 'aria-label="View details" href=')
            .replace(">View details", ">Cancel order"),
        heading + '<a href="/orders/details?orderId=SO-4568">View details</a>',
      ]) {
        expect(await read("<article>" + row + "</article>"), row).toMatchObject(
          { kind: "refused", reason: "unavailable" },
        );
      }
    },
  );
}

for (const host of ["www.amazon.com", "www.ebay.com", "atelier.example"]) {
  test(
    "structured order list verifies an exact printed identifier on " + host,
    async ({ page }) => {
      const origin = "https://" + host;
      const url = origin + "/achats";
      await page.route("**/*", (route) =>
        route.fulfill({
          contentType: "text/html",
          body:
            nav +
            '<main itemscope itemtype="https://schema.org/ItemList"><h1>Mes achats</h1></main>',
        }),
      );
      await page.goto(url);
      const identity = await digest(origin);
      const target = {
        kind: "missing_order",
        orderNumber: "SO-4567",
        accountIdentityDigest: identity,
        page: 1,
        history: { origin, key: await sha256Hex(url) },
        vendorAccount: "VACCT-2ABC",
      };
      const row =
        '<div itemprop="itemListElement" itemscope itemtype="https://schema.org/Order"><a itemprop="url" href="/achats/SO-4567"><span itemprop="orderNumber">SO-4567</span></a></div>';
      const read = async (markup: string) => {
        await page.locator("main").evaluate((node, value) => {
          node.innerHTML = value;
        }, markup);
        return page.evaluate(
          `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(target)})`,
        );
      };
      expect(await read(row)).toEqual({
        kind: "order",
        identity,
        orderFound: true,
        nextPageUrl: null,
      });
      for (const bad of [
        row + row,
        row.replace("<a ", "<h2>Order #SO-4568</h2><a "),
        row.replace(
          "</div>",
          '<a href="/achats/SO-4568">View details</a></div>',
        ),
        row.replace("/achats/", "/%63ancel/"),
        row.replace("SO-4567", "SO-45670"),
        row.replace("/achats/", "https://other.example/"),
        row.replace("<span", '<span style="opacity:0"'),
        row.replace("orderNumber", "sku"),
        row.replace("itemListElement", "seller"),
        row.replace("<a ", '<a aria-disabled="true" '),
        row.replace("/achats/", "/cancel/"),
        row.replace("<span", "<span itemscope"),
        row.replace(
          "</div>",
          '<span itemprop="orderNumber">SO-4568</span></div>',
        ),
        "<aside>" + row + "</aside>",
        row + '<div aria-busy="true">...</div>',
      ]) {
        expect(await read(bad), bad).toMatchObject({ kind: "refused" });
      }
    },
  );
}

test("an enrolled shared history cannot confirm another storefront's order", async ({
  page,
}) => {
  const origin = "https://platform.example";
  const history = origin + "/store-a/account/orders";
  const url = history + "/page/2";
  await page.route(url, (route) =>
    route.fulfill({ contentType: "text/html", body: nav }),
  );
  await page.goto(url);
  const target = {
    kind: "missing_order",
    orderNumber: "SO-4567",
    accountIdentityDigest: await digest(origin),
    page: 2,
    history: { origin, key: await sha256Hex(history) },
    vendorAccount: "VACCT-2ABC",
  };
  const read = async (body: string, boundary = history) => {
    await page.setContent(nav + body);
    return page.evaluate(
      `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(target)},false,false,undefined,false,${JSON.stringify(boundary)})`,
    );
  };
  const card = (index: string, id = "SO-4567") =>
    `<main><h1>Orders</h1><article><h2>Order #${id}</h2><a href="${index}/SO-4567">View details</a></article></main>`;
  const refused = { kind: "refused", reason: "unavailable" };
  for (const render of [
    (index: string) =>
      `<main itemscope itemtype="https://schema.org/ItemList"><article itemprop="itemListElement" itemscope itemtype="https://schema.org/Order"><a itemprop="url" href="${index}/SO-4567"><span itemprop="orderNumber">SO-4567</span></a></article></main>`,
    (index: string) =>
      `<main><h1>Orders</h1><a href="${index}/detail?orderId=SO-4567">View order details</a></main>`,
    (index: string) =>
      `<main><h1>Orders</h1><a href="${index}/SO-4567">Order #SO-4567</a></main>`,
    (index: string) =>
      `<main><h1>Orders</h1><a href="${index}/v2?orderId=SO-4567">View order details</a></main>`,
    card,
  ]) {
    expect.soft(await read(render(history))).toMatchObject({
      kind: "order",
      orderFound: true,
    });
    expect(await read(render(history), origin + "/account/orders")).toEqual(
      refused,
    );
    expect(await read(render(origin + "/store-b/account/orders"))).toEqual(
      refused,
    );
  }
  expect(await read(card(history, "SO-1234"))).toEqual(refused);
  expect(await read(card(history + "/archive"))).toEqual(refused);
  expect(
    await read(card(history).replace('SO-4567">', 'SO-4567?orderId=SO-1234">')),
  ).toEqual(refused);
  expect(await read(card(history).replace("<h2>", "<h2 hidden>"))).toEqual(
    refused,
  );
  expect(
    await read(card(history).replace("View details", "Cancel order")),
  ).toEqual(refused);
});

test("an unscoped shared order index cannot enroll or prove a hit or miss", async ({
  page,
}) => {
  const origin = "https://platform.example";
  for (const prefix of [
    "",
    "/en",
    "/en-US",
    "/es-419",
    "/zh_Hant_TW",
    "/my",
    "/us",
  ]) {
    const url = origin + prefix + "/account/orders";
    await page.route(url, (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          nav +
          `<main><h1>Orders</h1><a href="${url}/detail?orderId=SO-4567">View order details</a></main>`,
      }),
    );
    await page.goto(url);
    for (const target of [
      { kind: "enroll_order" },
      ...["SO-4567", "SO-9999"].map((orderNumber) => ({
        kind: "missing_order",
        orderNumber,
        page: 1,
        vendorAccount: "VACCT-2ABC",
      })),
    ]) {
      const request = {
        ...target,
        accountIdentityDigest: await digest(origin),
        history: { origin, key: await sha256Hex(url) },
      };
      expect(
        await page.evaluate(
          `(${readEvidenceDocument.toString()})(${JSON.stringify(url)},${JSON.stringify(request)},false,false,undefined,false,${JSON.stringify(url)})`,
        ),
      ).toEqual({ kind: "refused", reason: "unavailable" });
    }
  }
});
