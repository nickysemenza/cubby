import { connect, launch } from "./harness.ts";
import type { MockCubby } from "./mock-cubby.ts";
import { expect, test, type Page } from "@playwright/test";
import { compactPageBundle, waitForStableDom } from "../src/compact-bundle.ts";
import { openPanels } from "../src/open-panels.ts";
import { PAGE_VIEW_PARAMS } from "@cubby/schemas/values/safe-page-url";

const PAGE = "https://fixture.test/orders/1";
const ORDER = "https://www.store.example/order/1";

const queueRead = (mock: MockCubby) =>
  mock.commands.push({
    id: crypto.randomUUID(),
    claimToken: crypto.randomUUID(),
    runShortcode: "RUN-AAAA" as MockCubby["commands"][number]["runShortcode"],
    kind: "read",
    url: ORDER,
    expectedHost: "www.store.example",
    sectionHint: null,
    claimExpiresAt: new Date(Date.now() + 90_000).toISOString(),
  });

async function show(page: Page, body: string) {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body }),
  );
  await page.goto(PAGE);
}
const read = (page: Page, mode: "investigation" | "evidence") =>
  page.evaluate(compactPageBundle, {
    text: 5_000,
    recipeHtml: 0,
    mode,
    ...(mode === "investigation" && { viewParams: PAGE_VIEW_PARAMS }),
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });

const open = (page: Page, url = PAGE) =>
  page.evaluate<ReturnType<typeof openPanels>>(
    `(${openPanels.toString()})(${JSON.stringify(url)}, 40)`,
  );

/** Runs `script` when its button is pressed and records the press. */
const button = (label: string, attributes = "", script = "") =>
  `<button type="button" ${attributes} onclick="pressed.push('${label}');${script}">${label}</button>`;
const reveal = (id: string) =>
  `this.setAttribute('aria-expanded','true');document.getElementById('${id}').hidden=false`;

test("folded items open and nothing else is pressed", async ({ page }) => {
  await show(
    page,
    `<script>var pressed=[]</script>
    <header>${button("Show 9 more", 'aria-expanded="false"')}
      <details><summary>Country</summary>Canada</details></header>
    <main><h1>Order SYN-1</h1>
      <details name="package"><summary>Package 1</summary>Glass Kettle $32.00</details>
      <details name="package"><summary>Package 2</summary>Filter Pack $9.00</details>
      ${button("Package 3", 'aria-expanded="false" aria-controls="p3"', reveal("p3"))}
      <section id="p3" hidden>Tea Towel $6.00</section>
      ${button("Tax", 'aria-expanded="false" aria-controls="tax"', reveal("tax"))}
      <section id="tax" hidden>State tax $4.00</section>
      ${button("Show 2 more", "", "document.getElementById('rest').hidden=false")}
      <ul id="rest" hidden><li>Oak Spoon $5.00</li></ul>
      ${[
        "Cancel items",
        "Return items",
        "Buy all items again",
        "Track package",
        "Write a product review",
        "Hide details",
        "Order again",
        "Place order",
        "Pause deliveries",
        "Skip next shipment",
        "Unsubscribe",
        "Tax return",
      ]
        .map((label) => button(label, 'aria-expanded="false"'))
        .join("")}
      ${button("View all")}
      ${button("View all orders")}
      ${button("Sort", 'aria-expanded="false"')}
      <div><div>${button("Order", 'aria-expanded="false"')}</div><p>$7.00</p></div>
      <div><div>${button("Paper Lantern", "disabled")} ${button("Upgrade to express shipping", 'aria-expanded="false"')}</div><p>Qty 1</p><p>$7.00</p></div>
      <div><img alt="Paper Lantern with Brass Hook" width="80" height="80" src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA="><div>${button("Paper Lantern with Brass Hook", 'aria-expanded="false"')}</div><p>Qty 1</p><p>$7.00</p></div>
      <div><img alt="Paper Lantern" width="80" height="80" src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=">${button("Switch to express shipping", 'aria-expanded="false"')}<p>Paper Lantern</p><p>Qty 1</p><p>$7.00</p></div>
      <div><img alt="Package protection" width="80" height="80" src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=">${button("Package protection", 'aria-expanded="false"')}<p>$2.99</p></div>
      ${button("Show products", 'aria-expanded="false" aria-pressed="false"')}
      ${button("Show selected options", 'aria-expanded="false" aria-controls="options"', reveal("options"))}
      <p id="options" hidden>Blue, 12 cm</p>
      ${button("Show items", 'aria-expanded="false" aria-haspopup="menu"')}
      ${button("More actions", 'aria-expanded="false"')}
      ${button("Show details", 'aria-expanded="false" disabled')}
      ${button("Show products", 'aria-expanded="false" style="display:none"')}
      ${button("Order details", 'aria-expanded="false" aria-controls="address"')}
      <section id="address" hidden>Total $56.00 <form><input></form></section>
      <form action="/pay" method="post">${button("Show more details", 'aria-expanded="false"')}</form>
      <div role="dialog">${button("Show 4 more")}</div>
      <nav>${button("Show 5 more")}</nav></main>
    <footer>${button("Show 6 more")}</footer>`,
  );
  expect(await open(page)).toEqual({
    opened: [
      "Package 1",
      "Package 2",
      "Package 3",
      "Tax",
      "Show 2 more",
      "Paper Lantern with Brass Hook",
      "Show selected options",
    ],
    waiting: true,
  });
  expect(await page.evaluate("pressed")).toEqual([
    "Package 3",
    "Tax",
    "Show 2 more",
    "Paper Lantern with Brass Hook",
    "Show selected options",
  ]);
  const { compactText } = await read(page, "investigation");
  for (const shown of [
    "Glass Kettle",
    "Filter Pack",
    "Tea Towel",
    "State tax",
    "Oak Spoon",
  ])
    expect(compactText).toContain(shown);
  expect(await open(page, PAGE + "0")).toEqual({
    opened: [],
    waiting: false,
  });
});

