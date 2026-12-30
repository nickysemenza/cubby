import { expect, test } from "@playwright/test";

import { compactPageBundle, waitForStableDom } from "../src/compact-bundle.ts";
import {
  badgeText,
  connect,
  launch,
  popupFor,
  quiet,
  visit,
} from "./harness.ts";
import { PNG } from "./mock-cubby.ts";

const SHOP = "https://shop.example";
const limits = {
  text: 12_000,
  recipeHtml: 0,
  jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
};

test("a same-address reload cannot receive the billing pagination click", async () => {
  const harness = await launch("consented");
  const url = SHOP + "/billing";
  let release!: () => void;
  const until = new Promise<void>((resolve) => (release = resolve));
  try {
    await harness.serve(
      url,
      `<main><h1>Billing history</h1>
      <table><tr><th>Date</th><th>Total</th></tr><tr id="charge"><td>January 15</td><td>$40.10</td></tr></table>
      <div><span>Page 1 of 2</span><button onclick="document.body.dataset.pressed = 'yes'; document.querySelector('#charge td').textContent = 'January 16'">Next</button></div></main>`,
    );
    const options = await connect(harness);
    const page = await visit(harness, url);
    harness.mock.setPagesAsked(1);
    harness.mock.held.set("quick-action", { until });
    const result = options.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      return chrome.runtime.sendMessage({
        type: "quick-action",
        tabId: tab!.id,
        action: { action: "fill_charges", url, tables: [], hasNext: false },
      });
    }, url);
    await expect
      .poll(() => harness.mock.callsTo("quick-action").length)
      .toBe(1);
    await page.reload();
    release();
    await result;
    expect(await page.locator("body").getAttribute("data-pressed")).toBeNull();
    expect(harness.mock.callsTo("quick-action").at(-1)?.body).toMatchObject({
      after: { page: 2 },
      stopped: "lost",
    });
  } finally {
    release();
    await harness.cleanup();
  }
});

test("a failed exact lookup cannot turn a receipt photo into a new product", async () => {
  const harness = await launch("consented");
  const url = SHOP + "/orders/SYN-1001";
  const srcUrl = SHOP + "/img/receipt.png";
  try {
    await harness.serve(
      url,
      `<title>Receipt</title><main><h1>Order #SYN-1001</h1><p>Total $40.10</p><img src="${srcUrl}"></main>`,
    );
    await harness.serve(srcUrl, PNG, "image/png");
    await connect(harness);
    const page = await visit(harness, url);
    const save = (pageUrl: string) =>
      harness.worker.evaluate(
        async ({ url, srcUrl, pageUrl }) => {
          const [tab] = await chrome.tabs.query({ url });
          const { onClicked } = chrome.contextMenus as unknown as {
            onClicked: { dispatch(info: object, tab: object): void };
          };
          onClicked.dispatch(
            { menuItemId: "cubby-save-image", srcUrl, pageUrl },
            tab!,
          );
        },
        { url, srcUrl, pageUrl },
      );
    // Let the page's automatic order suggestion finish before testing manual saves.
    await expect.poll(() => badgeText(harness, page)).toBe("+");
    await save(SHOP + "/orders/previous");
    await expect.poll(() => badgeText(harness, page)).toBe("!");
    expect(harness.mock.callsTo("context")).toEqual([]);
    expect(harness.mock.callsTo("media-upload")).toEqual([]);

    harness.mock.held.set("context", { until: Promise.resolve(), fails: 503 });
    await save(url);
    await expect
      .poll(() => harness.mock.callsTo("context").length)
      .toBeGreaterThan(0);
    await expect
      .poll(() =>
        harness.worker.evaluate(async (url) => {
          const [tab] = await chrome.tabs.query({ url });
          const action = chrome.action as typeof chrome.action & {
            getTitle(options: { tabId: number }): Promise<string>;
          };
          return action.getTitle({ tabId: tab!.id! });
        }, url),
      )
      .toContain("Couldn’t check where this media belongs");
    // A title change schedules a second passive order probe on this same page.
    await page.evaluate(() => {
      document.title = "Receipt ready";
    });
    await quiet();
    expect(await badgeText(harness, page)).toBe("!");
    expect(harness.mock.callsTo("clip")).toEqual([]);

    harness.mock.held.delete("context");
    harness.mock.contexts.set(url, {
      purchase: {
        shortcode: "PUR-SYN22",
        title: "Synthetic receipt",
        date: "2026-01-15",
        amount: 40.1,
        stage: "itemized",
        completenessScore: 1,
        openGapCount: 0,
        openGaps: [],
        itemized: true,
        unlinkedItemCount: 0,
        missingCoverCount: 0,
        hasHeldEvidence: false,
        recommendedAction: "view",
      },
    });
    await save(url);
    await expect
      .poll(() => harness.mock.clips)
      .toMatchObject([
        {
          destination: "order",
          intent: "enrich",
          targetPurchaseId: "PUR-SYN22",
          stagedMediaKeys: [expect.any(String)],
        },
      ]);
  } finally {
    await harness.cleanup();
  }
});

