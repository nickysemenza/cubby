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

for (const [scenario, markup, valid] of [
  ["signed account", nav, true],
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