test("a page inside one form keeps its submit buttons unpressed", async ({
  page,
}) => {
  await show(
    page,
    `<script>var pressed=[]</script><form method="post" onsubmit="pressed.push('sent');return false">
      <main><h1>Order SYN-1</h1>
      <button aria-expanded="false">Show details</button>
      <button>Show 3 more</button>
      <input type="submit" role="button" aria-expanded="false" aria-label="Show details" value="Show details">
      ${button("Show items", 'aria-expanded="false"')}</main></form>`,
  );
  expect(await open(page)).toMatchObject({
    opened: ["Show items"],
  });
  expect(await page.evaluate("pressed")).toEqual(["Show items"]);
});

test("Pi reads what a page draws outside its plain text", async ({ page }) => {
  await show(
    page,
    `<style>.in{animation:in 60s linear 60s both}@keyframes in{from{opacity:0}to{opacity:1}}</style>
    <div id="app" aria-hidden="true"><main><h1>Order SYN-1</h1>
      <div id="card"></div>
      <!-- Copper Kettle $99.00 --><p>Kettle <span>$24<sup>99</sup></span></p>
      <section class="in"><a href="/p/towel">Tea Towel</a></section>
      <p style="opacity:0;transition:color 1s">Never shown</p></main></div>
    <div role="dialog" aria-modal="true">Join our list</div>
    <script>document.getElementById("card").attachShadow({mode:"open"}).innerHTML='<p>Oak Spoon</p><a href="/p/spoon">View item</a>'</script>`,
  );
  const seen = await read(page, "investigation");
  expect(seen.compactText).toContain("Oak Spoon");
  expect(seen.compactText).toContain("$24.99");
  expect(seen.compactText).toContain("Tea Towel");
  expect(seen.compactText).not.toMatch(/Never shown|Copper/u);
  expect(seen.links.map(({ href }) => href)).toEqual([
    "https://fixture.test/p/spoon",
    "https://fixture.test/p/towel",
  ]);
  // A page saved without a Run keeps its earlier text.
  const saved = await read(page, "evidence");
  expect(saved.compactText).not.toMatch(/Oak Spoon|\$24\.99|Tea Towel/u);
});