test("a crowded evidence row cannot use the next row's image budget", async ({
  page,
}) => {
  await page.route(SHOP + "/**", (route) => {
    if (route.request().resourceType() === "image")
      return route.fulfill({ body: PNG, contentType: "image/png" });
    return route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Receipt</h1><p>Order #SYN-1001</p><table>
      <tr><td>First item $20.00 ${Array.from({ length: 60 }, (_, i) => `<img width="80" height="80" src="/image-${i}.png">`).join("")}</td></tr>
      <tr><td>Second item $10.00 <img width="80" height="80" src="/last.png"></td></tr>
      </table></main>`,
    });
  });
  await page.goto(SHOP + "/orders/SYN-1001");
  const { evidenceDoc } = await page.evaluate(compactPageBundle, limits);
  expect(evidenceDoc?.images.map(({ url }) => url)).toHaveLength(9);
  expect(evidenceDoc?.images.at(-1)?.url).toBe(SHOP + "/last.png");
  expect(
    new Set(evidenceDoc?.blocks.flatMap((block) => block.imageIds ?? [])),
  ).toEqual(new Set(evidenceDoc?.images.map(({ id }) => id)));
});

test("a hidden progressbar cannot stall a ready page", async ({ page }) => {
  await page.setContent(
    `<main><div role="progressbar" hidden></div><p>${"Receipt details. ".repeat(40)}</p></main>`,
  );
  expect(
    (await page.evaluate(compactPageBundle, limits)).readiness?.ready,
  ).toBe(true);
  const wait = { quietMs: 100, maxWaitMs: 800 };
  expect(await page.evaluate(waitForStableDom, wait)).toMatchObject({
    ready: true,
    settled: true,
  });
  await page
    .locator("[role=progressbar]")
    .evaluate((el) => el.removeAttribute("hidden"));
  expect((await page.evaluate(compactPageBundle, limits)).readiness?.busy).toBe(
    true,
  );
  expect(await page.evaluate(waitForStableDom, wait)).toMatchObject({
    ready: false,
    settled: false,
  });
});

for (const pending of [false, true]) {
  test(`an accepted ${pending ? "pending" : "settled"} clip survives a local write failure`, async () => {
    const harness = await launch("consented");
    const url = SHOP + "/orders/SYN-1001";
    try {
      await harness.serve(
        url,
        "<title>Order #SYN-1001</title><h1>Order #SYN-1001</h1><p>Total $40.10</p>",
      );
      const options = await connect(harness);
      await visit(harness, url);
      const runShortcode = "RUN-SYN55" as NonNullable<
        (typeof harness.mock.clipAnswers)[number]["runShortcode"]
      >;
      if (pending)
        harness.mock.clipAnswers.push({
          stage: "captured",
          runShortcode,
          entity: null,
        });

      await harness.worker.evaluate((pending) => {
        const store = pending ? chrome.storage.session : chrome.storage.local;
        const set = store.set.bind(store);
        let failed = false;
        store.set = async (items) => {
          if (
            pending ? "activeRuns" in items && !failed : "activity" in items
          ) {
            failed = true;
            throw new Error("Synthetic storage failure");
          }
          return set(items);
        };
      }, pending);

      const result = await options.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        return chrome.runtime.sendMessage({
          type: "clip",
          tabId: tab!.id,
          destination: "order",
        });
      }, url);
      expect(harness.mock.callsTo("clip")).toHaveLength(1);
      expect(result).toMatchObject({ ok: true });
      if (pending) {
        expect(result).toMatchObject({
          response: { runShortcode, stage: "captured" },
        });
        expect(
          await harness.worker.evaluate(() =>
            chrome.storage.session.get("activeRuns"),
          ),
        ).toMatchObject({ activeRuns: [{ runShortcode }] });
      } else {
        expect(result).toMatchObject({
          bookkeepingWarning: expect.stringContaining("Cubby accepted"),
        });
      }
    } finally {
      await harness.cleanup();
    }
  });
}

test("an opaque order link keeps proof from the strongest label in its row", async ({
  page,
}) => {
  await page.route(SHOP + "/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<title>Orders</title><main><h1>Order history</h1>
        <article><h2>Order #AB-123</h2><p>Delivered</p>
        <a href="/dossier/23">Photo</a>
        <a href="/dossier/23">View order</a>
        </article></main>`,
    }),
  );
  await page.goto(SHOP + "/orders");
  const { orderRows } = await page.evaluate(compactPageBundle, limits);
  expect(orderRows).toEqual([
    { orderId: "AB-123", detailUrl: SHOP + "/dossier/23" },
  ]);
});