test("tabs show their words together and a long list loads in parts", async ({
  page,
}) => {
  await show(
    page,
    `<style>.off{display:none}</style><script>var pressed=[],more=0</script><main><h1>Order SYN-1</h1>
      <div role="tablist"><button role="tab" aria-selected="true" aria-controls="a">Overview</button>
      <button role="tab" aria-selected="false" aria-controls="b" onclick="pressed.push('tab')">Items (1)</button>
      <button role="tab" aria-selected="false" aria-controls="c">Returns</button></div>
      <div role="tabpanel" id="a">Total $32.00</div>
      <div role="tabpanel" id="b" class="off" aria-hidden="true">Glass Kettle $32.00</div>
      <div role="tabpanel" id="c" hidden>Start a return</div>
      <ul><li>First order</li></ul>
      ${button("Load older orders", "", "if(++more<3)document.querySelector('ul').insertAdjacentHTML('beforeend','<li>Older order '+more+'</li>')")}</main>`,
  );
  const rounds = [];
  for (let round = 0; round < 5; round++)
    rounds.push((await open(page)).opened);
  expect(rounds).toEqual([
    ["Items (1)", "Load older orders"],
    ["Load older orders"],
    ["Load older orders"],
    [],
    [],
  ]);
  expect(await page.evaluate("pressed")).not.toContain("tab");
  const { compactText } = await read(page, "investigation");
  expect(compactText).toContain("Total $32.00");
  expect(compactText).toContain("Glass Kettle $32.00");
  expect(compactText).toContain("Older order 2");
  expect(compactText).not.toContain("Start a return");
});

test("a same-site frame keeps its links, from its own address", async ({
  page,
}) => {
  await page.route("https://fixture.test/frames/receipt", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<p><a href="../p/lamp">Desk Lamp</a> $40.00</p>',
    }),
  );
  await page.route("https://fixture.test/frames/hidden", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<p><a href="/p/chair">Oak Chair</a> $90.00</p>',
    }),
  );
  await page.route(PAGE, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<main><h1>Order SYN-1</h1><iframe src="/frames/receipt" width="600" height="300"></iframe><div inert><h1>Statement</h1><iframe src="/frames/hidden" width="600" height="300"></iframe></div><div id="host" inert></div></main><script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML=\'<iframe src="/frames/hidden" width="600" height="300"></iframe>\'</script>',
    }),
  );
  await page.goto(PAGE);
  await expect(
    page.frameLocator("iframe >> nth=0").getByText("Desk Lamp"),
  ).toBeVisible();
  const seen = await read(page, "investigation");
  expect(seen.compactText).toContain("Desk Lamp $40.00");
  expect(seen.compactText).not.toContain("Oak Chair");
  expect(seen.links).toEqual([
    { href: "https://fixture.test/p/lamp", text: "Desk Lamp" },
  ]);
});

test("a finished page with few words does not use up the wait", async ({
  page,
}) => {
  const wait = async (body: string) => {
    await show(page, body);
    const started = Date.now();
    const result = await page.evaluate(waitForStableDom, {
      quietMs: 100,
      maxWaitMs: 4_000,
      stillMs: 1_000,
    });
    return { ready: result.ready, ms: Date.now() - started };
  };
  const thin = await wait("<main><h1>Not found</h1></main>");
  expect(thin.ready).toBe(false);
  expect(thin.ms).toBeGreaterThanOrEqual(1_000);
  expect(thin.ms).toBeLessThan(2_500);
  expect(
    (await wait("<main><h1>Order</h1><p>Loading…</p></main>")).ms,
  ).toBeGreaterThanOrEqual(4_000);
  const parts = await wait(
    `<main><h1>Order</h1><div id="card"></div></main><script>document.getElementById("card").attachShadow({mode:"open"}).innerHTML='<p>${"Glass Kettle $32.00 ".repeat(8)}</p>'</script>`,
  );
  expect(parts.ready).toBe(true);
  expect(parts.ms).toBeLessThan(1_000);
});

test("a product's own address survives the query parts a store adds", async ({
  page,
}) => {
  const links = [
    "/gp/product/B0KETTLE?ref_=x&brandId=QUJD&fpw=alm",
    "/p/mug?color=blue",
    "/p/mug?color=green&size=m",
    "/p/cup?shade=blue",
    "/p/plate?_finish=matte&ref_=x",
    "/p/bowl?token=abcdef",
    "/frames/natural-oak-poster-frame-18x24",
    "/lens/compact-8x32-roof-prism-binoculars",
    "/session/oak-frame-print-a1b2c3d4e5f6",
    "/account?tab=orders",
    "/orders?year=2025",
    "/orders?status=delivered",
    "/orders?status=delivered&action=archive",
  ];
  await show(
    page,
    `<main><h1>Order SYN-1</h1>${links.map((href, i) => `<p><a href="${href}">Thing ${i}</a></p>`).join("")}</main>`,
  );
  expect((await read(page, "investigation")).links).toEqual([
    { href: "https://fixture.test/gp/product/B0KETTLE", text: "Thing 0" },
    { href: "https://fixture.test/p/mug?color=blue", text: "Thing 1" },
    { href: "https://fixture.test/p/mug?color=green&size=m", text: "Thing 2" },
    ...links
      .slice(6, 8)
      .concat(links.slice(9, 12))
      .map((href, i) => ({
        href: `https://fixture.test${href}`,
        text: `Thing ${[6, 7, 9, 10, 11][i]}`,
      })),
  ]);
});