test("a refreshed wishlist follows the new default and preserves deliberate choices and drafts", async () => {
  const testInfo = test.info();
  const harness = await launch("consented");
  const url = SHOP + "/products/kettle";
  const context = {
    product: {
      shortcode: "PRD-SYN27" as const,
      name: "Example Kettle",
      purchaseCount: 2,
      lastPurchasedAt: "2026-01-15",
      hasCover: true,
    },
  };
  const first = { shortcode: "LPY-SYN2" as const, name: "Example A" };
  const second = { shortcode: "LPY-SYN3" as const, name: "Example B" };
  try {
    await harness.serve(
      url,
      "<title>Example Kettle</title><main><h1>Example Kettle</h1><button>Add to cart</button></main>",
    );
    harness.mock.contexts.set(url, {
      ...context,
      currentPartyId: first.shortcode,
      wishlistParties: [first, second],
    });
    const options = await connect(harness);
    const page = await visit(harness, url);
    await popupFor(options, page);
    await options.getByText("More ways to save").click();
    const wishlist = options.getByRole("combobox", { name: "Wishlist" });
    const note = options.getByLabel("Note to save with it");
    const save = options.getByRole("button", { name: "Save to wishlist" });
    await expect(wishlist).toHaveValue(first.shortcode);
    await note.fill("Synthetic note");
    await options
      .locator("#more")
      .screenshot({ path: testInfo.outputPath("before-refresh.png") });

    harness.mock.contexts.set(url, {
      ...context,
      currentPartyId: second.shortcode,
      wishlistParties: [first, { ...second, name: "Updated B" }],
    });
    await save.click();
    await expect(wishlist).toHaveValue(second.shortcode);
    await expect(wishlist.locator("option:checked")).toHaveText("Updated B");
    await expect(note).toHaveValue("Synthetic note");
    await options
      .locator("#more")
      .screenshot({ path: testInfo.outputPath("after-refresh.png") });

    await wishlist.selectOption(first.shortcode);
    harness.mock.contexts.set(url, {
      ...context,
      currentPartyId: second.shortcode,
      wishlistParties: [{ ...first, name: "Updated A" }, second],
    });
    await save.click();
    await expect(wishlist.locator("option:checked")).toHaveText("Updated A");
    await expect(wishlist).toHaveValue(first.shortcode);
    await expect(note).toHaveValue("Synthetic note");
    expect(
      harness.mock.callsTo("quick-action").map((call) => call.body),
    ).toMatchObject([
      { ledgerPartyId: first.shortcode },
      { ledgerPartyId: first.shortcode },
    ]);
  } finally {
    await harness.cleanup();
  }
});