test("a Run's read opens folded items in Cubby's own tab only", async () => {
  const harness = await launch("consented");
  const { mock, context } = harness;
  const sent: string[] = [];
  context.on("request", (request) => {
    if (request.url().includes("store.example") && request.method() !== "GET")
      sent.push(request.url());
  });
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      ORDER,
      `<title>Order SYN-1</title><main><h1>Order SYN-1</h1><p>${"Order placed and delivered. ".repeat(12)}</p>
      <button type="button" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');setTimeout(()=>{document.getElementById('late').innerHTML='<li>Glass Kettle $32.00</li>'},600)">Show items</button>
      <ul id="late"></ul>
      <button type="button" onclick="fetch('/cancel',{method:'POST'})">Cancel order</button></main>`,
    );
    const member = await context.newPage();
    await member.goto(ORDER);
    queueRead(mock);
    await connect(harness);
    await expect.poll(() => mock.results.length, { timeout: 20_000 }).toBe(1);
    expect(mock.results[0]).toMatchObject({
      outcome: "completed",
      observation: {
        text: expect.stringContaining("Glass Kettle"),
        opened: ["Show items"],
      },
    });
    expect(sent).toEqual([]);
    await expect(member.locator("#late")).toBeEmpty();
  } finally {
    await harness.cleanup();
  }
});

test("nothing more opens once the member has the tab", async () => {
  const harness = await launch("consented");
  const { mock, context } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const next = (label: string, then: string) =>
      `<button type="button" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');document.body.dataset.opened+='${label};';${then}">${label}</button>`;
    await harness.serve(
      ORDER,
      `<title>Order SYN-1</title><body data-opened=""><main><h1>Order SYN-1</h1><p>${"Order placed and delivered. ".repeat(12)}</p>
      ${next("Show items", "setTimeout(()=>{document.getElementById('late').hidden=false},1200)")}
      <div id="late" hidden>${next("Show details", "")}</div></main>`,
    );
    queueRead(mock);
    const opening = context.waitForEvent("page", (page) =>
      page.waitForURL(ORDER).then(() => true),
    );
    await connect(harness);
    const tab = await opening;
    const opened = () => tab.evaluate(() => document.body.dataset.opened);
    await expect
      .poll(opened, { intervals: [50], timeout: 15_000 })
      .toBe("Show items;");
    await tab.bringToFront();
    await expect.poll(() => mock.results.length, { timeout: 20_000 }).toBe(1);
    expect(mock.results[0]).toMatchObject({ errorCode: "tab_closed" });
    expect(await opened()).toBe("Show items;");
  } finally {
    await harness.cleanup();
  }
});

for (const [how, leave] of [
  ["loads", "location.href='/suggestions'"],
  [
    "draws",
    "history.pushState(null,'','/suggestions');document.querySelector('main').textContent='Suggested for you'",
  ],
])
  test(`a page whose button ${how} another page is read unopened`, async () => {
    const harness = await launch("consented");
    const { mock } = harness;
    try {
      mock.setConfig((config) => {
        config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      });
      await harness.serve(
        "https://www.store.example/suggestions",
        `<main><h1>Suggested for you</h1>${"More to love. ".repeat(30)}</main>`,
      );
      await harness.serve(
        ORDER,
        `<title>Order SYN-1</title><main><h1>Order SYN-1</h1><p>${"Order placed and delivered. ".repeat(12)}</p>
        <button type="button" onclick="${leave}">See more</button></main>`,
      );
      queueRead(mock);
      await connect(harness);
      await expect.poll(() => mock.results.length, { timeout: 20_000 }).toBe(1);
      expect(mock.results[0]).toMatchObject({
        outcome: "completed",
        observation: {
          finalUrl: ORDER,
          opened: ["See more"],
          text: expect.stringMatching(/^Order SYN-1\n/u),
        },
      });
    } finally {
      await harness.cleanup();
    }
  });
