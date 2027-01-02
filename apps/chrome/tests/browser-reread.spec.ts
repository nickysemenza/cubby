import { billingLookup } from "@cubby/schemas/testing/capture";
import { BROWSER_COMMAND_MAX_LINKS } from "@cubby/schemas/values/browser-capture";
import {
  connect,
  fireAlarm,
  launch,
  popupFor,
  quiet,
  visit,
  type Harness,
} from "./harness.ts";
import type { MockCubby } from "./mock-cubby.ts";
import { expect, test, type Page } from "@playwright/test";
import {
  compactPageBundle,
  type PageProbe,
  waitForStableDom,
} from "../src/compact-bundle.ts";
import { bundleLimits } from "../src/bundle-limits.ts";
import { safeOrderDetailUrl } from "../src/deny-list.ts";

function queueRead(
  mock: MockCubby,
  url: string,
  expectedHost: string,
  command: Partial<MockCubby["commands"][number]> = {},
) {
  mock.commands.push({
    id: crypto.randomUUID(),
    claimToken: crypto.randomUUID(),
    runShortcode: "RUN-AAAA" as MockCubby["commands"][number]["runShortcode"],
    kind: "read",
    url,
    expectedHost,
    sectionHint: null,
    claimExpiresAt: new Date(Date.now() + 90000).toISOString(),
    ...command,
  });
}

test("the exact Target tab identifies its browser step after the member takes it over", async () => {
  const harness = await launch("consented");
  try {
    const url = "https://www.target.com/account/orders/private-fixture-order";
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      url,
      "<main><h1>Target order</h1><p>" +
        "Example item for this order. ".repeat(20) +
        "</p></main>",
    );
    const command = {
      id: crypto.randomUUID(),
      target: {
        kind: "purchase" as const,
        shortcode: "PUR-AAAA",
        label: "Target purchase",
      },
    };
    queueRead(harness.mock, url, "www.target.com", command);
    harness.mock.runStatuses.set("RUN-AAAA", {
      runShortcode: "RUN-AAAA" as MockCubby["commands"][number]["runShortcode"],
      status: "running",
      stage: null,
      summary: null,
      steps: [],
      pendingIntervention: null,
      runUrl: "/runs/RUN-AAAA",
    });
    const options = await connect(harness);
    await expect.poll(() => harness.mock.results.length).toBe(1);
    expect(harness.mock.results[0]?.outcome).toBe("completed");
    await expect
      .poll(() =>
        harness.worker.evaluate(async () => {
          const { runner } = await chrome.storage.session.get("runner");
          return (runner as { taskId?: string } | undefined)?.taskId;
        }),
      )
      .toBe("between-turns");
    const opened = harness.context
      .pages()
      .find((candidate) => candidate.url() === url);
    expect(opened).toBeDefined();
    await popupFor(options, opened!);
    const trace = options.locator("#browser-work");
    if (process.env.CUBBY_TAB_CAPTURE)
      await options.screenshot({ path: process.env.CUBBY_TAB_CAPTURE });
    await expect(trace).toContainText("Read page");
    await expect(trace).toContainText("You control this tab");
    await expect(trace.getByRole("link", { name: "Open Run" })).toHaveAttribute(
      "href",
      harness.mock.origin + "/runs/RUN-AAAA",
    );
    await expect(
      trace.getByRole("link", { name: "Target purchase" }),
    ).toHaveAttribute("href", harness.mock.origin + "/PUR-AAAA");
    await expect(trace).not.toContainText("private-fixture-order");
    await trace.getByText("Browser step ID").click();
    await expect(trace).toContainText(command.id);
    const metadata = await harness.worker.evaluate(
      async () =>
        Object.entries(await chrome.storage.session.get(null)).find(([key]) =>
          key.startsWith("tabWork:"),
        )?.[1],
    );
    expect(metadata).toMatchObject({ commandId: command.id, run: "RUN-AAAA" });
    expect(JSON.stringify(metadata)).not.toContain("private-fixture-order");
    const other = await visit(harness, url);
    await popupFor(options, other);
    await expect(trace).toBeHidden();
    expect(opened!.isClosed()).toBe(false);
    await opened!.reload();
    await popupFor(options, opened!);
    await expect(trace).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("a hidden, unusable or action link is never offered", async ({ page }) => {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Archives</h1>
      <a title="Delete item" href="/dossier/23">Dossier 23</a>
      <a onclick="return false" href="/dossier/24">Dossier 24</a>
      <a href="/dossier/25"><span style="opacity:0">Dossier 25</span></a>
      <a aria-hidden="true" href="/dossier/27">Private</a>
      <a href="/dossier/28" inert>Inactive</a>
      <a href="/dossier/29">Dossier 29</a></main>`,
    }),
  );
  await page.goto("https://fixture.test/index");
  const { links } = await page.evaluate(compactPageBundle, {
    text: 90,
    recipeHtml: 0,
    mode: "investigation" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(links.map((link) => link.text)).toEqual(["Dossier 29"]);
});

test("short order details are ready while sparse histories and busy pages wait", async ({
  page,
}) => {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Records</h1><p>${"Item description ".repeat(8)}</p></main>`,
    }),
  );
  const readiness = async (path: string) => {
    await page.goto("https://fixture.test/" + path);
    if (path.includes("busy"))
      await page
        .locator("p")
        .evaluate((el) => el.setAttribute("aria-busy", "true"));
    return (
      await page.evaluate(compactPageBundle, {
        text: 500,
        recipeHtml: 0,
        mode: "evidence" as const,
        jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
      })
    ).readiness;
  };
  expect(await readiness("order/details")).toMatchObject({ ready: true });
  expect(await readiness("account/orders/")).toMatchObject({
    ready: false,
    reason: "order_history_hydrating",
  });
  expect(await readiness("orders/busy")).toMatchObject({
    ready: false,
    reason: "busy_indicator",
  });
});

test("only a rendered, settled empty history ends the wait", async ({
  page,
}) => {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<main></main>" }),
  );
  await page.goto("https://fixture.test/account/orders");
  const read = async (html: string) => {
    await page.setContent(html);
    return page.evaluate(compactPageBundle, {
      text: 500,
      recipeHtml: 0,
      mode: "investigation" as const,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  };
  const busy = await read(
    '<main aria-busy="true">No orders yet. ' +
      "Account information ".repeat(36) +
      "</main>",
  );
  expect(busy.readiness).toMatchObject({
    ready: false,
    reason: "busy_indicator",
  });
  const timing = { quietMs: 100, maxWaitMs: 300 };
  expect((await page.evaluate(waitForStableDom, timing)).ready).toBe(false);
  await page.locator("main").evaluate((el) => el.removeAttribute("aria-busy"));
  expect
    .soft(
      await page.evaluate(waitForStableDom, {
        ...timing,
        waitForMutation: true,
        previousSignature: busy.domSignature,
      }),
    )
    .toMatchObject({ mutated: true, ready: true, settled: true });
  expect((await read("<main>No orders yet</main>")).readiness?.ready).toBe(
    true,
  );
  expect((await page.evaluate(waitForStableDom, timing)).ready).toBe(true);
  const sparse = "Account information ".repeat(6);
  for (const html of [
    "<main>Loading... No orders yet</main>",
    "<main hidden>No orders yet</main>",
    '<main style="display:none">No orders yet</main>',
    '<main style="opacity:0">No orders yet</main>',
    `<main>${sparse}<span hidden>No orders yet</span></main>`,
    `<main>${sparse}<script type="text/plain">No orders yet</script></main>`,
  ])
    expect.soft((await read(html)).readiness?.ready, html).toBe(false);
});

test("a rejected tab navigation reports an open failure", async () => {
  const harness = await launch("consented");
  const { mock, worker } = harness;
  const host = "shop.example.com";
  const url = `https://${host}/order/details`;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(url, "<main>Synthetic order</main>");
    await worker.evaluate((destination) => {
      const update = chrome.tabs.update.bind(chrome.tabs);
      Object.defineProperty(chrome.tabs, "update", {
        value: (
          id: number,
          changes: Parameters<typeof chrome.tabs.update>[1],
        ) => {
          if ("url" in changes && changes.url === destination)
            return Promise.reject(
              new Error("Synthetic tab navigation failure"),
            );
          return update(id, changes);
        },
      });
    }, url);
    queueRead(mock, url, host);
    await connect(harness);
    await expect
      .poll(() => mock.results[0])
      .toMatchObject({
        outcome: "failed",
        errorCode: "other",
        errorMessage: "Could not open background tab.",
      });
  } finally {
    await harness.cleanup();
  }
});

test("a Run rereads the loaded document and opens its next pages in the same tab", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  const { mock, context } = harness;
  const url = "https://shop.example.com/history";
  const earlier = "https://shop.example.com/history?page=22";
  const detail = "https://shop.example.com/order/details";
  const other = "https://shop.example.com/order/other";
  const visits: string[] = [];
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await context.route("https://shop.example.com/**", (route) => {
      const path = route.request().url();
      if (!route.request().isNavigationRequest()) return route.abort();
      visits.push(path);
      return route.fulfill({
        contentType: "text/html",
        body: `<title>Fixture</title><main><h1>Orders</h1><p>${"Order line ".repeat(40)}</p>${path === earlier ? '<a href="/order/details">View order details</a>' : '<a href="/history?page=22&amp;utm_source=test">Earlier purchases</a>'}
        <a href="/history?page=23">Submit payment</a>
        <a href="/history?page=24&amp;Page=25">More</a>
        <a href="/history/approve">More purchases</a>
        <a href="/history?page=next">Older</a><script>document.write(sessionStorage.getItem("test") || "Fresh tab"); sessionStorage.setItem("test","Retained tab")</script></main>`,
      });
    });
    const queue = (
      kind: "read" | "reread" | "follow",
      address: string,
      run: string,
    ) =>
      queueRead(mock, address, "shop.example.com", {
        kind,
        runShortcode: run as MockCubby["commands"][number]["runShortcode"],
      });
    function status(run: string, state: "running" | "cancelled") {
      mock.runStatuses.set(run, {
        runShortcode: run as MockCubby["commands"][number]["runShortcode"],
        status: state,
        stage: null,
        summary: null,
        steps: [],
        pendingIntervention: null,
        runUrl: "/runs/" + run,
      });
    }
    status("RUN-AAAA", "running");
    status("RUN-BBBB", "running");
    queue("read", url + "#current", "RUN-AAAA");
    const page = await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const first = mock.results[0];
    if (first?.outcome !== "completed") throw new Error("Missing history");
    expect(first.observation.links.map((link) => link.href)).toEqual([earlier]);
    const runner = async () =>
      harness.worker.evaluate(
        async () =>
          (await chrome.storage.session.get("runner")).runner as
            | { tabId: number; taskId: string }
            | undefined,
      );
    await expect
      .poll(async () => (await runner())?.taskId)
      .toBe("between-turns");
    await expect
      .poll(() => mock.callsTo("runs/RUN-AAAA").length, { timeout: 30000 })
      .toBeGreaterThan(0);
    queue("reread", url, "RUN-AAAA");
    queue("follow", earlier, "RUN-AAAA");
    queue("follow", detail, "RUN-AAAA");
    // Nothing on the open page links to these two.
    queue("follow", other, "RUN-AAAA");
    queue("read", detail, "RUN-AAAA");
    queue("read", detail, "RUN-AAAA");
    queue("reread", detail, "RUN-BBBB");
    // The first command arrived via configuration refresh. Subsequent Pi turns
    // should run before the next one-minute alarm without an explicit wake.
    await expect.poll(() => mock.results.length, { timeout: 40000 }).toBe(8);
    expect(
      mock.results.map((r) =>
        r.outcome === "completed"
          ? r.observation.text.match(/Fresh tab|Retained tab/u)?.[0]
          : [r.errorCode, r.errorMessage, visits],
      ),
    ).toEqual([
      "Fresh tab",
      "Fresh tab",
      "Retained tab",
      "Retained tab",
      "Retained tab",
      "Retained tab",
      "Fresh tab",
      "Fresh tab",
    ]);
    const seen = [url, earlier, detail, other, detail, detail, detail];
    expect(visits).toEqual(seen);
    await expect
      .poll(async () => (await runner())?.taskId)
      .toBe("between-turns");
    const owned = context.pages().find((tab) => tab.url() === detail)!;
    await owned.bringToFront();
    await expect.poll(runner).toBeUndefined();
    await page.bringToFront();
    queue("reread", detail, "RUN-BBBB");
    if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length, { timeout: 12000 }).toBe(9);
    expect(visits).toEqual([...seen, detail]);
    await expect
      .poll(async () => (await runner())?.taskId)
      .toBe("between-turns");
    status("RUN-BBBB", "cancelled");
    await page.evaluate(
      (expectedGrantId) =>
        chrome.runtime.sendMessage({
          type: "run-status",
          runShortcode: "RUN-BBBB",
          expectedGrantId,
        }),
      mock.config.grant.id,
    );
    await expect.poll(runner).toBeUndefined();
    expect(context.pages().filter((tab) => tab.url() === detail)).toEqual([
      owned,
    ]);
    await page.close();
  } finally {
    await harness.cleanup();
  }
});

test("a next page that never shows is not answered with the open one", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  const { mock, context } = harness;
  const list = "https://shop.example.com/orders";
  const empty = "https://shop.example.com/orders/1";
  let ask = () => {};
  const asked = new Promise<void>((resolve) => {
    ask = resolve;
  });
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await context.route("https://shop.example.com/**", async (route) => {
      const url = route.request().url();
      // The open page finishes loading only after the next one was asked for.
      if (url.endsWith("/slow.png")) {
        await asked;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return route.abort();
      }
      if (url === empty) ask();
      return url === empty
        ? route.fulfill({ status: 204 })
        : route.fulfill({
            contentType: "text/html",
            body: `<title>List</title><main><h1>Orders</h1><p>${"Order line ".repeat(40)}</p><a href="/orders/1">View order</a><img src="/slow.png" alt=""></main>`,
          });
    });
    for (const [kind, url] of [
      ["read", list],
      ["follow", empty],
    ] as const)
      queueRead(mock, url, "shop.example.com", { kind });
    await connect(harness);
    await expect.poll(() => mock.results.length, { timeout: 60000 }).toBe(2);
    expect(mock.results).toMatchObject([
      { outcome: "completed" },
      { outcome: "failed", errorCode: "timeout" },
    ]);
  } finally {
    await harness.cleanup();
  }
});

async function stopWorker(harness: Harness, page: Page) {
  const cdp = await harness.context.newCDPSession(page);
  let versionId: string | undefined;
  let stopped = false;
  cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
    for (const v of versions) {
      if (v.scriptURL !== harness.worker.url()) continue;
      if (v.runningStatus === "running") versionId = v.versionId;
      if (v.runningStatus === "stopped") stopped = true;
    }
  });
  await cdp.send("ServiceWorker.enable");
  await expect.poll(() => versionId).toBeTruthy();
  await cdp.send("ServiceWorker.stopWorker", { versionId: versionId! });
  await expect.poll(() => stopped).toBe(true);
  await cdp.detach();
}

for (const scenario of [
  "unchanged",
  "member takeover",
  "same URL reload",
] as const)
  test("worker restart checks ownership · " + scenario, async () => {
    const harness = await launch("consented");
    const { context, mock } = harness;
    const url = "https://shop.example.com/archive";
    let visits = 0;
    try {
      mock.setConfig((config) => {
        config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      });
      await context.route(url, (route) => {
        visits++;
        return route.fulfill({
          contentType: "text/html",
          body: `<title>Archive</title><main>${"Printed line ".repeat(20)}<a href="/orders/2">View order</a></main>`,
        });
      });
      const queue = (kind: "read" | "reread") =>
        queueRead(mock, url, "shop.example.com", { kind });
      queue("read");
      const page = await connect(harness);
      const runner = () =>
        page.evaluate(
          async () =>
            (await chrome.storage.session.get("runner")).runner as
              | { taskId: string; tabId: number; grantId: string }
              | undefined,
        );
      await expect
        .poll(async () => (await runner())?.taskId)
        .toBe("between-turns");
      const saved = await runner();
      expect(JSON.stringify(saved)).not.toMatch(
        /shop\.example|Printed line|orders\/2/u,
      );
      const original = context.pages().find((p) => p.url() === url)!;
      expect(original).toBeDefined();
      await stopWorker(harness, page);
      if (scenario === "same URL reload") await original.reload();
      if (scenario === "member takeover") {
        await original.bringToFront();
        await page.bringToFront();
      }
      queue("reread");
      await page.evaluate(
        (grantId) => chrome.runtime.sendMessage({ type: "check-now", grantId }),
        saved!.grantId,
      );
      await expect.poll(() => mock.results.length).toBe(2);
      expect(mock.results.map((r) => r.outcome)).toEqual([
        "completed",
        "completed",
      ]);
      expect(visits).toBe(
        scenario === "unchanged" ? 1 : scenario === "same URL reload" ? 3 : 2,
      );
      expect(original.isClosed()).toBe(false);
      const current = await runner();
      expect(current?.taskId).toBe("between-turns");
      expect(current?.tabId === saved!.tabId).toBe(scenario === "unchanged");
    } finally {
      await harness.cleanup();
    }
  });

test("a large menu cannot crowd out another landmark or a page continuation", async ({
  page,
}) => {
  const categories = Array.from(
    "abcdefghijklmnopqrst",
    (key) => `<a href="/department/${key}">Category ${key}</a>`,
  ).join("");
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<meta charset="utf-8"><nav>${categories}</nav>
      <header><a href="/livres">Ma bibliothèque</a></header>
      <nav><a href="/archive">Mes commandes</a></nav>
      <main><a rel="next" href="/suite">Suite</a></main>`,
    }),
  );
  await page.goto("https://fixture.test/index");
  const { links } = await page.evaluate(compactPageBundle, {
    text: 900,
    recipeHtml: 0,
    mode: "investigation" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(links?.map((l) => l.text)).toEqual(
    expect.arrayContaining(["Mes commandes", "Suite", "Ma bibliothèque"]),
  );
});

test("a history cut at the end of a line says so", async () => {
  const host = "books.example.com";
  const harness = await launch("consented");
  const { mock } = harness;
  const url = "https://" + host + "/orders";
  const head = "Order history\nOrders placed\n";
  const filler = "x".repeat(24_000 - head.length - 1);
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const page = `<title>Order history</title><main><h1>Order history</h1>
      <p>Orders placed</p><p>${filler}</p>`;
    await harness.serve(url, `${page}</main>`);
    await harness.serve(url + "/older", `${page}<p>SYN-9001</p></main>`);
    queueRead(mock, url, host);
    queueRead(mock, url + "/older", host);
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(2);
    expect(
      mock.results.map((result) =>
        result.outcome === "completed"
          ? [
              result.observation.url,
              result.observation.text === head + filler,
              result.observation.truncated,
            ]
          : result,
      ),
    ).toEqual([
      [url, true, false],
      [url + "/older", true, true],
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("a long history retains printed orders beyond the clip preview limit", async () => {
  const host = "books.example.com";
  const harness = await launch("consented");
  const { mock } = harness;
  const url = "https://" + host + "/orders";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      url,
      `<title>Order history</title><main>
      <h1>Order history</h1><p>Orders placed</p>
      <p>${"Shipping details ".repeat(760)}</p>
      <article>Order #SYN-9001 <a href="/orders/SYN-9001">View order details</a></article>
    </main>`,
    );
    queueRead(mock, url, host);
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing history");
    expect(result.observation.text.indexOf("SYN-9001")).toBeGreaterThan(12000);
    expect(result.observation.truncated).toBe(false);
    const { links, positions, text } = result.observation;
    const last = links.find((link) => link.href === url + "/SYN-9001")!;
    const at = positions?.find(({ ref }) => ref === last.ref)?.offset;
    expect(text.slice(at).trim()).toMatch(/^View order details/u);
  } finally {
    await harness.cleanup();
  }
});

for (const host of ["books.example.com", "www.shop.app"])
  test(
    "a printed order cannot restore a scripted link after navigation checks on " +
      host,
    async () => {
      const harness = await launch("consented");
      const { mock } = harness;
      const url = "https://" + host + "/orders";
      try {
        mock.setConfig((config) => {
          config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
        });
        await harness.serve(
          url,
          `<title>Order history</title><main>
      <h1>Order history</h1><p>Orders placed</p>
      <article>Order #SYN-1001 <a href="/orders/SYN-1001">View order details</a></article>
      <article>Order #SYN-1002 <a href="/orders/SYN-1002" onclick="return false">View order details</a></article>
      <a href="https://tenant.shop.app/orders/OTHER">Other store</a>
      <a href="/orders/SYN-1001/delete">View details</a>
      <a href="/orders/SYN-1001?token=private">View details</a>
    </main>`,
        );
        queueRead(mock, url, host);
        await connect(harness);
        await expect.poll(() => mock.results.length).toBe(1);
        const result = mock.results[0];
        if (result?.outcome !== "completed") throw new Error("Missing history");
        expect(result.observation.links.map((link) => link.href)).toEqual([
          url + "/SYN-1001",
        ]);
        const [first] = result.observation.positions ?? [];
        expect(first?.ref).toBe("l1");
        expect(result.observation.text.slice(first?.offset).trim()).toMatch(
          /^View order details/u,
        );
        expect(result.observation.visibleOrders).toEqual([
          { orderId: "SYN-1001", linkRef: "l1" },
        ]);
      } finally {
        await harness.cleanup();
      }
    },
  );

test("a printed order must agree with the detail link’s explicit order key", async ({
  page,
}) => {
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Order history</h1>
      <article>Order #SYN-1001 <a href="/order-details?orderId=SYN-1002">View order details</a></article>
      <article>Order #SYN-1003 <a href="/details?order_number=SYN-10030">Details</a></article>
      <article>Order #SYN-1004 <a href="/order-details?orderID=SYN-1004&amp;order_id=SYN-1005">View order details</a></article>
      <article>Order #SYN-1009 <a href="/order-details?orderId=SYN-1009&amp;ref_=history&amp;route=extra">View details</a></article>
      <article>Order #SYN-1007 <a href="/details?receipt_id=SYN-1008">Details</a></article>
      <article>Order #SYN-1006 <a href="/order-details?orderId=SYN-1006&amp;ref_=history">View order details</a>
        <a href="/summary/print.html?orderId=SYN-1006">View invoice</a></article>
    </main>`,
    }),
  );
  await page.goto("https://store.example/order-history");
  const read = await page.evaluate(compactPageBundle, {
    mode: "evidence" as const,
    text: 4000,
    recipeHtml: 0,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(read.links.map((link) => link.href)).not.toContain(
    "https://store.example/order-details?orderId=SYN-1009",
  );
  expect(read.orderRows.filter((row) => !row.conflictingDetail)).toEqual([
    {
      orderId: "SYN-1009",
      detailUrl:
        "https://store.example/order-details?orderId=SYN-1009&ref_=history&route=extra",
    },
    {
      orderId: "SYN-1006",
      detailUrl: "https://store.example/order-details?orderId=SYN-1006",
    },
  ]);
});

test("a repeated order must have one unambiguous destination in either direction", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const host = "archive.example.com";
  const url = "https://" + host + "/orders";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const rows = [
      ["SYN-1001", "a1"],
      ["SYN-1002", "b2"],
      ["SYN-1005", "e5"],
      ["SYN-1006", "f6"],
      ["SYN-1003", "c3"],
      ...Array.from({ length: 100 }, (_, i) => [`SYN-${3000 + i}`, "c3"]),
      ["SYN-1001", "d4"],
      ["SYN-1002", "b2"],
      ["SYN-1004", "c3"],
    ];
    await harness.serve(
      url,
      `<title>Order history</title><main><h1>Orders</h1>
      <article>
        <a href="/orders/445566">View order details</a>
        <a href="/orders/778899">View order details</a>
      </article>
      ${rows.map(([id, slug]) => `<article>Order #${id} <a href="/orders/${slug}">View order details</a></article>`).join("")}
      <nav>${'<a href="/menu">Menu</a>'.repeat(2000)}</nav>
      <article>Order #SYN-1005
        <a href="/orders/e5">View order details</a>
        <a href="/orders/f6">View order details</a>
      </article></main>`,
    );
    queueRead(mock, url, host);
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing history");
    const link = result.observation.links.find(
      (item) => item.href === url + "/b2",
    );
    expect(link).toBeDefined();
    expect(result.observation.visibleOrders).toEqual([
      { orderId: "SYN-1002", linkRef: link?.ref },
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("an icon-only account link is named by its address and outranks a crowded page", async ({
  page,
}) => {
  const many = (path: string) =>
    Array.from(
      { length: 60 },
      (_, i) => `<a href="/${path}/item-${i}">Item ${i}</a>`,
    ).join("");
  const icon = (href: string) => `<a href="${href}"><svg></svg></a>`;
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>${many("product")}</main>
      <nav>${"abcdefghijkl".replace(/./gu, '<a href="/shop/$&">Shop $&</a>')}
      ${["/myaccount", "/orders?utm_source=nav", "/wish-list", "/sign-out", "/cart/remove", "/k/AbCdEfGh1234567890AbCdEfGh", "/me@fixture.test", "https://other.test/account"].map(icon).join("")}
      <a href="/orders">Your orders</a><a href="/myaccount?tab=offers">Offers</a>
      <a href="/profile/account"><img alt="Account" src="/i.png" width="24" height="24"></a>
      <a href="/profile/purchases"><img alt="Sign out" src="/i.png" width="24" height="24"></a></nav>`,
    }),
  );
  await page.goto("https://fixture.test/");
  const { links } = await page.evaluate(compactPageBundle, {
    text: 900,
    recipeHtml: 0,
    mode: "investigation" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  const found = links.map((link) => [new URL(link.href).pathname, link.text]);
  expect(found).toEqual(
    expect.arrayContaining([
      ["/myaccount", "myaccount"],
      ["/orders", "Your orders"],
      ["/profile/account", "Account"],
    ]),
  );
  expect(found.filter(([path]) => path === "/orders")).toHaveLength(1);
  expect(JSON.stringify(found)).not.toMatch(
    /sign|remove|AbCd|fixture|other|purchases/iu,
  );
});

test("a crowded unfamiliar storefront keeps history and its next page reachable", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const url = "https://books.example.com/shelf";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const offers = Array.from(
      { length: 55 },
      (_, i) =>
        `<span itemscope itemtype="https://schema.org/Product"><a itemprop="url" href="/rayon/${i}">Book ${i}</a></span>`,
    ).join(" ");
    await harness.serve(
      url,
      `<meta charset="utf-8"><main><h1>Reading room</h1>
      <a href="/products/42">Purchases for 42</a>
      <a href="/dossier/42">Pièces justificatives</a>
      <a href="/books/illustrated-12-volume-field-guide?variant=123">Field guide</a>
      <a href="/books/3-volume-botanical-field-guide">Botanical guide</a>
      <a href="/books/illustrated-123456789-volume-field-guide">Opaque ID</a>
      <a href="/books/illustrated-12-volume-field-guide?token=secret">Private link</a>
      <a href="/mon/AbCdEfGh1234567890AbCdEfGh">Private</a>
      <a href="/mon/retrait" onclick="return false">Retrait</a>
      ${offers}
      <a href="/mon/espace">Mes documents</a>
      <a href="/mon/dossier">Order details</a>
      <a href="/mon/facture">Invoice</a>
      <a href="/mon/remove">Retirer</a>
    </main>
    <nav aria-label="Account"><a href="/archive">Purchase history</a>
      <a href="/shelves/ledger">Mes achats</a>
      <a href="/session/AbCdEfGh1234567890AbCdEfGh">Private session</a>
      <a href="/shelves/edit" aria-label="Edit address">Address book</a>
      <a href="/shelves/returns" role="button">My books</a>
      <a href="/shelves/popover" onclick="return false">Popover</a>
      <a href="/shelves/hidden" style="opacity:0">Hidden</a>
    </nav>
    <nav aria-label="Pages">
      <a href="/shelf/older" rel="next" aria-label="Earlier entries">&rarr;</a>
      <a href="/shelf/older" rel="next">Older purchases</a>
      <a href="/shelf/side-effect" rel="next" aria-label="Submit payment">Next</a>
      <a href="/shelf/inert" rel="next" aria-disabled="true">More</a>
      <a href="/shelf/transfer" rel="next">Send message</a>
      <a href="/shelf/hidden" rel="next" hidden>Next</a>
      <a href="https://elsewhere.example.com/entries" rel="next">Next</a>
      <a href="/shelf?token=secret" rel="next">Next</a>
    </nav>`,
    );
    queueRead(mock, url, "books.example.com");
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed")
      throw new Error("Missing storefront observation");
    const links = result.observation.links;
    expect(
      links
        .filter((link) => link.kind !== "product")
        .map((link) => [link.href, link.label]),
    ).toEqual([
      ["https://books.example.com/products/42", "Purchases for 42"],
      ["https://books.example.com/dossier/42", "Pièces justificatives"],
      [
        "https://books.example.com/books/illustrated-12-volume-field-guide?variant=123",
        "Field guide",
      ],
      [
        "https://books.example.com/books/3-volume-botanical-field-guide",
        "Botanical guide",
      ],
      ["https://books.example.com/mon/espace", "Mes documents"],
      ["https://books.example.com/mon/dossier", "Order details"],
      ["https://books.example.com/mon/facture", "Invoice"],
      ["https://books.example.com/archive", "Purchase history"],
      ["https://books.example.com/shelves/ledger", "Mes achats"],
      ["https://books.example.com/shelf/older", "Earlier entries"],
    ]);
    expect(links.filter((link) => link.kind === "product")).toHaveLength(55);
  } finally {
    await harness.cleanup();
  }
});

for (const busy of [true, false]) {
  test(`a slow decoration cannot turn a ${busy ? "busy" : "static"} shell into finished evidence`, async () => {
    const harness = await launch("consented");
    const url = "https://shop.example.com/catalog";
    try {
      harness.mock.setConfig((config) => {
        config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      });
      // Leave the decoration pending until the investigation closes the tab.
      await harness.context.route(url + "/decoration", () => {});
      await harness.serve(
        url,
        `<main ${busy ? 'aria-busy="true"' : ""}>${"Catalog description ".repeat(20)}</main>
      <img src="/catalog/decoration">
      <script>setTimeout(() => {
        const main = document.querySelector("main");
        main.removeAttribute("aria-busy");
        main.textContent = "Finished listing " + "Details ".repeat(20);
      }, 1100)</script>`,
      );
      queueRead(harness.mock, url, "shop.example.com");
      await connect(harness);
      await expect
        .poll(() => harness.mock.results[0])
        .toMatchObject({
          outcome: "completed",
          observation: { text: expect.stringContaining("Finished listing") },
        });
    } finally {
      await harness.cleanup();
    }
  });
}

for (const { shows, script, text } of [
  {
    shows: "is read once its items come",
    script: `setTimeout(() => document.querySelector("main").insertAdjacentHTML("beforeend", "<ul><li>Glass Kettle Qty 1 $32.00</li></ul>"), 1800)`,
    text: "Glass Kettle",
  },
  { shows: "has no more is read as it is", script: "", text: "Delivered" },
])
  test(`an order page with only a heading that ${shows}`, async () => {
    const harness = await launch("consented");
    const url = "https://shop.example.com/orders/item-details";
    try {
      harness.mock.setConfig((config) => {
        config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      });
      await harness.serve(
        url,
        `<title>Order Details</title><main><p>Your Account > Your Orders > Order Details</p><h1>Synthetic Market delivery</h1><p>Delivered December 15</p></main><script>${script}</script>`,
      );
      queueRead(harness.mock, url, "shop.example.com");
      await connect(harness);
      await expect
        .poll(() => harness.mock.results[0], { timeout: 10_000 })
        .toMatchObject({
          outcome: "completed",
          observation: { text: expect.stringContaining(text) },
        });
    } finally {
      await harness.cleanup();
    }
  });

test("Pi picks up sequential listing reads promptly after each report", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const pickupMs: number[] = [];
    for (let index = 0; index < 5; index++) {
      const url = "https://shop.example.com/listing-" + index;
      await harness.serve(
        url,
        `<main><h1>Listing ${index}</h1><p>${"Catalog description ".repeat(30)}</p></main>`,
      );
      // A grouped read parks until the preceding report wakes the next child.
      // Every claim therefore reports zero siblings pending.
      const ready = Date.now();
      queueRead(mock, url, "shop.example.com", {
        claimExpiresAt: new Date(ready + 90000).toISOString(),
      });
      if (!index) await connect(harness);
      await expect
        .poll(() => mock.commands.length, { intervals: [25] })
        .toBe(0);
      if (index) pickupMs.push(Date.now() - ready);
      await expect
        .poll(() => mock.results.length, { intervals: [25] })
        .toBe(index + 1);
      expect(mock.results[index]).toMatchObject({
        outcome: "completed",
        captureMs: {
          load: expect.any(Number),
          settle: expect.any(Number),
          read: expect.any(Number),
          images: 0,
        },
      });
    }
    // Allow one delayed pickup on loaded runners.
    expect(
      pickupMs.filter((ms) => ms < 1500).length,
      JSON.stringify(pickupMs),
    ).toBeGreaterThanOrEqual(3);
  } finally {
    await harness.cleanup();
  }
});

test("identical visible links keep the correct position after navigation reorders landmarks", async ({
  page,
}) => {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>
    <article><h2>Record Alpha</h2><span data-private data-sensitive>marked</span> Paid   🟦 <a href="/docs/81"><span style="opacity:0">Hidden</span><span>View</span> details</a></article>
    <article><h2>Record Beta</h2><a onclick="return false" href="/invalid">View details</a> <a href="/docs/92" style="display:inline-flex"><span>View</span><span>details</span></a></article>
    <nav><a href="/index">Index</a></nav></main>`,
    }),
  );
  await page.goto("https://fixture.test/library");
  const read = (text: number) =>
    page.evaluate(compactPageBundle, {
      text,
      recipeHtml: 0,
      mode: "investigation" as const,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  const full = await read(500);
  expect(full.compactText).toContain("marked");
  const offsets = (bundle: typeof full) =>
    bundle.links
      .filter((link) => link.text === "View details")
      .map((link) => [
        new URL(link.href).pathname,
        bundle.positions?.find(
          (point) =>
            "link" in point && point.link === bundle.links.indexOf(link),
        )?.offset,
      ]);
  const first = full.compactText.indexOf("View details");
  const last = full.compactText.lastIndexOf("View details");
  expect(last).toBeGreaterThan(first);
  expect(offsets(full)).toEqual([
    ["/docs/81", first - 1],
    ["/docs/92", last - 1],
  ]);
  expect(offsets(await read(last + 2))).toEqual([
    ["/docs/81", first - 1],
    ["/docs/92", last - 1],
  ]);
});

/** A store's billing page as it prints one: a dozen months of one plan. */
const BILLING_HEADER = [
  "Date",
  "Description",
  "Charge Amount",
  "Status",
  "Payment Method",
  "Reason",
  "Credits Used",
  "Invoice Details",
];
const BILLING_ROWS = [
  ...["Jun", "May", "Apr", "Mar", "Feb", "Jan"].map(
    (month) => `${month} 4, 2026`,
  ),
  ...["Dec", "Nov", "Oct", "Sep", "Aug", "Jul"].map(
    (month) => `${month} 4, 2025`,
  ),
].map((date) => [
  date,
  "Kiln AI Pro Plan",
  "$12.00 USD",
  "Paid",
  "AMEX 4242 (4/2030)",
  "Subscription",
  "$0 USD",
  "Download Invoice",
]);
const INVOICE = '<a href="/billing/invoices/1">Download Invoice</a>';
const BILLING_TEXT = `<h1>Billing history</h1>
  <p>Credits are used before your card is charged. Prices do not include tax.</p>
  <p>Select Download Invoice to save a copy of an invoice.</p>
  <p>Did you buy your subscription in another store? Manage it there.</p>`;
const htmlTable = `<table><thead><tr>${BILLING_HEADER.map((text) => `<th>${text}</th>`).join("")}</tr></thead>
  <tbody>${BILLING_ROWS.map((row) => `<tr>${row.map((text) => `<td>${text === "Download Invoice" ? INVOICE : text}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
const ariaTable = (role: string) => {
  const rowOf = (cells: string[], cell: string) =>
    `<div role="row">${cells
      .map((text) =>
        text === "Download Invoice"
          ? `<div role="${cell}">${INVOICE}</div>`
          : `<div role="${cell}"><span>${text}</span></div>`,
      )
      .join("")}</div>`;
  return `<div role="${role}"><div role="rowgroup">${rowOf(BILLING_HEADER, "columnheader")}</div>
    <div role="rowgroup">${BILLING_ROWS.map((row) => rowOf(row, role === "grid" ? "gridcell" : "cell")).join("")}<div role="row" hidden><div role="cell">Hidden</div></div></div></div>`;
};
const BILLING_TABLE = {
  rows: [BILLING_HEADER, ...BILLING_ROWS],
};

test("tables made of ARIA roles are read behind the page's own tables", async ({
  page,
}) => {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>${ariaTable("table")}${ariaTable("grid")}
        <table role="grid"><tr role="row"><td role="gridcell">Native</td></tr></table></main>`,
    }),
  );
  await page.goto("https://fixture.test/billing");
  const { tables } = await page.evaluate(compactPageBundle, {
    text: 5_000,
    recipeHtml: 0,
    mode: "evidence" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(tables).toEqual([
    { rows: [["Native"]] },
    BILLING_TABLE,
    BILLING_TABLE,
  ]);
});

for (const [name, title, table] of [
  ["HTML", "Billing", htmlTable],
  ["ARIA", "Account activity", ariaTable("table")],
] as const)
  test(`a billing page of ${name} rows gets one button, which sends them even when the popup closes`, async () => {
    const harness = await launch("consented");
    const { mock } = harness;
    const { url } = billingLookup;
    const charges = {
      title: "2 charges here need details",
      detail: "Open this store’s billing history to fill them in.",
      button: "Fill in from this page",
    };
    try {
      await harness.serve(
        url,
        `<title>${title}</title><main>${BILLING_TEXT}${table}</main>`,
      );
      mock.contexts.set(url, { charges });
      const options = await connect(harness);
      const tab = await visit(harness, url);
      await popupFor(options, tab);
      await expect(options.locator("#answer-title")).toHaveText(charges.title);
      await expect(options.locator("#answer")).toContainText(charges.detail);
      expect(mock.callsTo("context").at(-1)!.body).toEqual({
        ...billingLookup,
        title,
      });

      const button = options.getByRole("button", { name: charges.button });
      await button.click();
      // The Run is under way. Nothing says saved before it completes.
      await expect(options.locator("#answer-title")).toHaveText(
        "Cubby is working on this",
      );
      await expect(options.locator("#answer")).toContainText(
        "Reading 2 charges.",
      );
      await expect(options.locator("#answer")).not.toContainText(/saved/iu);
      const [runShortcode, status] = [...mock.runStatuses][0]!;
      mock.runStatuses.set(runShortcode, {
        ...status,
        status: "completed",
        summary: "Named 2 charges.",
      });
      await expect(options.locator("#answer-note")).toContainText(
        "Named 2 charges.",
      );
      const sent = {
        action: "fill_charges",
        url,
        tables: [BILLING_TABLE],
        hasNext: false,
      };
      const presses = () =>
        mock.callsTo("quick-action").map((call) => call.body);
      expect(presses()).toEqual([sent]);

      await popupFor(options, tab);
      await button.click();
      await options.close();
      await expect.poll(presses).toEqual([sent, sent]);
    } finally {
      await harness.cleanup();
    }
  });

/** A billing history whose buttons turn its three pages in place. */
const pagedHistory = (
  onNext = "",
) => `<title>Billing</title><main>${BILLING_TEXT}
  <table><thead><tr>${BILLING_HEADER.map((text) => `<th>${text}</th>`).join("")}</tr></thead><tbody></tbody></table>
  <div><div><button id="previous">Previous</button></div><span>Page <b></b></span><div><button id="next"><svg aria-hidden="true"></svg>Next</button></div></div></main>
  <button style="position:fixed;right:0;bottom:0" aria-label="Open chat">Chat</button>
  <script>
    let at = 1;
    window.presses = 0;
    const [previous, next, body] = ["#previous", "#next", "tbody"].map((one) => document.querySelector(one));
    const show = () => {
      body.innerHTML = "<tr>" + ["Page " + at, "Kiln AI Pro Plan", "$12.00 USD", "Paid"].map((text) => "<td>" + text + "</td>").join("") + "</tr>";
      document.querySelector("b").textContent = at;
      previous.disabled = at === 1;
      next.disabled = at === 3;
    };
    next.onclick = () => {
      window.presses++;
      body.innerHTML = "<tr><td colspan=8>Loading</td></tr>";
      setTimeout(() => { at++; show(); ${onNext} }, 400);
    };
    show();
  </script>`;

/** The same, but the table leaves for a spinner and no button works. */
const slowHistory = (loaded: string) =>
  pagedHistory("spinner.replaceWith(table);")
    .replace(
      'body.innerHTML = "<tr><td colspan=8>Loading</td></tr>";',
      "previous.disabled = next.disabled = true; table.replaceWith(spinner);",
    )
    .replace(
      "window.presses = 0;",
      `window.presses = 0;
    const table = document.querySelector("table");
    const spinner = document.createElement("div");`,
    )
    .replace(", 400);", loaded);

for (const [name, html, asks, sent, presses, stopped] of [
  [
    "reads on where the buttons and the page number share one bar",
    pagedHistory()
      .replace('<div><button id="previous">', '<button id="previous">')
      .replace("Previous</button></div>", "Previous</button>")
      .replace('<div><button id="next">', '<button id="next">')
      .replace("Next</button></div>", "Next</button>"),
    9,
    [1, 2, 3],
    2,
  ],
  [
    "reads on while Cubby asks and a page follows",
    pagedHistory(),
    9,
    [1, 2, 3],
    2,
  ],
  ["stops when Cubby asks no more", pagedHistory(), 1, [1, 2], 1],
  [
    "waits for a page that takes 6 seconds",
    slowHistory(", 6_000);"),
    1,
    [1, 2],
    1,
  ],
  [
    "waits while the old rows stay and the button is off",
    pagedHistory()
      .replace(
        'body.innerHTML = "<tr><td colspan=8>Loading</td></tr>";',
        "next.disabled = true;",
      )
      .replace(", 400);", ", 6_000);"),
    1,
    [1, 2],
    1,
  ],
  [
    "says so when the next page never loads",
    slowHistory(", 600_000);"),
    9,
    [1],
    1,
    "no_rows",
  ],
  [
    "sends nothing once the address changed",
    pagedHistory('history.pushState({}, "", "?elsewhere=1")'),
    9,
    [1],
    1,
    "address",
  ],
  [
    "sends nothing when no other rows come",
    pagedHistory("at--; show()"),
    9,
    [1],
    1,
    "same_rows",
  ],
  [
    "presses nothing in a form",
    pagedHistory()
      .replace("<div><div>", "<form><div>")
      .replace("</div></div></main>", "</div></form></main>"),
    9,
    [1],
    0,
  ],
  [
    "presses nothing where two buttons fit",
    pagedHistory().replace(
      "</main>",
      "<div><button>Previous</button><button>Next</button></div></main>",
    ),
    9,
    [1],
    0,
  ],
  [
    "presses nothing beside other words",
    pagedHistory().replace("<span>Page", "<span>Cancel plan"),
    9,
    [1],
    0,
  ],
  [
    "follows no link",
    pagedHistory()
      .replace('<button id="next">', '<a href="/elsewhere"><button id="next">')
      .replace("Next</button>", "Next</button></a>"),
    9,
    [1],
    0,
  ],
] as const)
  test(`one press on a billing history ${name}`, async () => {
    const harness = await launch("consented");
    const { mock } = harness;
    const url = "https://account.store.example/billing";
    const button = "Fill in from this page";
    try {
      await harness.serve(url, html);
      mock.contexts.set(url, {
        charges: { title: "2 charges here need details", detail: "", button },
      });
      mock.setPagesAsked(asks);
      const options = await connect(harness);
      const tab = await visit(harness, url);
      await popupFor(options, tab);
      await options.getByRole("button", { name: button }).click();
      if (sent.length > 1)
        await expect(options.locator("#progress")).toContainText(
          "Reading page 2",
        );
      await expect(options.locator("#answer")).toContainText(
        stopped ? `Stopped: ${stopped}.` : "Reading 2 charges.",
        { timeout: 25_000 },
      );
      expect(mock.runStatuses.size).toBe(1);
      await expect(options.locator("#progress")).toBeHidden();
      // Every request has the exact fixture rows of all pages so far and known cursors.
      const pageTable = (page: number) => ({
        rows: [
          BILLING_HEADER,
          [`Page ${page}`, "Kiln AI Pro Plan", "$12.00 USD", "Paid"],
        ],
      });
      const expectedCalls = [
        ...sent.map((_, at) => ({
          action: "fill_charges",
          url,
          tables: sent.slice(0, at + 1).map(pageTable),
          ...(at ? { after: { page: at + 1 } } : {}),
          hasNext: at < 2 && (presses > 0 || sent.length > 1),
        })),
        ...(stopped
          ? [
              {
                action: "fill_charges",
                url,
                tables: sent.map(pageTable),
                after: { page: 2 },
                hasNext: true,
                stopped,
              },
            ]
          : []),
      ];
      expect(mock.callsTo("quick-action").map((call) => call.body)).toEqual(
        expectedCalls,
      );
      expect(await tab.evaluate("window.presses")).toBe(presses);
    } finally {
      await harness.cleanup();
    }
  });

test("a commanded read follows its store to another host of the approved domain only", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const start = "https://www.store.example/billing";
  const visits = [
    [
      "https://account.store.example/billing",
      "store.example",
      ariaTable("table"),
    ],
    ["https://account.store.example/plans", "store.example", htmlTable],
    ["https://account.store.example/billing", undefined, htmlTable],
    ["https://notstore.example/billing", "store.example", htmlTable],
  ] as const;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    for (const [index, [landing, storeDomain, table]] of visits.entries()) {
      await harness.serve(
        landing,
        `<title>Billing</title><main>${BILLING_TEXT}${table}</main>`,
      );
      await harness.serve(
        `${start}/${index}`,
        `<script>location.replace(${JSON.stringify(landing)})</script>`,
      );
      queueRead(mock, `${start}/${index}`, "www.store.example", {
        ...(storeDomain && { storeDomain }),
      });
      if (!index) await connect(harness);
      await expect
        .poll(() => mock.results.length, { timeout: 20_000 })
        .toBe(index + 1);
    }
    expect(mock.results).toMatchObject([
      ...["billing", "plans"].map((path) => ({
        outcome: "completed",
        observation: {
          kind: "page",
          finalUrl: `https://account.store.example/${path}`,
          tables: [BILLING_TABLE],
        },
      })),
      { outcome: "failed", errorCode: "host_changed" },
      { outcome: "failed", errorCode: "host_changed" },
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("a commanded read pairs sibling order details while refusing untrusted and unscoped siblings", async () => {
  const harness = await launch("consented");
  const { context, mock } = harness;
  const host = "www.store.example";
  const url = `https://${host}/history`;
  const firstDetail =
    "https://orders.store.example/ord/show?orderId=SYN-1001&purchaseOrderId=123-456";
  const secondDetail =
    "https://orders.store.example/ord/show?orderId=SYN-1002&purchaseOrderId=789-012";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      url,
      `<title>Order history</title><main>
      <h1>Order history</h1><p>Orders placed</p>
      <article>Order #SYN-1001 <a href="${firstDetail.replace("&", "&amp;")}">View order details</a></article>
      <article>Order #SYN-1002 <a href="${secondDetail.replace("&", "&amp;")}">View order details</a></article>
      <article>Order #SYN-1003 <a href="https://orders.other.example/ord/show?orderId=SYN-1003&amp;purchaseOrderId=345-678">View order details</a></article>
      <article>Order #SYN-1004 <a href="https://orders.store.example/ord/show?orderId=SYN-9999&amp;purchaseOrderId=456-789">View order details</a></article>
      <article>Order #SYN-1005 <a href="https://orders.store.example/ord/show?orderId=SYN-1005&amp;purchaseOrderId=567-890" onclick="return false">View order details</a></article>
      <article>Order #SYN-1006 <a href="https://orders.store.example/ord/show?orderId=SYN-1006&amp;purchaseOrderId=678-901&amp;token=private">View order details</a></article>
      <article>Order #SYN-1007 <a href="https://orders.store.example/ord/show?orderId=SYN-1007&amp;orderId=SYN-1008">View order details</a></article>
      <a href="https://orders.store.example/orders">All orders</a>
    </main>`,
    );
    queueRead(mock, url, host);
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing history");
    expect(result.observation.links.map((link) => link.href)).toEqual([
      firstDetail,
      secondDetail,
    ]);
    expect(result.observation.visibleOrders).toEqual([
      { orderId: "SYN-1001", linkRef: "l1" },
      { orderId: "SYN-1002", linkRef: "l2" },
    ]);

    const tab = await context.newPage();
    await tab.goto(url);
    const unscoped = await tab.evaluate(compactPageBundle, {
      text: 4000,
      recipeHtml: 0,
      mode: "evidence" as const,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
    expect(unscoped.links).toEqual([]);
    expect(unscoped.orderRows).toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("initial settling waits for hydration without scanning the whole body on every mutation", async ({
  page,
}) => {
  await page.setContent('<main><div aria-busy="true">Loading</div></main>');
  await page.evaluate(() => {
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "innerText",
    )!;
    let reads = 0;
    Object.defineProperty(document.body, "innerText", {
      get() {
        reads++;
        return descriptor.get!.call(this);
      },
    });
    Object.defineProperty(window, "bodyReads", { get: () => reads });
  });
  const settled = page.evaluate(waitForStableDom, {
    quietMs: 120,
    maxWaitMs: 3000,
  });
  await page.evaluate(async () => {
    const main = document.querySelector("main div")!;
    for (let i = 0; i < 20; i++) {
      main.textContent = "Synthetic order details ".repeat(i + 1);
      await Promise.resolve();
    }
    main.removeAttribute("aria-busy");
  });
  expect(await settled).toMatchObject({ ready: true, settled: true });
  expect(await page.evaluate(() => Reflect.get(window, "bodyReads"))).toBe(0);
});

test("a cosmetic change cannot end a reread before receipt hydration", async ({
  page,
}) => {
  await page.setContent("<main>" + "Synthetic details ".repeat(10) + "</main>");
  await page.evaluate(() => {
    const main = document.querySelector("main")!;
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "innerText",
    )!;
    let reads = 0;
    Object.defineProperty(main, "innerText", {
      get() {
        if (++reads === 1) {
          queueMicrotask(() => {
            main.className = "painted";
            let count = 0;
            const hydrate = () => {
              main.textContent = "Receipt details ".repeat(++count);
              if (count < 30) queueMicrotask(hydrate);
            };
            setTimeout(hydrate, 350);
          });
        }
        return descriptor.get!.call(main);
      },
    });
    Object.defineProperty(window, "primaryReads", { get: () => reads });
  });
  const result = await page.evaluate(waitForStableDom, {
    quietMs: 120,
    maxWaitMs: 2500,
    waitForMutation: true,
  });
  expect(result).toMatchObject({
    settled: true,
    ready: true,
    mutated: true,
    primaryChars: "Receipt details ".repeat(30).trim().length,
  });
  expect(
    await page.evaluate(() => Reflect.get(window, "primaryReads")),
  ).toBeLessThan(6);
});

test("repeated identical attributes do not delay a ready page or fake hydration", async ({
  page,
}) => {
  await page.setContent(
    '<main class="ready">' + "Synthetic details ".repeat(10) + "</main>",
  );
  await page.evaluate(() => {
    const main = document.querySelector("main")!;
    setInterval(() => main.setAttribute("class", "ready"), 20);
  });
  const options = { quietMs: 120, maxWaitMs: 900 };
  expect(await page.evaluate(waitForStableDom, options)).toMatchObject({
    settled: true,
    ready: true,
    mutated: false,
  });
  expect(
    await page.evaluate(waitForStableDom, {
      ...options,
      waitForMutation: true,
    }),
  ).toMatchObject({
    settled: false,
    ready: true,
    mutated: false,
  });
});

test("animated page chrome does not delay a ready page or fake hydration", async ({
  page,
}) => {
  await page.setContent(
    "<header>Banner</header><nav>Navigation</nav><main>" +
      "Synthetic details ".repeat(10) +
      "</main><footer>Footer</footer>",
  );
  await page.evaluate(() => {
    const banners = document.querySelectorAll<HTMLElement>("nav,header,footer");
    setInterval(() => {
      for (const banner of banners)
        banner.style.opacity = banner.classList.toggle("active") ? "1" : "0.9";
    }, 20);
  });
  const options = { quietMs: 120, maxWaitMs: 1200 };
  expect(await page.evaluate(waitForStableDom, options)).toMatchObject({
    settled: true,
    ready: true,
    mutated: false,
  });
  expect(
    await page.evaluate(waitForStableDom, {
      ...options,
      waitForMutation: true,
    }),
  ).toMatchObject({
    settled: false,
    ready: true,
    mutated: false,
  });
  await page.evaluate(() => {
    const main = document.querySelector("main")!;
    main.setAttribute("aria-busy", "true");
    setTimeout(() => {
      main.textContent = "Synthetic order details ".repeat(10);
      main.removeAttribute("aria-busy");
    }, 250);
  });
  const result = await page.evaluate(waitForStableDom, options);
  expect(result).toMatchObject({ settled: true, ready: true });
  expect(result.primaryChars).toBeGreaterThanOrEqual(200);
});

test("a repainting carousel cannot hide late receipt hydration or block settling", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.setContent(
    "<style>.pending { display:none }</style><main><div>Promo</div>" +
      "Synthetic details ".repeat(10) +
      '<section class="pending"><img alt="Cup"></section></main>',
  );
  await page.evaluate(() => {
    const carousel = document.querySelector("div")!;
    const row = document.querySelector("section")!;
    setInterval(() => {
      carousel.style.transform = carousel.classList.toggle("active")
        ? "translateX(4px)"
        : "none";
    }, 20);
    setTimeout(() => row.classList.add("entering"), 40);
    setTimeout(() => row.classList.remove("pending"), 160);
    setTimeout(() => row.append("Cup quantity 3"), 300);
  });
  const settled = page.evaluate(waitForStableDom, {
    quietMs: 200,
    maxWaitMs: 1200,
  });
  await page.clock.runFor(1250);
  expect(await settled).toMatchObject({
    ready: true,
    settled: true,
    primaryChars: (await page.locator("main").innerText())
      .replace(/\s+/gu, " ")
      .trim().length,
  });
});

for (const change of [
  "header clock",
  "anchor href",
  "image src",
  "busy cycle",
  "retry link",
] as const) {
  test(`a late ${change} change respects the rendered quiet interval`, async ({
    page,
  }) => {
    await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
    await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
    await page.setContent(
      `<header>Clock</header><main>${"Synthetic details ".repeat(10)}<a href="#start">Order</a><img width="80" height="80" alt="Cup"></main>`,
    );
    await page.evaluate((change) => {
      const main = document.querySelector("main")!;
      if (change === "header clock") {
        const clock = document.querySelector("header")!;
        setInterval(() => {
          clock.textContent = String(Date.now());
        }, 25);
        return;
      }
      if (change === "retry link") {
        setTimeout(() => {
          document.links[0]!.href = "#details";
        }, 100);
        return;
      }
      // The initial change must keep the read open past 200 ms.
      setTimeout(() => {
        if (change === "anchor href") document.links[0]!.href = "#details";
        else if (change === "busy cycle") {
          main.ariaBusy = "true";
          setTimeout(() => {
            main.ariaBusy = "false";
          }, 50);
        } else
          document.images[0]!.src =
            "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E";
      }, 100);
      setTimeout(() => main.append("Cup quantity 3"), 270);
    }, change);
    const settled = page.evaluate(waitForStableDom, {
      waitForMutation: change === "retry link",
      quietMs: 200,
      maxWaitMs: 1200,
    });
    await page.clock.runFor(1250);
    expect(await settled).toMatchObject({
      mutated: change === "retry link",
      ready: true,
      settled: true,
      primaryChars: (await page.locator("main").innerText())
        .replace(/\s+/gu, " ")
        .trim().length,
    });
  });
}

test("homepage discovery can use stable links without claiming a changing feed settled", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
  await page.route("https://store.example/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<nav><a href="/orders">Orders</a></nav><main></main>',
    }),
  );
  await page.goto("https://store.example/");
  await page.evaluate(() => {
    const main = document.querySelector("main")!;
    const tick = () => {
      main.textContent = "New arrivals ".repeat(12) + Date.now();
    };
    tick();
    setInterval(tick, 25);
  });
  for (const mode of ["ordinary", "hidden", "changing", "discovery"]) {
    await page.evaluate((mode) => {
      const link = document.links[0]!;
      link.hidden = mode === "hidden";
      if (mode === "changing")
        setTimeout(() => {
          link.href = "/purchases";
        }, 100);
      // A late spinner distinguishes a complete first interval from a timeout.
      setTimeout(() => {
        document.querySelector("main")!.ariaBusy = "true";
      }, 250);
      document.querySelector("main")!.ariaBusy = "false";
    }, mode);
    const pending = page.evaluate(waitForStableDom, {
      navigationOnly: mode !== "ordinary",
      quietMs: 200,
      maxWaitMs: 600,
    });
    await page.clock.runFor(650);
    expect(await pending, mode).toMatchObject({
      ready: mode === "discovery",
      settled: false,
    });
  }
});

test("a labelled overlay pairs the order link with visible text only", async ({
  page,
}) => {
  await page.route("https://www.store.example/history", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><article><h2 id="product">Synthetic kettle</h2>
      <p>Order number: SYN-1001</p>
      <a style="display:block;height:30px" aria-labelledby="product" href="https://order.store.example/ord/show?orderId=SYN-1001&amp;purchaseOrderId=123-456"></a></article>
      <article><h2 hidden id="private">Secret</h2>
      <p>Order number: SYN-1002</p>
      <a style="display:block;height:30px" aria-labelledby="private" href="https://order.store.example/ord/show?orderId=SYN-1002"></a></article>
      <article><p id="action">Cancel order</p><p>Order number: SYN-1003</p>
      <a style="display:block;height:30px" aria-labelledby="action" href="https://order.store.example/ord/show?orderId=SYN-1003"></a></article></main>`,
    }),
  );
  await page.goto("https://www.store.example/history");
  const bundle = await page.evaluate(compactPageBundle, {
    text: 4000,
    recipeHtml: 0,
    mode: "investigation" as const,
    orderLinkDomain: "store.example",
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(bundle.links.map((link) => link.text)).toEqual(["Synthetic kettle"]);
});

test("a crowded authorized history keeps all 25 paired sibling details alongside menu and pagination", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const host = "www.store.example";
  const url = `https://${host}/history`;
  const menuHrefs = Array.from(
    "abcdefghij",
    (key) => `https://${host}/department/${key}`,
  );
  const pageHrefs = Array.from(
    { length: 10 },
    (_, i) => `https://${host}/history?page=${i + 2}`,
  );
  const orders = Array.from({ length: 25 }, (_, i) => {
    const orderId = `SYN-${1001 + i}`;
    const purchaseOrderId = `${200 + i}-${500 + i}`;
    return {
      orderId,
      href: `https://orders.store.example/ord/show?orderId=${orderId}&purchaseOrderId=${purchaseOrderId}`,
    };
  });
  const unrelatedLinks = Array.from(
    { length: 15 },
    (_, i) => `<a href="/catalog/item-${i + 1}">Featured item ${i + 1}</a>`,
  ).join("");
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      "https://" + host + "/photo.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"/>',
      "image/svg+xml",
    );
    await harness.serve(
      "https://" + host + "/spacer.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
      "image/svg+xml",
    );
    await harness.serve(
      url,
      `<title>Order history</title>
      <nav aria-label="Departments">${menuHrefs
        .map(
          (href, i) =>
            `<a href="${new URL(href).pathname}">Category ${i + 1}</a>`,
        )
        .join("")}</nav>
      <main>
        <h1>Order history</h1>
        <p>Orders placed</p>
        <section aria-label="Featured">${unrelatedLinks}</section>
        <a href="/items/hidden" aria-hidden="true" tabindex="-1"><img alt="Hidden" width="120" height="120" src="/photo.svg"></a>
        <a href="/items/hidden" hidden>Hidden</a>
        <a href="/items/action" onclick="return false"><img alt="Action" width="120" height="120" src="/photo.svg">Action</a>
        ${orders
          .map(
            ({ orderId, href }, index) =>
              `<article>Order #${orderId} <a href="${href.replace("&", "&amp;")}">View order details</a>
              <a href="/items/${index}" aria-hidden="true" tabindex="-1"><img alt="Kettle ${index}" width="120" height="120" src="${index < 3 ? "/photo.svg" : index % 2 ? "/spacer.svg" : ""}"></a>
              <a href="/items/${index}">Kettle ${index}</a></article>`,
          )
          .join("")}
      </main>
      <nav aria-label="Pages">${pageHrefs
        .map(
          (href, i) =>
            `<a href="${new URL(href).pathname}${new URL(href).search}"${i === 0 ? ' rel="next"' : ""}>Page ${i + 2}</a>`,
        )
        .join("")}</nav>`,
    );
    queueRead(mock, url, host);
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing history");
    const links = result.observation.links;
    const hrefs = links.map((link) => link.href);
    const refByHref = new Map(links.map((link) => [link.href, link.ref]));

    // The visible listing title is still useful when its thumbnail fails.
    expect(
      result.observation.images.some((img) => img.src.endsWith("/spacer.svg")),
    ).toBe(false);
    expect(hrefs.filter((href) => href.includes("/items/"))).toEqual(
      orders.map((_, i) => "https://" + host + "/items/" + i),
    );
    expect(hrefs).toEqual(
      expect.arrayContaining(orders.map((order) => order.href)),
    );
    expect(result.observation.visibleOrders).toEqual(
      orders.map(({ orderId, href }) => ({
        orderId,
        linkRef: refByHref.get(href),
      })),
    );
    expect(
      hrefs.filter((href) => menuHrefs.includes(href)).length,
    ).toBeGreaterThan(0);
    expect(hrefs).toContain(pageHrefs[0]);
  } finally {
    await harness.cleanup();
  }
});

test("unmatched sibling links are rejected without pairing", async ({
  page,
}) => {
  await page.route("https://www.store.example/history", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>
    <article>Order #SYN-1001 <a href="https://order.store.example/show?id=SYN-1001">Details</a></article>
    <article>Order #SYN-1002 <a href="https://order.store.example/show?orderId=SYN-1003">Details</a></article>
    <article>Order #SYN-1003 <a href="https://order.store.example/show?orderId=SYN-1003">Track parcel</a></article>
    <p>Order #SYN-1004</p><a href="https://order.store.example/show?orderId=SYN-1004">Details</a>
    </main>`,
    }),
  );
  await page.goto("https://www.store.example/history");
  const ordinary = await page.evaluate(compactPageBundle, {
    text: 4000,
    recipeHtml: 0,
    mode: "evidence" as const,
    orderLinkDomain: "store.example",
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(ordinary.links).toEqual([]);
  expect(ordinary.orderRows).toEqual([]);
});

test("deep order cards require one visible printed number before the list boundary", async ({
  page,
}) => {
  const link = (id: string) =>
    `<a href="https://orders.store.example/ord/show?orderId=${id}&amp;purchaseOrderId=123-456">Details</a>`;
  const nested = (id: string) =>
    "<div>".repeat(14) + link(id) + "</div>".repeat(14);
  await page.route("https://www.store.example/history", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>
   <article><p>Order number: SYN-1001</p>${nested("SYN-1001")}</article>
   <article><p>Order number: SYN-1002</p><p>Order number: SYN-1003</p>${nested("SYN-1002")}</article>
   <article><p aria-hidden="true">Order number: SYN-1004</p>${nested("SYN-1004")}</article>
   <article><p>Order number: SYN-1005</p>${nested("SYN-1006")}</article>
   <p>Order number: SYN-1007</p>${nested("SYN-1007")}
  </main>`,
    }),
  );
  await page.goto("https://www.store.example/history");
  const result = await page.evaluate(compactPageBundle, {
    text: 4000,
    recipeHtml: 0,
    mode: "investigation" as const,
    orderLinkDomain: "store.example",
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  const expectedDetailUrl =
    "https://orders.store.example/ord/show?orderId=SYN-1001&purchaseOrderId=123-456";
  expect(result.orderRows).toEqual([
    { orderId: "SYN-1001", detailUrl: expectedDetailUrl },
  ]);
  expect(result.links.map((link) => link.href)).toEqual([expectedDetailUrl]);
});

test("order card spacing distinguishes layout cells from inline number fragments", async ({
  page,
}) => {
  const card = (display: string, id: string) =>
    `<article><div style="display:${display}"><span>Total $12.34</span><span>Order number: SYN-<b>${id}</b></span></div><a href="https://orders.store.example/ord/show?orderId=SYN-${id}">Details</a></article>`;
  await page.route("https://www.store.example/history", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>${card("flex", "1011")}${card("grid", "1012")}${card("inline", "1013")}</main>`,
    }),
  );
  await page.goto("https://www.store.example/history");
  const limits = {
    text: 4000,
    recipeHtml: 0,
    mode: "evidence" as const,
    orderLinkDomain: "store.example",
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  };
  const result = await page.evaluate(compactPageBundle, limits);
  const pi = await page.evaluate(compactPageBundle, {
    ...limits,
    mode: "investigation" as const,
  });
  expect(result.lines.length).toBeGreaterThan(0);
  expect(pi.lines).toEqual([]);
  expect(pi.orderRows).toEqual(result.orderRows);
  expect(pi.compactText).toEqual(result.compactText);
  expect(result.orderRows.map((row) => row.orderId)).toEqual([
    "SYN-1011",
    "SYN-1012",
  ]);
});

test("order cards respect block labels and diagnose unpaired numbers without exposing them", async ({
  page,
}) => {
  const link = (id: string, extra = "") =>
    `<a href="https://orders.store.example/ord/show?orderId=${id}${extra}">Details</a>`;
  await page.route("https://www.store.example/orders", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>
      <article><span>Total $12.34</span><span style="display:block">Order number: SYN-<b>1014</b></span>${link("SYN-1014")}</article>
      <article><span style="display:inline-block">Total $12.34</span><span>Order number: SYN-1015</span>${link("SYN-1015")}</article>
      <article><span>Total $12.34</span><span>Order number: SYN-1016</span>${link("SYN-1016")}</article>
      <article><span><b>$12.34</b></span><span style="display:block"><strong>Order number:</strong> SYN-1021</span>${link("SYN-1021")}</article>
      <article><b>$12.34</b><br><span>Order number: SYN-1022</span>${link("SYN-1022")}</article>
      <article><b>$12.34</b><span style="margin-left:12px">Order number: SYN-1023</span>${link("SYN-1023")}</article>
      <article><b>Re</b><span>Order number: SYN-1024</span>${link("SYN-1024")}</article>
      <article>Order number: SYN-1024</article>
      <article>SYN-1017 ${link("SYN-1017")}</article>
      <article>${link("SYN-1018", "&amp;purchaseOrderId=SYN-1019")}</article>
      <article>Order number: SYN-1016</article>
      <article>Order number: SYN-1017</article>
      <article>Order number: SYN-1019</article>
      <article>Delivered #SYN-1020 ${link("SYN-1020")}</article>
      <article>Order number: SYN-1020</article>
      </main>`,
    }),
  );
  await page.goto("https://www.store.example/orders");
  const ordinary = await page.evaluate(compactPageBundle, {
    text: 4000,
    recipeHtml: 0,
    mode: "evidence" as const,
    orderLinkDomain: "store.example",
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(ordinary.orderRows.map((row) => row.orderId)).toEqual([
    "SYN-1014",
    "SYN-1015",
    "SYN-1021",
    "SYN-1022",
    "SYN-1023",
  ]);
});

// Drive only the status, continuation and follow-up timers. Navigation
// timeouts and Chrome alarms still run on the real clock.
async function installWorkerTimers(harness: Harness) {
  type Clock = typeof globalThis & {
    runTimer: (delay: number, fire: boolean) => number;
  };
  await harness.worker.evaluate(() => {
    const schedule = globalThis.setTimeout.bind(globalThis);
    const cancel = globalThis.clearTimeout.bind(globalThis);
    const timers = new Map<number, { delay: number; fire: () => void }>();
    let nextId = -1;
    globalThis.setTimeout = ((
      handler: TimerHandler,
      delay = 0,
      ...args: unknown[]
    ) => {
      if (
        typeof handler !== "function" ||
        ![20_000, 2_500, 350].includes(delay)
      )
        return schedule(handler, delay, ...args);
      const id = nextId--;
      timers.set(id, { delay, fire: () => handler(...args) });
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: number) => {
      if (!timers.delete(Number(id))) cancel(id);
    }) as typeof clearTimeout;
    (globalThis as Clock).runTimer = (delay, fire) => {
      const due = [...timers].filter(([, timer]) => timer.delay === delay);
      if (fire)
        for (const [id, timer] of due) {
          timers.delete(id);
          timer.fire();
        }
      return due.length;
    };
  });
  const timers = (delay: number, fire: boolean) =>
    harness.worker.evaluate(
      ({ delay, fire }) => (globalThis as Clock).runTimer(delay, fire),
      { delay, fire },
    );
  return {
    count: (delay: number) => timers(delay, false),
    flush: (delay: number) => timers(delay, true),
    advance: (ms: number) =>
      harness.worker.evaluate((delta) => {
        const now = Date.now;
        Date.now = () => now() + delta;
      }, ms),
  };
}

async function setupRetainedRunWithExpiredBurst(harness: Harness, url: string) {
  const { mock, context } = harness;
  const timers = await installWorkerTimers(harness);
  const visits: string[] = [];
  mock.setConfig((config) => {
    config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
  });
  await context.route("https://shop.example.com/**", (route) => {
    if (!route.request().isNavigationRequest()) return route.abort();
    visits.push(route.request().url());
    return route.fulfill({
      contentType: "text/html",
      body: `<title>Fixture</title><main><h1>Orders</h1><p>${"Order line ".repeat(40)}</p><script>document.write(sessionStorage.getItem("test") || "Fresh tab"); sessionStorage.setItem("test","Retained tab")</script></main>`,
    });
  });
  const queue = (
    kind: "read" | "reread" | "follow",
    address: string,
    run: string,
  ) =>
    queueRead(mock, address, "shop.example.com", {
      kind,
      runShortcode: run as MockCubby["commands"][number]["runShortcode"],
    });
  const setRunStatus = (
    run: string,
    stage: string | null,
    steps: Array<{
      id: string;
      kind: string;
      url: string;
      title: string | null;
      status: string;
    }> = [],
  ) => {
    mock.runStatuses.set(run, {
      runShortcode: run as MockCubby["commands"][number]["runShortcode"],
      status: "running",
      stage,
      summary: null,
      steps,
      pendingIntervention: null,
      runUrl: "/runs/" + run,
    });
  };
  const runner = () =>
    harness.worker.evaluate(
      async () =>
        (await chrome.storage.session.get("runner")).runner as
          | { tabId: number; taskId: string }
          | undefined,
    );
  const waitForRunnerLock = () =>
    harness.worker.evaluate(() =>
      navigator.locks.request("cubby-runner", async () => {}),
    );

  setRunStatus("RUN-AAAA", "analyzing");
  queue("read", url, "RUN-AAAA");
  const page = await connect(harness);
  await expect.poll(() => mock.results.length).toBe(1);
  await expect.poll(async () => (await runner())?.taskId).toBe("between-turns");
  await expect.poll(() => timers.count(20_000)).toBe(1);
  await expect.poll(() => timers.count(2_500)).toBe(1);
  await expect.poll(() => timers.count(350)).toBe(1);

  // Prevent TASKS_ALARM from firing during the regression test.
  await harness.worker.evaluate(
    (when) => chrome.alarms.create("cubby-tasks", { when, periodInMinutes: 1 }),
    Date.now() + 3_600_000,
  );

  // Drain the one-shot 350ms follow-up, then advance past the 30s burst window.
  const pollsBeforeFollowUp = mock.callsTo("commands/next").length;
  expect(await timers.flush(350)).toBe(1);
  await expect
    .poll(() => mock.callsTo("commands/next").length)
    .toBe(pollsBeforeFollowUp + 1);
  await waitForRunnerLock();

  const pollsBeforeExpire = mock.callsTo("commands/next").length;
  await timers.advance(31_000);
  expect(await timers.flush(2_500)).toBe(1);
  await expect
    .poll(() => mock.callsTo("commands/next").length)
    .toBe(pollsBeforeExpire + 1);
  await waitForRunnerLock();
  expect(await timers.count(2_500)).toBe(0);

  return {
    page,
    timers,
    visits,
    queue,
    setRunStatus,
    runner,
    waitForRunnerLock,
  };
}

test("idle Run check resumes commands-only continuation after the 30s burst expires", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const url = "https://shop.example.com/history";
  try {
    const { page, timers, visits, queue, setRunStatus, runner } =
      await setupRetainedRunWithExpiredBurst(harness, url);
    await harness.worker.evaluate(() =>
      chrome.storage.local.set({
        "trackingChoice:https://carrier.example": "on",
      }),
    );

    // An idle check while the Run is still analyzing does not poll commands/next.
    const statusBeforeIdle = mock.callsTo("runs/RUN-AAAA").length;
    const pollsBeforeIdle = mock.callsTo("commands/next").length;
    expect(await timers.flush(20_000)).toBe(1);
    await expect
      .poll(() => mock.callsTo("runs/RUN-AAAA").length)
      .toBe(statusBeforeIdle + 1);
    await expect.poll(() => timers.count(20_000)).toBe(1);
    expect(mock.callsTo("commands/next").length).toBe(pollsBeforeIdle);

    // Once the same running Run enters waiting_for_chrome with a pending step,
    // checkIdleRun immediately runs a commands-only continuation pickup before
    // another TASKS_ALARM fires.
    setRunStatus("RUN-AAAA", "waiting_for_chrome", [
      {
        id: crypto.randomUUID(),
        kind: "reread",
        url,
        title: null,
        status: "pending",
      },
    ]);
    queue("reread", url, "RUN-AAAA");
    const statusBeforeResume = mock.callsTo("runs/RUN-AAAA").length;
    const pollsBeforeResume = mock.callsTo("commands/next").length;
    expect(await timers.flush(20_000)).toBe(1);
    await expect
      .poll(() => mock.callsTo("runs/RUN-AAAA").length)
      .toBe(statusBeforeResume + 1);
    await expect.poll(() => mock.results.length).toBe(2);
    expect(mock.results[1]?.outcome).toBe("completed");
    if (mock.results[1]?.outcome === "completed") {
      expect(mock.results[1].observation.text).toContain("Fresh tab");
    }
    expect(visits).toEqual([url]);
    const resumePolls = mock.callsTo("commands/next").slice(pollsBeforeResume);
    expect(resumePolls.length).toBeGreaterThanOrEqual(1);
    for (const call of resumePolls)
      expect(call.body).toEqual({
        skipImages: true,
        productResearch: true,
        researchHandoff: true,
      });
    await expect
      .poll(async () => (await runner())?.taskId)
      .toBe("between-turns");
    await page.close();
  } finally {
    await harness.cleanup();
  }
});

test("idle Run check respects quiet hours before resuming continuation", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const url = "https://shop.example.com/history";
  try {
    const { page, timers, queue, setRunStatus, runner, waitForRunnerLock } =
      await setupRetainedRunWithExpiredBurst(harness, url);
    const hour = new Date().getUTCHours();
    const endHour = (hour + 2) % 24;
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: hour, endHour };
    });
    await harness.worker.evaluate(
      (when) => chrome.alarms.create("cubby-config", { when }),
      Date.now() + 50,
    );
    await expect
      .poll(() =>
        harness.worker.evaluate(async () => {
          const { config } = (await chrome.storage.local.get("config")) as {
            config?: {
              config?: { quietHours?: { startHour: number; endHour: number } };
            };
          };
          return config?.config?.quietHours;
        }),
      )
      .toMatchObject({ startHour: hour, endHour });

    setRunStatus("RUN-AAAA", "waiting_for_chrome", [
      {
        id: crypto.randomUUID(),
        kind: "reread",
        url,
        title: null,
        status: "pending",
      },
    ]);
    queue("reread", url, "RUN-AAAA");
    const statusBefore = mock.callsTo("runs/RUN-AAAA").length;
    const pollsBefore = mock.callsTo("commands/next").length;
    expect(await timers.flush(20_000)).toBe(1);
    await expect
      .poll(() => mock.callsTo("runs/RUN-AAAA").length)
      .toBe(statusBefore + 1);
    await expect.poll(() => timers.count(20_000)).toBe(1);
    await waitForRunnerLock();
    await quiet();
    expect(mock.callsTo("commands/next").length).toBe(pollsBefore);
    expect(mock.results.length).toBe(1);
    expect(mock.commands.length).toBe(1);
    expect((await runner())?.taskId).toBe("between-turns");
    await page.close();
  } finally {
    await harness.cleanup();
  }
});

test("commanded history exposes opaque detail keys paired with printed order numbers", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const host = "store.example";
  const url = "https://" + host + "/account";
  const numbers = ["601234", "601235", "601236", "601237", "601238", "601239"];
  const detail = (n: string) => url + "/orders/" + n.padStart(32, "a");
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      url,
      `<title>Account</title><main><h1>Order History</h1><table>${numbers.map((n) => `<tr><td><a href="${detail(n)}">#${n}</a></td><td>Paid Fulfilled $12.00</td></tr>`).join("")}</table>
   <a href="${detail("abc123")}">Help</a>
   <a href="${detail("601240")}?token=hidden">#601240</a>
   <a href="${detail("601241")}#private">#601241</a></main>`,
    );
    queueRead(mock, url, host);
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing history");
    expect(result.observation.links.map((link) => link.href)).toEqual(
      numbers.map(detail),
    );
    expect(result.observation.visibleOrders).toEqual(
      numbers.map((orderId, i) => ({ orderId, linkRef: "l" + (i + 1) })),
    );
  } finally {
    await harness.cleanup();
  }
});

test("a long number in a link is kept only where its own row prints it", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const host = "store.example";
  const url = `https://${host}/orders`;
  const online = "c200000000000001";
  const inStore = (day: number) => `9-20417-6-51862-2031-04-${day}`;
  const row = (link: string, prints: string, label = "View details") =>
    `<div><div><p>Apr 17, 2031</p><p>${prints}</p></div><div><a href="${link}">${label}</a></div></div>`;
  const at = (id: string) => `/purchases/${id}`;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      url,
      `<title>Purchases</title><main><h1>Purchase history</h1><section>
   ${row(at(online), "Order# 2000000-00000001")}
   ${row(at(inStore(10)), `Store purchase# ${inStore(10)}`)}
   ${row(at(inStore(11)), "Store purchase")}
   ${row(at(inStore(12)), `Store purchase# ${inStore(11)}`)}
   ${row(at(inStore(13)), `<span hidden>${inStore(13)}</span><span aria-hidden="true">${inStore(13)}</span>`)}
   ${row(`${at(inStore(14))}?page=2`, `Store purchase# ${inStore(14)}`)}
   ${row(`${at(inStore(15))}?utm_source=mail`, `Store purchase# ${inStore(15)}`)}
   ${row(`${at(inStore(16))}/items`, `Store purchase# ${inStore(16)}`)}
   ${row(at(inStore(17)), `Store purchase# ${inStore(17)}`, "Return items")}
   ${row(at(inStore(18)), `Store purchase# ${inStore(18)}-1`)}
   ${row(at("k".repeat(26)), `Store purchase# ${"k".repeat(26)}`)}
   </section><table><tr><td>${inStore(19)}</td><td><a href="${at(inStore(19))}">View details</a></td></tr>
   <tr><td>${inStore(20)}</td></tr><tr><td><a href="${at(inStore(20))}">View details</a></td></tr></table></main>`,
    );
    queueRead(mock, url, host);
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing history");
    expect(
      result.observation.links
        .map((link) => new URL(link.href).pathname)
        .sort(),
    ).toEqual([at(inStore(10)), at(inStore(19)), at(online)]);
  } finally {
    await harness.cleanup();
  }
});

test("commanded shared commerce history scopes opaque detail keys to the requested tenant", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const host = "shopify.com";
  const url = "https://" + host + "/123456/account/orders";
  const unscopedUrl = "https://" + host + "/account/orders";
  const key = (suffix: string) => suffix.padStart(32, "a");
  const paired = url + "/" + key("1234");
  const regional = url + "/" + key("1240");
  const numeric = url + "/5000000000004";
  const plain = url + "/5000000000005";
  const otherTenant =
    "https://" + host + "/654321/account/orders/" + key("1235");
  const unscopedDetail = "https://" + host + "/orders/" + key("1236");
  const withQuery = url + "/" + key("1237") + "?orderId=SYN-1237";
  const otherOrigin =
    "https://other." + host + "/123456/account/orders/" + key("1238");
  const unpaired = url + "/" + key("abc123");
  const unscopedRoot = unscopedUrl + "/" + key("1239");
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      url,
      `<title>Account</title><main><h1>Order History</h1><table>
   <tr><td><a href="${paired}">#SYN-1234</a></td><td>Paid Fulfilled $12.00</td></tr>
   <tr><td><a href="${regional}?region_country=US">#SYN-1240</a></td><td>Paid Fulfilled $13.00</td></tr>
   <tr><td><h2 id="order">Order #65004</h2><a href="${numeric}?region_country=US" aria-labelledby="order"></a></td><td>Delivered $10.00</td></tr>
   <tr><td><a href="${plain}">Order #65005</a></td><td>Paid Fulfilled $11.00</td></tr>
   <tr><td><a href="/654321/account/orders/5000000000002">#SYN-1241</a></td><td>Paid Fulfilled $15.00</td></tr>
   <tr><td><a href="/654321/account/orders/5000000000003">View order details</a></td><td>Paid Fulfilled $17.00</td></tr>
   <tr><td><a href="${otherTenant}">#SYN-1235</a></td><td>Paid Fulfilled $14.00</td></tr>
   <tr><td><a href="${unscopedDetail}">#SYN-1236</a></td><td>Paid Fulfilled $16.00</td></tr>
   <tr><td><a href="${withQuery}">#SYN-1237</a></td><td>Paid Fulfilled $18.00</td></tr>
   <tr><td><a href="${otherOrigin}">#SYN-1238</a></td><td>Paid Fulfilled $20.00</td></tr></table>
   <a href="${unpaired}">Help</a></main>`,
    );
    await harness.serve(
      unscopedUrl,
      `<title>Account</title><main><h1>Order History</h1><table>
   <tr><td><a href="/654321/account/orders/5000000000003">#SYN-1300</a></td></tr><tr><td><a href="${unscopedRoot}">#SYN-1239</a></td><td>Paid Fulfilled $22.00</td></tr></table></main>`,
    );
    for (const target of [url, unscopedUrl]) {
      queueRead(mock, target, host);
    }
    const popup = await connect(harness);
    await expect.poll(() => mock.results.length).toBe(2);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing history");
    expect(result.observation.links.map((link) => link.href)).toEqual([
      paired,
      regional,
      numeric,
      plain,
    ]);
    expect(result.observation.visibleOrders).toEqual([
      { orderId: "SYN-1234", linkRef: "l1" },
      { orderId: "SYN-1240", linkRef: "l2" },
      { orderId: "65004", linkRef: "l3" },
      { orderId: "65005", linkRef: "l4" },
    ]);
    const unscopedResult = mock.results[1];
    if (unscopedResult?.outcome !== "completed")
      throw new Error("Missing unscoped history");
    expect(unscopedResult.observation.links).toEqual([]);
    expect(unscopedResult.observation.visibleOrders).toBeUndefined();

    await visit(harness, url);
    const attach = (requested: string, current = url) =>
      popup.evaluate(
        async ({ url, requested }) => {
          const tab = (await chrome.tabs.query({})).find(
            (item) => item.url === url,
          );
          if (!tab?.id) throw new Error("Missing history tab");
          return chrome.runtime.sendMessage({
            type: "investigate",
            targetKind: "vendor_account",
            shortcode: url === requested ? "VACCT-2ABC" : "VACCT-3ABC",
            targetLabel: "Synthetic shop",
            tabId: tab.id,
            url: requested,
          });
        },
        { url: current, requested },
      );
    await attach(unscopedUrl);
    expect(mock.investigations).toHaveLength(1);
    expect(mock.investigations[0]?.initialObservation).toBeUndefined();
    await attach(url);
    expect(mock.investigations).toHaveLength(2);
    const seed = mock.investigations[1]?.initialObservation;
    expect(seed?.links).toEqual(result.observation.links);
    expect(seed?.visibleOrders).toEqual(result.observation.visibleOrders);
    const tagged = url + "#orders";
    await visit(harness, tagged);
    await attach(url, tagged);
    const attached = mock.investigations[2]?.initialObservation;
    expect(attached?.links.map((link) => link.href)).toEqual([plain]);
  } finally {
    await harness.cleanup();
  }
});

test("shared history strips only a single region hint from a paired child", async ({
  page,
}) => {
  const url = "https://platform.example/123456/account/orders";
  const detail = (n: number) => url + "/" + String(n).padStart(32, "b");
  const queries = [
    "region_country=CA",
    "region_country=CA&orderId=81",
    "region_country=CA&region_country=GB",
    "region_country=USA",
    "region_country=%43%41",
    "region_country=CA#change",
    "region_country=CA&redirect=elsewhere",
    "region_country=CA&cancel=true",
  ];
  await page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Order history</h1>${queries.map((query, i) => `<article><a href="${detail(i)}?${query}">Order #6000${i}</a></article>`).join("")}
    <article><a href="${detail(8).replace("123456", "654321")}?region_country=CA">Order #60008</a></article>
    <article><a href="${detail(9)}?region_country=CA">Help</a></article>
    <article><h2>Order #65001</h2><a aria-label="View order #65001, Delivered Apr 1, $12.00 USD" href="${url}/5000000000001?region_country=US">View order</a><button>Buy again</button></article>
    <article><a href="${url}/5000000000002?region_country=US">Help</a></article>
    <article><a href="${url}/5000000000003?region_country=US&return=home">Order #65003</a></article>
    <article><a href="${detail(10)}?region_country=US">Order #60010</a></article>
    <article><a href="${detail(10)}">Order #60011</a></article></main>`,
    }),
  );
  await page.goto(url);
  const read = (sharedHistory: string) =>
    page.evaluate(compactPageBundle, {
      text: 4000,
      recipeHtml: 0,
      mode: "investigation" as const,
      sharedHistory,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  const result = await read(url);
  const numeric = url + "/5000000000001";
  expect(result.links?.map((link) => link.href).sort()).toEqual([
    numeric,
    detail(0),
  ]);
  expect(
    result.orderRows?.find((row) => row.orderId === "65001")?.detailUrl,
  ).toBe(numeric);
  expect(
    result.orderRows?.some((row) => row.orderId === "5000000000002"),
  ).toBeFalsy();
  expect(
    result.orderRows?.find((row) => row.orderId === "60000")?.detailUrl,
  ).toBe(detail(0));
  await page.setContent(
    '<main><h1>Order history</h1><article><a href="/123456/account/orders/5000000000001">Order #65001</a></article></main>',
  );
  expect((await read(url)).links?.map((link) => link.href)).toEqual([numeric]);
  const redirected = await read(url.replace("123456", "654321"));
  expect(redirected.links).toEqual([]);
  expect(redirected.orderRows).toEqual([]);
});

test("shared history diagnoses dropped queries without retaining their values or following redirects", async ({
  page,
}) => {
  const url = "https://platform.example/123456/account/orders";
  const detail = (n: number) => url + "/" + String(n).padStart(32, "a");
  await page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Order history</h1>
 ${["locale=en-US", "return_url=private-path", "option=private-value&option=duplicate&private123=1", ""].map((q, i) => `<article><a href="${detail(i)}${q ? "?" + q : ""}">Order #6000${i}</a></article>`).join("")}</main>`,
    }),
  );
  await page.goto(url);
  const read = (sharedHistory: string) =>
    page.evaluate(compactPageBundle, {
      text: 4000,
      recipeHtml: 0,
      mode: "investigation" as const,
      sharedHistory,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  const result = await read(url);
  expect(result.links?.map((link) => link.href)).toEqual([detail(3)]);
  expect(
    (await read(url.replace("123456", "234567"))).links ?? [],
  ).toHaveLength(0);
});

test("shared storefront navigation keeps scoped pagination and trailing slashes", async ({
  page,
}) => {
  const history = "https://platform.example/store-a/account/orders";
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Order history</h1>
    <article><a href="${history}/5000000000001/">Order #65001</a></article>
    <article><a href="/store-b/account/orders/5000000000002">Order #65002</a></article>
    <a rel="next" href="${history}/page/2">Next</a></main>`,
    }),
  );
  const read = (sharedHistory: string) =>
    page.evaluate(compactPageBundle, {
      mode: "investigation" as const,
      text: 4000,
      recipeHtml: 0,
      sharedHistory,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  for (const [url, requested] of [
    [history, history],
    [history + "/page/2", history + "/page/2"],
    [history + "/page/1", history],
    [history, history + "/page/1"],
  ] as const) {
    await page.goto(url);
    const bundle = await read(requested);
    expect(bundle.links?.map((l) => l.href).sort()).toEqual([
      history + "/5000000000001/",
      ...(url !== history + "/page/2" ? [history + "/page/2"] : []),
    ]);
  }
  await page.goto(history + "/page/1");
  for (const requested of [
    history + "/page/2",
    history.replace("store-a", "store-b"),
  ]) {
    expect((await read(requested)).links).toEqual([]);
  }
});

test("paired detail survives full navigation with tracking parameters", async ({
  page,
}) => {
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<h1>Order history</h1>
  ${Array.from({ length: 10 }, (_, i) => `<a href="/orders?page=${i + 1}">Page ${i + 1}</a>`).join("")}
  ${Array.from({ length: 55 }, (_, i) => `<a href="/products/item-${i}">Item ${i}</a>`).join("")}
  <article>Order #SYN-1009 <a href="/order-details?id=SYN-1009&amp;ref_=history">View order details</a></article>
  <article>Order #SYN-1007 <a href="/orders/SYN-1007?ref_=history">View order details</a></article>
  <article>Order #SYN-1008 <a href="/orders/SYN-1008#details">View order details</a></article>
  <article>Order #SYN-1006 <a href="/order-details?orderId=SYN-1006&amp;ref_=history">View order details</a></article>`,
    }),
  );
  await page.goto("https://store.example/orders");
  const bundle = await page.evaluate(compactPageBundle, {
    mode: "investigation" as const,
    text: 4000,
    recipeHtml: 0,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(bundle.links.map((l) => l.href)).toEqual(
    expect.arrayContaining([
      "https://store.example/order-details?id=SYN-1009",
      "https://store.example/orders/SYN-1007",
      "https://store.example/orders/SYN-1008",
      "https://store.example/order-details?orderId=SYN-1006",
    ]),
  );
});

test("a shared account redirect cannot supply another store’s order links", async ({
  page,
}) => {
  const account = "https://platform.example/store-a/account";
  const detail = account + "/orders/5000000000001";
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><article><a href="${detail}">Order #65001</a></article></main>`,
    }),
  );
  await page.goto(account);
  const read = (sharedHistory: string) =>
    page.evaluate(compactPageBundle, {
      sharedHistory,
      mode: "investigation" as const,
      text: 4000,
      recipeHtml: 0,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  expect((await read(account)).links.map((link) => link.href)).toEqual([
    detail,
  ]);
  const redirected = await read(account.replace("store-a", "store-b"));
  expect(redirected.links).toEqual([]);
  expect(redirected.orderRows).toEqual([]);
});

test("shared account entry and numeric pagination survive crowded histories", async ({
  page,
}) => {
  const store = "https://platform.example/store-a";
  const history = store + "/account/orders";
  await page.route("**/*", (r) =>
    r.fulfill({ contentType: "text/html", body: "<main></main>" }),
  );
  const read = (sharedHistory: string) =>
    page.evaluate(compactPageBundle, {
      sharedHistory,
      mode: "investigation" as const,
      text: 4000,
      recipeHtml: 0,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  await page.goto(store);
  await page.setContent(
    `<main><a href="${history}">My orders</a><a href="/store-b/account/orders">Other orders</a></main>`,
  );
  expect.soft((await read(store)).links.map((l) => l.href)).toEqual([history]);
  await page.goto(history);
  await page.setContent(
    `<h1>Order history</h1>${Array.from({ length: 55 }, (_, i) => `<a href="${history}/item-${i}">Item ${i}</a>`).join("")}<a href="${history}/page/2">2</a>`,
  );
  expect
    .soft((await read(history)).links.map((l) => l.href))
    .toContain(history + "/page/2");
  const index = "https://platform.example/123456/account/orders";
  const detail = index + "/" + "a".repeat(32) + "/";
  const eligibleHtml = `<main><h1>Order history</h1><article><a href="${detail}?region_country=CA">Order #65001</a></article></main>`;
  for (const [url, requested] of [
    [index + "/page/2", index + "/page/2"],
    [index + "?page=2", index + "?page=2"],
    [index, index + "/page/1"],
    [index + "/page/1", index],
  ] as const) {
    await page.goto(url);
    await page.setContent(eligibleHtml);
    expect
      .soft((await read(requested)).links.map((l) => l.href))
      .toEqual([detail]);
    await page.setContent(
      `<main><h1>Order history</h1><article><a href="${index}/987654321">View order</a></article></main>`,
    );
    expect.soft((await read(requested)).orderRows).toEqual([]);
  }
  await page.setContent(eligibleHtml);
  expect((await read(index)).links.map((l) => l.href)).toEqual([detail]);
  expect((await read(index + "?page=2")).links).toEqual([]);
  await page.goto(index + "?page=2");
  await page.setContent(eligibleHtml);
  expect((await read(index + "?page=2")).links.map((l) => l.href)).toEqual([
    detail,
  ]);
  for (const otherPage of [index, index + "/page/1", index + "?page=3"]) {
    expect((await read(otherPage)).links).toEqual([]);
  }
});

test("Pi reads printed rows without building a second receipt", async ({
  page,
}) => {
  await page.route("https://store.example/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<title>Order #1042</title><main><h1>Order #1042</h1>
      <div class="order-item"><table><tr><td><a href="/products/cup">Cup</a></td><td>Qty: 2</td><td>$10.00</td></tr></table></div>
      <p>Order total $10.00</p></main>`,
    }),
  );
  await page.goto("https://store.example/orders/1042");
  const read = (mode: "investigation" | "evidence" | "probe" | "context") =>
    page.evaluate(compactPageBundle, {
      text: 24000,
      recipeHtml: 0,
      mode,
      jsonLdSchema: {
        fields: { order: ["@type", "orderNumber"] },
        aliases: {},
        implied: {},
      },
    });
  const saved = await read("evidence");
  expect(saved.hasItemRow).toBe(true);
  expect((await read("probe")).hasItemRow).toBe(true);
  const pi = await read("investigation");
  expect(pi.hasItemRow).toBe(false);
  expect(pi.tables).toEqual([{ rows: [["Cup", "Qty: 2", "$10.00"]] }]);
  expect(pi.tableAssets).toEqual([
    { table: 0, row: 0, hrefs: ["https://store.example/products/cup"] },
  ]);
  expect(pi.compactText).toEqual(saved.compactText);
  expect(saved.evidenceDoc?.blocks.length).toBeGreaterThan(0);
  expect(pi.evidenceDoc).toBeUndefined();
  expect(pi.evidenceImageSources).toBeUndefined();

  // A product-labelled receipt without a total still needs a priced item
  // to disambiguate the page, but Pi reads its values from the original row.
  await page.evaluate(() => {
    document.head.insertAdjacentHTML(
      "beforeend",
      '<meta property="og:type" content="product"><meta property="product:price:amount" content="5.00">',
    );
    document.querySelector("p")?.remove();
  });
  const receipt = await read("investigation");
  expect(receipt.kind).toBe("product");
  expect(receipt.hasItemRow).toBe(true);
  expect(receipt.tables).toEqual(pi.tables);
  expect(receipt.evidenceDoc).toBeUndefined();
  expect((await read("evidence")).hasItemRow).toBe(true);

  await page.evaluate(() => {
    document.title = "Cup";
  });
  const heading = page.locator("h1");
  await heading.evaluate(
    (el) => (el.textContent = "Order within 2 hours for shipping confirmation"),
  );
  expect((await read("investigation")).hasItemRow).toBe(false);
  await heading.evaluate((el) => (el.textContent = "Order #: SYN-1042"));
  expect((await read("investigation")).hasItemRow).toBe(true);
  await heading.evaluate((el) => (el.textContent = "Cup"));
  const unlabelled = await read("investigation");
  expect(unlabelled.hasItemRow).toBe(false);
  expect(unlabelled.tables).toEqual(pi.tables);
  expect((await read("evidence")).hasItemRow).toBe(true);

  await page.evaluate(() => {
    const data = document.createElement("script");
    data.type = "application/ld+json";
    data.textContent = JSON.stringify({
      "@type": "Order",
      orderNumber: "SYN-1042",
    });
    document.head.append(data);
  });
  const structured = await read("investigation");
  expect(structured.kind).toBe("order");
  expect(structured.hasItemRow).toBe(false);
  expect(structured.tables).toEqual(pi.tables);

  await page.evaluate(() => {
    document.querySelector('script[type="application/ld+json"]')!.remove();
    history.replaceState(null, "", "/orders/1042?orderId=SYN-1042");
  });
  expect((await read("investigation")).hasItemRow).toBe(false);
  await page.evaluate(() => {
    document
      .querySelector("main")!
      .insertAdjacentHTML("beforeend", "<p>SYN-1042</p>");
  });
  expect((await read("investigation")).hasItemRow).toBe(true);

  await page.locator("tr").evaluate((row) => {
    row.insertAdjacentHTML(
      "afterend",
      "<tr><td>Plate</td><td>Qty: 1</td><td>$8.00</td></tr>",
    );
  });
  expect((await read("probe")).hasItemRow).toBe(true);
  expect((await read("investigation")).hasItemRow).toBe(true);
  expect(
    (await read("evidence")).evidenceDoc?.blocks.filter((b) => b.priced),
  ).toHaveLength(2);
  await page.locator("table").evaluate((table) => table.remove());
  expect((await read("investigation")).hasItemRow).toBe(false);
});

test("investigation and evidence retain all collapsed details order lines on product-typed receipts", async ({
  page,
}) => {
  const items = [1, 2, 3, 4];
  await page.route("https://store.example/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head>
        <meta property="og:type" content="product">
        <title>Order #SYN-5409</title>
      </head><body><main>
        <h1>Order #SYN-5409</h1>
        ${items
          .map(
            (n) =>
              `<details><summary>Item ${n}</summary><div><a href="/products/cup${n}">Cup ${n}</a> Qty: 1 $15.00</div></details>`,
          )
          .join("")}
        <details><summary>Account</summary>
          <div aria-hidden="true"><a href="/products/private">Private item</a> $85.00</div>
          <div style="display:none"><a href="/products/private-display">Private display item</a> $86.00</div>
          <div style="visibility:hidden"><a href="/products/private-vis">Private visibility item</a> $87.00</div>
          <div style="opacity:0"><a href="/products/private-opacity">Private opacity item</a> $88.00</div>
          <section inert><div><a href="/products/private-inert">Private inert item</a> $89.00</div></section>
          <form><label>Private label</label><div><a href="/products/private-form">Private form item</a> $90.00</div></form>
        </details>
        <h2>Recommended for you</h2>
        <details><summary>Suggestions</summary>
          <div><a href="/products/other">Another cup</a> $25.00</div>
        </details>
      </main></body></html>`,
    }),
  );
  await page.goto("https://store.example/orders/SYN-5409");
  const read = (mode: "investigation" | "evidence") =>
    page.evaluate(compactPageBundle, {
      text: 24000,
      recipeHtml: 0,
      mode,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });

  const investigation = await read("investigation");
  expect(investigation.kind).toBe("product");
  expect(investigation.hasItemRow).toBe(true);
  const cards = items.map((n) => `Cup ${n} Qty: 1 $15.00`);
  expect(investigation.collapsedItems).toEqual(cards);
  expect(investigation.compactText).not.toContain("Cup 1");
  expect(investigation.evidenceDoc).toBeUndefined();

  const evidence = await read("evidence");
  expect(evidence.collapsedItems).toBeUndefined();
  expect(evidence.kind).toBe("product");
  expect(evidence.hasItemRow).toBe(true);
  expect(
    evidence.evidenceDoc?.blocks
      .filter((b) => b.collapsed && b.priced)
      .map((b) => b.text),
  ).toEqual(cards);
  expect(evidence.evidenceDoc?.links.map((l) => l.href)).toEqual(
    items.map((n) => `https://store.example/products/cup${n}`),
  );
  expect(JSON.stringify(evidence)).not.toMatch(/Private /u);
  expect(JSON.stringify(investigation)).not.toMatch(/Private /u);

  await page
    .locator("details")
    .first()
    .evaluate((node) => node.setAttribute("open", ""));
  const expanded = await read("investigation");
  expect(expanded.compactText).toContain("Cup 1");
  expect(expanded.collapsedItems).toEqual(cards.slice(1));

  // With only hidden privacy traps left in disclosures, probe and evidence see zero items.
  await page.evaluate(() => {
    for (const details of [...document.querySelectorAll("details")].slice(0, 4))
      details.remove();
  });
  const trapsOnlyProbe = await page.evaluate(compactPageBundle, {
    text: 0,
    recipeHtml: 0,
    mode: "probe" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(trapsOnlyProbe.hasItemRow).toBe(false);
  const trapsOnlyEvidence = await read("evidence");
  expect(trapsOnlyEvidence.hasItemRow).toBe(false);
  expect(JSON.stringify(trapsOnlyEvidence)).not.toMatch(/Private /u);
});

test("investigation backfills missing image alt from exact visible matches without changing rank", async ({
  page,
}) => {
  const [thumb, large, medium] = await page.evaluate(() =>
    [40, 240, 220].map((size) => {
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      return canvas.toDataURL().split(",")[1]!;
    }),
  );
  await page.route("https://fixture.test/**", (route) => {
    const url = route.request().url();
    if (route.request().resourceType() === "image") {
      const body = url.includes("/detail.png")
        ? large
        : url.includes("/isolated.png")
          ? medium
          : thumb;
      return route.fulfill({
        contentType: "image/png",
        body: Buffer.from(body!, "base64"),
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: `<title>Stoneware Mug</title>
      <meta property="og:image" content="https://fixture.test/img/cover.png?v=1">
      <main><h1>Stoneware Mug</h1>
      <img hidden src="/img/cover.png?v=1" alt="Private cover" width="40" height="40">
      <img src="/img/cover.png?v=2" alt="Other query cover" width="40" height="40">
      <img src="/img/cover.png?v=1" alt="Stoneware mug cover" width="40" height="40">
      <img src="/img/detail.png?v=1" alt="" width="240" height="240">
      <img src="/img/detail.png?v=1" alt="Mug handle detail" width="40" height="40">
      <img src="/img/isolated.png?v=1" alt="" width="220" height="220">
      <img hidden src="/img/isolated.png?v=1" alt="Private detail" width="40" height="40">
      <img src="/img/isolated.png?v=2" alt="Other query detail" width="40" height="40">
      </main>`,
    });
  });
  await page.goto("https://fixture.test/products/stoneware-mug");
  await page.evaluate(() =>
    Promise.all([...document.images].map((image) => image.decode())),
  );
  const read = (mode: "investigation" | "evidence") =>
    page.evaluate(compactPageBundle, {
      text: 2_000,
      recipeHtml: 0,
      mode,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  const saved = await read("evidence");
  const pi = await read("investigation");

  expect(pi.candidateImageUrls).toEqual(saved.candidateImageUrls);
  expect(pi.candidateImageUrls).toEqual([
    "https://fixture.test/img/cover.png?v=1",
    "https://fixture.test/img/detail.png?v=1",
    "https://fixture.test/img/isolated.png?v=1",
  ]);
  expect(saved.candidateImageMetadata).toEqual([
    { width: 0, height: 0, source: "og" },
    { width: 240, height: 240, source: "dom" },
    { width: 220, height: 220, source: "dom" },
  ]);
  expect(pi.candidateImageMetadata).toEqual([
    { width: 0, height: 0, source: "og", alt: "Stoneware mug cover" },
    { width: 240, height: 240, source: "dom", alt: "Mug handle detail" },
    { width: 220, height: 220, source: "dom" },
  ]);
  expect(pi.evidenceDoc).toBeUndefined();
  expect(pi.evidenceImageSources).toBeUndefined();
});

test("repair keeps visible columns, blank cells and same-row product and image references", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const url = "https://store.example/orders/1042";
    await harness.serve(
      url,
      `<title>Order #1042</title><main><h1>Order #1042</h1><table>
 <tr><th>Item</th><th>SKU</th><th>Price</th><th>Qty</th><th>Total</th></tr>
 <tr><td style="display:none">copy</td><td><a href="/private" aria-hidden="true" tabindex="-1"><img hidden src="https://cdn.shop.example/private.png" alt="Private"><img style="opacity:0" src="https://cdn.shop.example/hidden.png" alt="Hidden"><img src="https://cdn.shop.example/cup.png" alt="Blue cup" width="80" height="80"></a><a href="/products/hand-painted-blue-coffee-cup-1">Cup</a></td><td hidden>copy</td><td></td><td hidden>copy</td><td>$5.00</td><td hidden>copy</td><td>2</td><td hidden>copy</td><td>$10.00</td></tr>
 </table><a href="/products/abcdef0123456789abcdef0123456789">Private</a><p>Order total $10.00</p></main>`,
    );
    queueRead(mock, url, "store.example");
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing detail");
    const { tables, links, images } = result.observation;
    expect(links).toHaveLength(1);
    expect(links[0]?.href).toBe(
      "https://store.example/products/hand-painted-blue-coffee-cup-1",
    );
    expect(images[0]?.alt).toBe("Blue cup");
    expect(tables[0]).toEqual({
      rows: [
        ["Item", "SKU", "Price", "Qty", "Total"],
        ["Cup", "", "$5.00", "2", "$10.00"],
      ],
      rowAssets: [
        { row: 1, linkRefs: [links[0]?.ref], imageRef: images[0]?.ref },
      ],
    });
  } finally {
    await harness.cleanup();
  }
});

test("product reads keep the visible label with its exact image variant", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const url = "https://store.example/products/cup";
    await harness.serve(
      url,
      `<title>Stoneware cup</title>
      <meta property="og:type" content="product">
      <meta property="og:image" content="https://cdn.shop.example/cup.png?color=red">
      <main><h1>Stoneware cup</h1><p>Choose a glaze</p>
      <img src="https://cdn.shop.example/cup.png?color=blue" alt="Blue cup" width="240" height="240">
      </main>`,
    );
    queueRead(mock, url, "store.example");
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing detail");
    expect(
      result.observation.images.map(({ alt, width }) => ({ alt, width })),
    ).toEqual([
      { alt: "", width: 0 },
      { alt: "Blue cup", width: 240 },
    ]);
    expect(
      result.observation.images.every((image) => !image.src.includes("?")),
    ).toBe(true);
  } finally {
    await harness.cleanup();
  }
});

for (const failed of [false, true])
  test(`a product read keeps a visible picture that ${failed ? "failed to load" : "is still loading"}`, async () => {
    const harness = await launch("consented");
    const { mock } = harness;
    let finishRead = () => {};
    const read = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    try {
      mock.setConfig((config) => {
        config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      });
      const { PNG } = await import("./mock-cubby.ts");
      // The page's own request waits for the whole read; the worker's does not.
      await harness.context.route(
        "https://cdn.shop.example/slow/**",
        async (route) => {
          if (failed) return route.abort();
          if (route.request().resourceType() === "image") await read;
          await route
            .fulfill({
              contentType: "image/png",
              body: PNG,
              headers: { "Access-Control-Allow-Origin": "*" },
            })
            .catch(() => {});
        },
      );
      const url = "https://store.example/products/cup";
      const slow = "https://cdn.shop.example/slow";
      await harness.serve(
        url,
        `<title>Stoneware cup</title>
        <meta property="og:type" content="product">
        <main><h1>Stoneware cup</h1><p>$12.00</p>
        <p>${"A hand-thrown cup with a speckled glaze and a wide handle. ".repeat(8)}</p>
        <img src="${slow}/cup.png" alt="Blue cup" width="240" height="240">
        <img src="https://cdn.shop.example/side.png" alt="Cup from the side" width="210" height="210">
        <img src="${slow}/hidden.png" alt="Hidden cup" width="240" height="240" style="display:none">
        <img src="${slow}/no-box.png" alt="" style="display:block;width:0;height:0">
        <img src="${slow}/icon.png" alt="Dishwasher safe" width="32" height="32">
        <img src="${slow}/tracker.png" width="240" height="240">
        <img alt="Cup without an address" width="240" height="240">
        </main>`,
      );
      queueRead(mock, url, "store.example");
      await connect(harness);
      await expect.poll(() => mock.results.length).toBe(1);
      const result = mock.results[0];
      if (result?.outcome !== "completed") throw new Error("Missing detail");
      // The loaded picture stays first.
      expect(
        result.observation.images.map(
          ({ src, alt, width, stagedMediaKey }) => ({
            src,
            alt,
            width,
            uploaded: Boolean(stagedMediaKey),
          }),
        ),
      ).toEqual([
        {
          src: "https://cdn.shop.example/side.png",
          alt: "Cup from the side",
          width: 240,
          uploaded: true,
        },
        {
          src: `${slow}/cup.png`,
          alt: "Blue cup",
          width: 0,
          uploaded: !failed,
        },
      ]);
    } finally {
      finishRead();
      await harness.cleanup();
    }
  });

test("repair stages linked compact receipt photos beyond the gallery preview", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const url = "https://store.example/orders/71005";
    await harness.context.route(
      "https://cdn.shop.example/photos/**",
      async (route) => {
        const { PNG } = await import("./mock-cubby.ts");
        await route.fulfill({
          contentType: "image/png",
          body: PNG,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      },
    );
    await harness.serve(
      url,
      `<title>Order #71005</title><main><h1>Order #71005</h1>
      <p>Order placed March 1, 2026</p>
      ${Array.from({ length: 5 }, (_, i) => `<a href="/listing/${i}"><img width="90" height="90" alt="Mug ${i}" src="https://cdn.shop.example/photos/${i}.png"></a>`).join("")}
      <details><summary>More items</summary>
        <div>
          <img width="90" height="90" alt="Stoneware saucer" src="https://cdn.shop.example/photos/saucer.png">
          <div><a href="/products/saucer">Saucer</a> Qty: 1 $5.00</div>
        </div>
        <div>
          <img width="90" height="90" alt="Lid front" src="https://cdn.shop.example/photos/lid-front.png">
          <img width="90" height="90" alt="Lid back" src="https://cdn.shop.example/photos/lid-back.png">
          <div><a href="/products/lid">Lid</a> Qty: 1 $6.00</div>
        </div>
        <div aria-hidden="true">
          <img width="90" height="90" alt="Private tray" src="https://cdn.shop.example/photos/private.png">
          <div><a href="/products/private">Private tray</a> Qty: 1 $7.00</div>
        </div>
      </details>
      <p>Order total $50.00</p></main>`,
    );
    queueRead(mock, url, "store.example");
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing receipt");
    expect(result.observation.kind).toBe("order");
    // Cubby's own tab opens the folded items, so they read like any others.
    expect(result.observation.collapsedItems).toBeUndefined();
    expect(result.observation.text).toContain(
      "Saucer Qty: 1 $5.00\nLid Qty: 1 $6.00",
    );
    expect(result.observation.text).not.toContain("Private");
    expect(
      result.observation.links
        .map(({ href }) => href)
        .filter((href) => href.includes("/products/")),
    ).toEqual([
      "https://store.example/products/saucer",
      "https://store.example/products/lid",
    ]);
    const { images } = result.observation;
    expect(images.map(({ src, alt }) => [src, alt])).toEqual([
      ...Array.from({ length: 5 }, (_, i) => [
        `https://cdn.shop.example/photos/${i}.png`,
        `Mug ${i}`,
      ]),
      ["https://cdn.shop.example/photos/saucer.png", "Stoneware saucer"],
      ["https://cdn.shop.example/photos/lid-front.png", "Lid front"],
      ["https://cdn.shop.example/photos/lid-back.png", "Lid back"],
    ]);
    expect(images.every((image) => image.stagedMediaKey)).toBe(true);
    expect(mock.uploads.size).toBe(8);
  } finally {
    await harness.cleanup();
  }
});

test("a read nobody asked for leaves the page's pictures alone", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const url = "https://store.example/orders/71006";
    const mug = "https://cdn.shop.example/photos/mug.png";
    const fetched: string[] = [];
    await harness.context.route(
      "https://cdn.shop.example/photos/**",
      async (route) => {
        const { PNG } = await import("./mock-cubby.ts");
        fetched.push(route.request().url());
        await route.fulfill({
          contentType: "image/png",
          body: PNG,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      },
    );
    await harness.serve(
      "https://store.example/pixel.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="2"/>',
      "image/svg+xml",
    );
    await harness.serve(
      url,
      `<title>Order #71006</title><main><h1>Order #71006</h1>
      <p>Order placed March 1, 2026</p>
      <a href="/listing/0"><img width="240" height="240" alt="Stoneware bowl" src="https://cdn.shop.example/photos/bowl.png"></a>
      <a style="display:block;width:240px;height:240px" href="/listing/1"><img width="240" height="240" alt="Stoneware mug" src="/pixel.svg" data-src="${mug}"></a>
      <p>Order total $50.00</p></main>`,
    );
    queueRead(mock, url, "store.example", { skipImages: true });
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]).toMatchObject({
      outcome: "completed",
      observation: { kind: "order", images: [] },
    });
    expect(mock.callsTo("media-upload")).toHaveLength(0);
    // The page loads its own photo. The one it had not shown stays hidden.
    expect(fetched).not.toContain(mug);

    // Capture looks for more work 350 ms after a read, then every 2.5 s. This
    // read alone takes about 9 s, so ring for it instead of racing that look.
    queueRead(mock, url, "store.example");
    if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length, { timeout: 20_000 }).toBe(2);
    expect(mock.results[1]).toMatchObject({
      observation: {
        images: [
          { alt: "Stoneware bowl", stagedMediaKey: expect.any(String) },
          { alt: "Stoneware mug", stagedMediaKey: expect.any(String) },
        ],
      },
    });
    expect(mock.callsTo("media-upload")).toHaveLength(1);
    expect(fetched).toContain(mug);
    // Every poll says so, also one that looks for commands only.
    for (const poll of mock.callsTo("commands/next"))
      expect(poll.body).toMatchObject({ skipImages: true });
  } finally {
    await harness.cleanup();
  }
});

test("Product research observes without opening panels or staging photos", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const url = "https://store.example/orders/SYN-71007";
    const actions: string[] = [];
    await harness.context.route(
      "https://store.example/changed",
      async (route) => {
        actions.push(route.request().url());
        await route.fulfill({ status: 200, body: "" });
      },
    );
    await harness.serve(
      url,
      `<title>Order SYN-71007</title><main>
      <h1>Order SYN-71007</h1><p>Order placed March 2, 2026</p>
      <a href="/products/kettle">Synthetic Kettle</a>
      <details ontoggle="if (event.target.open) fetch('/changed')">
        <summary>Order details</summary>
        <p>A closed section containing another item.</p>
      </details>
      <p>Order total $50.00</p>
    </main>`,
    );
    queueRead(mock, url, "store.example", {
      productResearch: true,
      skipImages: true,
    });
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]).toMatchObject({
      outcome: "completed",
      observation: {
        kind: "order",
        links: expect.arrayContaining([
          expect.objectContaining({
            href: "https://store.example/products/kettle",
          }),
        ]),
        images: [],
      },
    });
    const [result] = mock.results;
    if (result?.outcome !== "completed")
      throw new Error("Expected the Capture observation");
    expect(result.observation.opened).toBeUndefined();
    expect(actions).toEqual([]);
    expect(mock.callsTo("media-upload")).toHaveLength(0);
    expect(mock.callsTo("commands/next")[0]?.body).toMatchObject({
      productResearch: true,
    });
  } finally {
    await harness.cleanup();
  }
});

test("Product research reads the approved history redirect and its opaque order link", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const history = "https://store.example/account/orders";
  const order = history + "/601234";
  const detail = history + "/aabbccddeeff0123456789";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      order,
      `<script>location.replace(${JSON.stringify(history)})</script>`,
    );
    await harness.serve(
      history,
      `<main><h1>Order History</h1><table>
        <tr><td><a href="${detail}">#601234</a></td><td>Fulfilled $20.00</td></tr>
        <tr><td><a href="${detail}2">#601235</a></td><td>Fulfilled $5.00</td></tr>
      </table></main>`,
    );
    queueRead(mock, order, "store.example", {
      productResearch: true,
      productResearchHistory: history,
      skipImages: true,
    });
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]).toMatchObject({
      outcome: "completed",
      observation: {
        finalUrl: history,
        kind: "order_list",
        links: expect.arrayContaining([
          expect.objectContaining({ href: detail }),
        ]),
        visibleOrders: expect.arrayContaining([
          expect.objectContaining({ orderId: "601234" }),
        ]),
      },
    });
  } finally {
    await harness.cleanup();
  }
});

test("repair keeps linked gallery labels past the preview without staging the whole page", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const url = "https://store.example/orders/history";
    await harness.context.route(
      "https://cdn.shop.example/photos/**",
      async (route) => {
        const { PNG } = await import("./mock-cubby.ts");
        await route.fulfill({
          contentType: "image/png",
          body: PNG,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      },
    );
    const names = Array.from({ length: 25 }, (_, i) => "Stoneware mug " + i);
    const extra = (id: string) =>
      `<a href="/listing/${id}"><img width="240" height="240" alt="${id}" src="https://cdn.shop.example/photos/${id}.png"></a>`;
    await harness.serve(
      url,
      `<title>Orders</title><style>
      article:nth-of-type(even) img {width:88px;height:88px}
      .tiny {width:18px;height:18px}
      </style><main><h1>Orders</h1>
      <a href="/listing/badge"><img class="tiny" alt="Badge" src="https://cdn.shop.example/photos/badge.png"></a>
      <img width="69" height="69" alt="" src="https://cdn.shop.example/photos/outside.png">
      <img alt="Unlinked" srcset="https://cdn.shop.example/photos/unlinked.png 2x">
      <a href="/small"><img alt="Icon" srcset="https://cdn.shop.example/photos/icon.png 4x"></a>
      <a href="/action"><img alt="Cancel order" width="120" height="120" src="/pixel.svg"></a>
      <a href="/unavailable" aria-hidden="true" tabindex="-1"><img alt="Duplicate" width="120" height="120" src="/pixel.svg"></a>
      ${Array.from({ length: 40 }, (_, i) => '<img hidden data-src="https://cdn.shop.example/photos/hide' + i + '.png">').join("")}${names
        .map((name, i) => {
          const src = "https://cdn.shop.example/photos/" + i + ".png";
          return (
            (i === names.length - 1 ? "<div>" : "") +
            "<article>" +
            (i === 5 ? extra("Lid") : "") +
            "<h2>Order #" +
            (71000 + i) +
            "</h2>" +
            (i
              ? '<a href="/orders/' + (71000 + i) + '">View order details</a>'
              : "") +
            '<a style="display:block;width:240px;height:240px" href="/listing/' +
            i +
            '"><img width="240" height="240" alt="' +
            name +
            '" ' +
            (i === 0
              ? 'srcset="' + src + " 2x"
              : 'src="/pixel.svg" data-src="' + src) +
            '"></a>' +
            (i === 1
              ? "<article>Model #AB-71001-WHITE" +
                extra("Saucer") +
                "</article>"
              : "") +
            (i === 2 || i === 3 ? extra("Refill") : "") +
            (i === 4 || i === 6
              ? '<img width="69" height="69" alt="" src="https://cdn.shop.example/photos/size.png">'
              : "") +
            (i === 4
              ? '<img width="18" height="18" alt="" src="https://cdn.shop.example/photos/tiny.png">'
              : "") +
            (i === 7
              ? '<img width="18" height="18" style="width:18px;height:18px" alt="" src="https://cdn.shop.example/photos/Lid.png">'
              : "") +
            (i === 9
              ? '<img alt="Tray" width="115" height="115" srcset="https://cdn.shop.example/photos/tray.png 2x">'
              : "") +
            (i === 8 ? extra("Coaster") : "") +
            "</article>" +
            (i === names.length - 1
              ? '<section><a href="/listing/other">Other items</a><img width="240" height="240" alt="Unrelated" src="https://cdn.shop.example/photos/unrelated.png"><img class="tiny" width="18" height="18" alt="" src="https://cdn.shop.example/photos/Coaster.png"></section></div>'
              : "")
          );
        })
        .join("")}</main>`,
    );
    await harness.serve(
      "https://store.example/pixel.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="2"/>',
      "image/svg+xml",
    );
    queueRead(mock, url, "store.example");
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing history");
    expect(result).toMatchObject({
      captureMs: {
        imagePhases: {
          fetch: expect.any(Number),
          encode: expect.any(Number),
          reserve: expect.any(Number),
          upload: expect.any(Number),
        },
      },
    });
    const { images } = result.observation;
    const { positions = [], links, text } = result.observation;
    const refs = new Set([...images, ...links].map((item) => item.ref));
    expect(positions.length).toBeGreaterThan(0);
    for (const [i, { ref, offset }] of positions.entries()) {
      expect(refs.has(ref)).toBe(true);
      expect(offset).toBeGreaterThanOrEqual(positions[i - 1]?.offset ?? 0);
      expect(offset).toBeLessThanOrEqual(text.length);
    }
    const lid = images.find((image) => image.alt === "Lid")!;
    const leading = positions.find((item) => item.ref === lid.ref)!;
    expect(text.slice(leading.offset)).toMatch(/^Order #71005/);
    expect(
      result.observation.links
        .filter((l) => /\/listing\/\d+$/u.test(l.href))
        .map(({ href, label }) => [href, label]),
    ).toEqual(
      names.map((name, i) => ["https://store.example/listing/" + i, name]),
    );
    expect(
      result.observation.visibleOrders
        ?.filter((row) => row.linkRef)
        .map((row) => row.orderId),
    ).toEqual(names.slice(1).map((_, i) => String(71001 + i)));
    const photos = positions.flatMap(({ ref }) => {
      const image = images.find((item) => item.ref === ref);
      return image ? [image.alt] : [];
    });
    expect(photos).toEqual([
      names[0],
      names[1],
      "Saucer",
      names[2],
      "Refill",
      names[3],
      "Refill",
      names[4],
      "",
      "Lid",
      names[5],
      names[6],
      "",
      names[7],
      "Lid",
      names[8],
      "Coaster",
      names[9],
      "Tray",
      ...names.slice(10),
      "Unrelated",
      "Coaster",
    ]);
    expect(images.find((image) => image.alt === names[0])?.width).toBe(120);
    expect(images.map((image) => image.alt).sort()).toEqual(
      [
        ...names,
        "Saucer",
        "Refill",
        "Lid",
        "Tray",
        "Coaster",
        "Unrelated",
        "",
      ].sort(),
    );
    expect(
      images.filter((image) => image.stagedMediaKey).length,
    ).toBeLessThanOrEqual(4);
  } finally {
    await harness.cleanup();
  }
});

test("evidence and investigation reads keep prominent narrow 2x photos without title-token filtering", async ({
  page,
}) => {
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 198;
    canvas.height = 794;
    return canvas.toDataURL().split(",")[1]!;
  });
  const picture = (name: string, alt: string, width = 240) =>
    `<picture>
      <source srcset="/img/${name}-2x.png 2x">
      <img src="/img/${name}.png" alt="${alt}" width="${width}" height="${2 * width}">
    </picture>`;
  await page.route("https://fixture.test/**", (route) =>
    route.request().resourceType() === "image"
      ? route.fulfill({
          contentType: "image/png",
          body: Buffer.from(png, "base64"),
        })
      : route.fulfill({
          contentType: "text/html",
          body: `<title>Cedar Standing Lamp</title>
      <main><h1>Cedar Standing Lamp</h1>
      ${picture("cedar-lamp", "Cedar Standing Lamp front view")}
      ${picture("other", "Woven wool blanket")}
      ${picture("unlabelled", "")}
      ${picture("tiny", "Cedar Standing Lamp thumbnail", 48)}
      <aside>${picture("ad", "Cedar Standing Lamp promotion")}</aside></main>`,
        }),
  );
  await page.goto("https://fixture.test/products/cedar-standing-lamp");
  await page.evaluate(() =>
    Promise.all([...document.images].map((image) => image.decode())),
  );

  const evidence = await page.evaluate(compactPageBundle, {
    text: 2_000,
    recipeHtml: 0,
    mode: "evidence" as const,
    imageLimit: 40,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });

  expect(evidence.candidateImageUrls).toEqual([
    "https://fixture.test/img/cedar-lamp-2x.png",
    "https://fixture.test/img/other-2x.png",
  ]);
  expect(evidence.candidateImageMetadata).toEqual([
    {
      alt: "Cedar Standing Lamp front view",
      width: 99,
      height: 397,
      source: "dom",
    },
    {
      alt: "Woven wool blanket",
      width: 99,
      height: 397,
      source: "dom",
    },
  ]);

  const investigation = await page.evaluate(compactPageBundle, {
    text: 2_000,
    recipeHtml: 0,
    mode: "investigation" as const,
    imageLimit: 40,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(investigation.candidateImageUrls).toEqual([
    "https://fixture.test/img/cedar-lamp-2x.png",
    "https://fixture.test/img/other-2x.png",
    "https://fixture.test/img/unlabelled-2x.png",
    "https://fixture.test/img/tiny-2x.png",
  ]);
  expect(investigation.candidateImageMetadata?.slice(0, 2)).toEqual(
    evidence.candidateImageMetadata,
  );
});

test("investigation reads structural disclosures and order-detail proximity on unfamiliar layouts and currencies", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const url = "https://store.example/orders/SYN-9201";
    const { PNG } = await import("./mock-cubby.ts");
    await harness.context.route(
      "https://cdn.shop.example/assets/**",
      async (route) => {
        await route.fulfill({
          contentType: "image/png",
          body: PNG,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      },
    );
    await harness.serve(
      url,
      `<!doctype html><html><head>
        <meta charset="utf-8">
        <title>Order #SYN-9201</title>
        <meta property="og:image" content="https://cdn.shop.example/assets/og-banner.png">
      </head><body><main>
        <h1>Order #SYN-9201</h1>
        <div class="receipt-grid">
          <div class="row">
            <img width="64" height="64" alt="" src="https://cdn.shop.example/assets/kettle.png">
            <span>Glass Kettle — ¥3,200</span>
          </div>
          <div class="row">
            <a href="/catalog/tea-42"><img width="48" height="48" alt="Oolong Tea" src="https://cdn.shop.example/assets/tea.png"></a>
            <a href="/catalog/tea-42">Oolong Tea</a>
            <span>CHF 18.50</span>
          </div>
          <div class="row">
            <img width="64" height="64" alt="Shared Pack" src="https://cdn.shop.example/assets/shared.png">
            <span>Filter Pack A — kr 199</span>
          </div>
          <div class="row">
            <img width="64" height="64" alt="Shared Pack" src="https://cdn.shop.example/assets/shared.png">
            <span>Filter Pack B — Free gift</span>
          </div>
          <div class="row">
            <img width="64" height="64" alt="Red Cup" src="https://cdn.shop.example/assets/cup.png?color=red">
            <span>Red Cup — 12,50 €</span>
          </div>
          <div class="row">
            <img width="64" height="64" alt="Blue Cup" src="https://cdn.shop.example/assets/cup.png?color=blue">
            <span>Blue Cup — 12,50 €</span>
          </div>
          <img width="18" height="18" alt="Tiny badge" src="https://cdn.shop.example/assets/badge.png">
          <img style="display:none" width="120" height="120" alt="Hidden photo" src="https://cdn.shop.example/assets/hidden.png">
        </div>
        <details>
          <summary>Packed separately</summary>
          <div class="folded-card">
            <img width="80" height="80" alt="Matcha Bowl" src="https://cdn.shop.example/assets/bowl.png">
            <img style="visibility:hidden" width="80" height="80" alt="Private card photo" src="https://cdn.shop.example/assets/private-card.png">
            <div><a href="/catalog/bowl-1">Matcha Bowl</a> · ¥2,400<span style="display:none">PRIVATE_DETAILS_INLINE_DISPLAY</span></div>
            <aside><span>PRIVATE_CARD_CHROME_SECRET</span></aside>
          </div>
          <div class="folded-card">
            <img width="80" height="80" alt="Whisk A" src="https://cdn.shop.example/assets/whisk-a.png">
            <img width="80" height="80" alt="Whisk B" src="https://cdn.shop.example/assets/whisk-b.png">
            <div>Bamboo Whisk · Included</div>
          </div>
          <div style="display:none">
            <img width="80" height="80" alt="Private display photo" src="https://cdn.shop.example/assets/private-display.png">
            <span>PRIVATE_DETAILS_DISPLAY_SECRET</span>
          </div>
          <div style="visibility:hidden">
            <img width="80" height="80" alt="Private visibility photo" src="https://cdn.shop.example/assets/private-visibility.png">
            <span>PRIVATE_DETAILS_VISIBILITY_SECRET</span>
          </div>
          <section inert>
            <img width="80" height="80" alt="Private inert photo" src="https://cdn.shop.example/assets/private-inert.png">
            <div>PRIVATE_DETAILS_INERT_SECRET</div>
          </section>
          <div aria-hidden="true">
            <img width="80" height="80" alt="Private photo" src="https://cdn.shop.example/assets/private.png">
            <span>PRIVATE_ARIA_SECRET</span>
          </div>
          <span hidden>PRIVATE_HIDDEN_SECRET</span>
          <label for="note-in">PRIVATE_LABEL_SECRET</label>
          <input id="note-in" value="PRIVATE_INPUT_SECRET">
          <form><p>PRIVATE_FORM_SECRET</p></form>
          <aside><span>PRIVATE_CHROME_SECRET</span></aside>
        </details>
        <button aria-expanded="false" aria-controls="more-panel">More details</button>
        <div id="more-panel" style="display:none">
          <ul>
            <li>
              <img width="80" height="80" alt="Wooden Tray" src="https://cdn.shop.example/assets/tray.png">
              <img style="display:none" width="80" height="80" alt="Panel display photo" src="https://cdn.shop.example/assets/panel-display.png">
              Wooden Tray · CHF 9.00<span style="display:none">PRIVATE_PANEL_INLINE_DISPLAY</span>
            </li>
            <li>
              <img style="visibility:hidden" width="80" height="80" alt="Panel visibility photo" src="https://cdn.shop.example/assets/panel-visibility.png">
              Linen Cloth · Free<span style="visibility:hidden">PRIVATE_PANEL_INLINE_VISIBILITY</span>
            </li>
            <li style="display:none">
              <img width="80" height="80" alt="Panel row display photo" src="https://cdn.shop.example/assets/panel-row-display.png">
              PRIVATE_PANEL_DISPLAY_SECRET
            </li>
            <li style="visibility:hidden">
              <img width="80" height="80" alt="Panel row visibility photo" src="https://cdn.shop.example/assets/panel-row-visibility.png">
              PRIVATE_PANEL_VISIBILITY_SECRET
            </li>
          </ul>
          <section inert>
            <img width="80" height="80" alt="Panel inert photo" src="https://cdn.shop.example/assets/panel-inert.png">
            <ul><li>PRIVATE_PANEL_INERT_SECRET</li></ul>
          </section>
          <form><label>PRIVATE_PANEL_LABEL_SECRET</label><p>PRIVATE_PANEL_FORM_SECRET</p></form>
          <footer><span>PRIVATE_PANEL_CHROME_SECRET</span></footer>
        </div>
        <div id="uncontrolled-secret" style="display:none">PRIVATE_UNCONTROLLED_SECRET</div>
        <aside>
          <img width="200" height="200" alt="Aside promo" src="https://cdn.shop.example/assets/promo.png">
        </aside>
        <p>Order total ¥5,600</p>
      </main></body></html>`,
    );
    queueRead(mock, url, "store.example");
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw new Error("Missing receipt");
    const obs = result.observation;
    expect(obs.kind).toBe("order");
    // Cubby's tab opens the folded cards. The button shows nothing, so its
    // mounted panel stays apart from what the page shows.
    expect(obs.text).toContain("Matcha Bowl · ¥2,400");
    expect(obs.text).toContain("Bamboo Whisk · Included");
    expect(obs.text).not.toMatch(/Wooden Tray|Linen Cloth/u);
    expect(obs.collapsedItems).toEqual([
      "Wooden Tray · CHF 9.00",
      "Linen Cloth · Free",
    ]);
    // Privacy: hidden nodes and inputs never enter text, disclosures, links or images.
    const serialized = JSON.stringify(obs);
    for (const secret of [
      "PRIVATE_ARIA_SECRET",
      "PRIVATE_HIDDEN_SECRET",
      "PRIVATE_INPUT_SECRET",
      "PRIVATE_UNCONTROLLED_SECRET",
      "PRIVATE_DETAILS_INLINE_DISPLAY",
      "PRIVATE_DETAILS_DISPLAY_SECRET",
      "PRIVATE_DETAILS_VISIBILITY_SECRET",
      "PRIVATE_DETAILS_INERT_SECRET",
      "PRIVATE_PANEL_INLINE_DISPLAY",
      "PRIVATE_PANEL_INLINE_VISIBILITY",
      "PRIVATE_PANEL_DISPLAY_SECRET",
      "PRIVATE_PANEL_VISIBILITY_SECRET",
      "PRIVATE_PANEL_INERT_SECRET",
      "PRIVATE_PANEL_LABEL_SECRET",
      "PRIVATE_PANEL_FORM_SECRET",
      "PRIVATE_PANEL_CHROME_SECRET",
      "private.png",
      "private-card.png",
      "private-display.png",
      "private-visibility.png",
      "private-inert.png",
      "panel-display.png",
      "panel-visibility.png",
      "panel-row-display.png",
      "panel-row-visibility.png",
      "panel-inert.png",
      "hidden.png",
      "badge.png",
      "promo.png",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(obs.links.map((l) => l.href)).toEqual([
      "https://store.example/catalog/tea-42",
      "https://store.example/catalog/bowl-1",
    ]);
    // Visible unlinked/linked compact thumbnails, query variants, and single folded photos are retained.
    expect(obs.images.map(({ src, alt }) => [src, alt])).toEqual([
      ["https://cdn.shop.example/assets/og-banner.png", ""],
      ["https://cdn.shop.example/assets/kettle.png", ""],
      ["https://cdn.shop.example/assets/tea.png", "Oolong Tea"],
      ["https://cdn.shop.example/assets/shared.png", "Shared Pack"],
      ["https://cdn.shop.example/assets/cup.png", "Red Cup"],
      ["https://cdn.shop.example/assets/cup.png", "Blue Cup"],
      ["https://cdn.shop.example/assets/bowl.png", "Matcha Bowl"],
      ["https://cdn.shop.example/assets/whisk-a.png", "Whisk A"],
      ["https://cdn.shop.example/assets/whisk-b.png", "Whisk B"],
      ["https://cdn.shop.example/assets/tray.png", "Wooden Tray"],
    ]);
    expect(obs.images.every((img) => Boolean(img.stagedMediaKey))).toBe(true);
    // Separate ranked candidates get separate staged uploads.
    expect(new Set(obs.images.map((image) => image.stagedMediaKey)).size).toBe(
      obs.images.length,
    );
    // Order-detail positions retain visible DOM photo/link proximity in monotonic text order.
    const positions = obs.positions ?? [];
    expect(positions.length).toBeGreaterThan(0);
    for (const [i, { offset }] of positions.entries()) {
      expect(offset).toBeGreaterThanOrEqual(positions[i - 1]?.offset ?? 0);
      expect(offset).toBeLessThanOrEqual(obs.text.length);
    }
    const kettleRef = obs.images.find((i) =>
      i.src.endsWith("/kettle.png"),
    )!.ref;
    const teaLinkRef = obs.links[0]!.ref;
    const sharedRef = obs.images.find((i) =>
      i.src.endsWith("/shared.png"),
    )!.ref;
    const [redRef, blueRef] = obs.images
      .filter((i) => i.src.endsWith("/cup.png"))
      .map((i) => i.ref);
    expect(positions.some((p) => p.ref === kettleRef)).toBe(true);
    expect(positions.some((p) => p.ref === teaLinkRef)).toBe(true);
    expect(positions.filter((p) => p.ref === sharedRef)).toHaveLength(2);
    expect(positions.filter((p) => p.ref === redRef)).toHaveLength(1);
    expect(positions.filter((p) => p.ref === blueRef)).toHaveLength(1);
    // Non-DOM og:image and collapsed photos stay out of visible text positions.
    const ogRef = obs.images[0]!.ref;
    const trayRef = obs.images.find((i) => i.src.endsWith("/tray.png"))!.ref;
    expect(positions.some((p) => p.ref === ogRef || p.ref === trayRef)).toBe(
      false,
    );

    // Evidence mode enforces the same disclosure privacy boundary on this layout.
    const tab = harness.context.pages().find((p) => p.url() === url)!;
    await tab
      .locator("details")
      .evaluate((details: HTMLDetailsElement) => (details.open = false));
    const evidenceBundle = await tab.evaluate(compactPageBundle, {
      text: 24_000,
      recipeHtml: 0,
      mode: "evidence" as const,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
    const serializedEvidence = JSON.stringify(evidenceBundle);
    for (const secret of [
      "PRIVATE_ARIA_SECRET",
      "PRIVATE_HIDDEN_SECRET",
      "PRIVATE_INPUT_SECRET",
      "PRIVATE_UNCONTROLLED_SECRET",
      "PRIVATE_DETAILS_INLINE_DISPLAY",
      "PRIVATE_DETAILS_DISPLAY_SECRET",
      "PRIVATE_DETAILS_VISIBILITY_SECRET",
      "PRIVATE_DETAILS_INERT_SECRET",
      "PRIVATE_LABEL_SECRET",
      "PRIVATE_FORM_SECRET",
      "PRIVATE_CHROME_SECRET",
      "PRIVATE_CARD_CHROME_SECRET",
      "PRIVATE_PANEL_INLINE_DISPLAY",
      "PRIVATE_PANEL_INLINE_VISIBILITY",
      "PRIVATE_PANEL_DISPLAY_SECRET",
      "PRIVATE_PANEL_VISIBILITY_SECRET",
      "PRIVATE_PANEL_INERT_SECRET",
      "PRIVATE_PANEL_LABEL_SECRET",
      "PRIVATE_PANEL_FORM_SECRET",
      "PRIVATE_PANEL_CHROME_SECRET",
      "private.png",
      "private-card.png",
      "private-display.png",
      "private-visibility.png",
      "private-inert.png",
      "panel-display.png",
      "panel-visibility.png",
      "panel-row-display.png",
      "panel-row-visibility.png",
      "panel-inert.png",
      "hidden.png",
      "promo.png",
    ]) {
      expect(serializedEvidence, secret).not.toContain(secret);
    }
    expect(
      evidenceBundle.evidenceDoc?.blocks.some(
        (b) => b.text.includes("Matcha Bowl") && b.collapsed === true,
      ),
    ).toBe(true);
    expect(
      evidenceBundle.evidenceDoc?.blocks.some(
        (b) => b.text.includes("Wooden Tray") && b.collapsed === true,
      ),
    ).toBe(true);
    expect(evidenceBundle.evidenceDoc?.images.map((i) => i.url)).toContain(
      "https://cdn.shop.example/assets/tray.png",
    );
  } finally {
    await harness.cleanup();
  }
});

test("product fields survive unrelated metadata without forwarding the tag collection", async ({
  page,
}) => {
  await page.setContent(`
    ${Array.from({ length: 42 }, (_, i) => `<meta property="og:extra${i}" content="unused">`).join("")}
    <meta property="og:title" content="Sample mug">
    <meta property="og:type" content="product">
    <meta property="og:image" content="https://fixture.test/mug.jpg?v=3">
    <meta property="product:retailer_item_id" content="MUG-1">
    <meta property="product:price:amount" content="12.50">
    <meta property="product:price:currency" content="CAD">
    <meta property="og:csrf_token" content="SYNTHETIC-SECRET">
  `);
  const result = await page.evaluate(compactPageBundle, {
    text: 24000,
    recipeHtml: 0,
    mode: "evidence" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(result).toMatchObject({
    title: "Sample mug",
    kind: "product",
    identifiers: { sku: "MUG-1" },
    candidateImageUrls: ["https://fixture.test/mug.jpg?v=3"],
  });
  expect(result).not.toHaveProperty("openGraph");
  expect(JSON.stringify(result)).not.toContain("SYNTHETIC-SECRET");
});

test("investigation keeps repeated photo positions without recognized order cards", async () => {
  const harness = await launch("consented");
  try {
    const { mock } = harness;
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const url = "https://store.example/orders/history";
    const { PNG } = await import("./mock-cubby.ts");
    await harness.context.route("https://cdn.shop.example/item.png", (route) =>
      route.fulfill({
        contentType: "image/png",
        body: PNG,
        headers: { "Access-Control-Allow-Origin": "*" },
      }),
    );
    await harness.serve(
      url,
      `<title>Orders</title><main><h1>Order history</h1></main>
      <script>for (const id of ["1001","1002"]) {
        document.querySelector("main").insertAdjacentHTML("beforeend",
          '<article>Order #SYN-'+id+' · Total $12.00 <a href="/products/'+id+'">View product details</a><img width="120" height="120" srcset="https://cdn.shop.example/item.png 2x" alt="Kettle"></article>');
      }</script>`,
    );
    queueRead(mock, url, "store.example");
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    const result = mock.results[0];
    if (result?.outcome !== "completed") throw Error("Missing history");
    const { kind, visibleOrders, positions, links, images } =
      result.observation;
    expect(kind).toBe("order_list");
    expect(visibleOrders).toBeUndefined();
    expect(images).toHaveLength(1);
    expect(links).toHaveLength(2);
    expect(positions?.map((p) => p.ref)).toEqual([
      links[0]?.ref,
      images[0]?.ref,
      links[1]?.ref,
      images[0]?.ref,
    ]);
    expect(positions?.every((p) => p.end === undefined)).toBe(true);
  } finally {
    await harness.cleanup();
  }
});

test("investigation order detail carries exact leaf listitem end boundaries without bleed", async () => {
  const harness = await launch("consented");
  try {
    const { mock } = harness;
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const detailUrl = "https://store.example/orders/SYN-9301";
    const listUrl = "https://store.example/orders";
    const { PNG } = await import("./mock-cubby.ts");
    await harness.context.route("https://cdn.shop.example/assets/**", (route) =>
      route.fulfill({
        contentType: "image/png",
        body: PNG,
        headers: { "Access-Control-Allow-Origin": "*" },
      }),
    );
    await harness.serve(
      detailUrl,
      `<!doctype html><html><head><meta charset="utf-8"><title>Order #SYN-9301</title></head><body><main>
        <h1>Order #SYN-9301</h1>
        <ul>
          <li>
            <img width="64" height="64" alt="Glass Kettle" src="https://cdn.shop.example/assets/kettle.png">
            <span>Glass Kettle</span>
            <span>$32.00</span>
          </li>
          <li>
            <span>Gift Wrap — $4.00</span>
          </li>
          <li>
            <img width="64" height="64" alt="Steel Infuser" src="https://cdn.shop.example/assets/infuser.png">
            <span>Steel Infuser $18.00</span></li><li><img width="64" height="64" alt="Flushless Lid" src="https://cdn.shop.example/assets/flushless.png"><span>Flushless Lid $6.00</span>
          </li>
          <li>
            <span>Label First</span>
            <img width="64" height="64" alt="Mid Photo" src="https://cdn.shop.example/assets/mid.png">
            <span>Mid Item — $12.00</span>
          </li>
          <li>
            <img width="64" height="64" alt="Outer Bundle" src="https://cdn.shop.example/assets/outer.png">
            <span>Outer Bundle — $50.00</span>
            <ul>
              <li>
                <img width="64" height="64" alt="Inner Part" src="https://cdn.shop.example/assets/inner.png">
                <span>Inner Part</span>
              </li>
            </ul>
          </li>
          <li>
            <img width="64" height="64" alt="Duo A" src="https://cdn.shop.example/assets/duo-a.png">
            <img width="64" height="64" alt="Duo B" src="https://cdn.shop.example/assets/duo-b.png">
            <span>Duo Pack — $20.00</span>
          </li>
          <li>
            <img width="64" height="64" alt="Sectioned Item" src="https://cdn.shop.example/assets/sectioned.png">
            <span>Sectioned Item</span>
            <section><span>Separate Section Note</span></section>
          </li>
          <li hidden>
            <img width="64" height="64" alt="Hidden Row" src="https://cdn.shop.example/assets/hidden-row.png">
            <span>Hidden Row — $9.00</span>
          </li>
          <li>
            <img style="display:none" width="64" height="64" alt="Hidden Photo" src="https://cdn.shop.example/assets/hidden.png">
            <span>Plain Unimaged Line</span>
          </li>
        </ul>
        <div role="list">
          <div role="listitem">
            <a href="/catalog/mug-1"><img width="64" height="64" alt="Ceramic Mug" src="https://cdn.shop.example/assets/mug.png"></a>
            <div><a href="/catalog/mug-1">Ceramic Mug</a></div>
            <div>$14.00</div>
          </div>
          <div role="listitem">
            <div>Next Unimaged Note</div>
          </div>
        </div>
        <div class="loose">
          <img width="64" height="64" alt="Loose Tray" src="https://cdn.shop.example/assets/loose.png">
          <span>Loose Tray — $11.00</span>
        </div>
        <table>
          <tr>
            <td><ul><li><img width="64" height="64" alt="Table Item" src="https://cdn.shop.example/assets/table-item.png"><span>Table Item $8.00</span></li></ul></td>
          </tr>
        </table>
        <p>Order total $175.00</p>
      </main></body></html>`,
    );
    await harness.serve(
      listUrl,
      `<!doctype html><html><head><meta charset="utf-8"><title>Order history</title></head><body><main>
        <h1>Order history</h1>
        <ul>
          <li>
            <img width="64" height="64" alt="Kettle History" src="https://cdn.shop.example/assets/kettle.png">
            <a href="/orders/SYN-9301">Order #SYN-9301</a>
            <span>Total $32.00</span>
          </li>
          <li>
            <img width="64" height="64" alt="Mug History" src="https://cdn.shop.example/assets/mug.png">
            <a href="/orders/SYN-9302">Order #SYN-9302</a>
            <span>Total $14.00</span>
          </li>
        </ul>
      </main></body></html>`,
    );

    queueRead(mock, listUrl, "store.example");
    queueRead(mock, detailUrl, "store.example");
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(2);

    // Order-list pages never carry end even on leaf <li> items.
    const list = mock.results[0];
    if (list?.outcome !== "completed") throw Error("Missing order list");
    expect(list.observation.kind).toBe("order_list");
    expect(list.observation.positions?.length).toBeGreaterThan(0);
    expect(
      list.observation.positions?.every((point) => point.end === undefined),
    ).toBe(true);

    const detail = mock.results[1];
    if (detail?.outcome !== "completed") throw Error("Missing detail");
    const obs = detail.observation;
    expect(obs.kind).toBe("order");
    const positions = obs.positions ?? [];
    const posForImage = (file: string) => {
      const ref = obs.images.find((img) => img.src.endsWith(`/${file}`))?.ref;
      return ref ? positions.find((p) => p.ref === ref) : undefined;
    };

    // Valid leaf <li> and role="listitem" preserve exact slices with no bleed.
    const kettle = posForImage("kettle.png")!;
    expect(kettle.end).toBeGreaterThan(kettle.offset);
    expect(obs.text.slice(kettle.offset, kettle.end)).toBe(
      "Glass Kettle $32.00",
    );

    const infuser = posForImage("infuser.png")!;
    expect(infuser.end).toBeGreaterThan(infuser.offset);
    expect(obs.text.slice(infuser.offset, infuser.end)).toBe(
      "Steel Infuser $18.00",
    );

    const mug = posForImage("mug.png")!;
    expect(mug.end).toBeGreaterThan(mug.offset);
    expect(obs.text.slice(mug.offset, mug.end)).toBe("Ceramic Mug\n$14.00");

    // Links carry positions where visible and never carry end.
    const mugLink = obs.links.find((l) => l.href.endsWith("/catalog/mug-1"));
    expect(mugLink).toBeDefined();
    const mugLinkPos = positions.find((item) => item.ref === mugLink!.ref);
    expect(mugLinkPos).toBeDefined();
    expect(mugLinkPos!.offset).toBeGreaterThanOrEqual(0);
    expect(mugLinkPos!.end).toBeUndefined();
    for (const link of obs.links) {
      for (const p of positions.filter((item) => item.ref === link.ref)) {
        expect(p.end).toBeUndefined();
      }
    }

    // Offset not at exact start, text-before-photo, nested, loose, table,
    // ambiguous multi-photo, and section-crossing items all omit end.
    for (const file of [
      "flushless.png",
      "mid.png",
      "outer.png",
      "inner.png",
      "duo-a.png",
      "duo-b.png",
      "sectioned.png",
      "loose.png",
      "table-item.png",
    ]) {
      const point = posForImage(file);
      expect(point, file).toBeDefined();
      expect(point?.end, file).toBeUndefined();
    }
    const flushless = posForImage("flushless.png")!;
    expect(obs.text.charAt(flushless.offset)).toBe("\n");

    // Hidden images and hidden list items stay excluded with no end.
    expect(posForImage("hidden.png")).toBeUndefined();
    expect(posForImage("hidden-row.png")).toBeUndefined();

    // Truncated bundle reads omit end.
    const tab = harness.context.pages().find((p) => p.url() === detailUrl)!;
    const truncatedBundle = await tab.evaluate(compactPageBundle, {
      text: 60,
      recipeHtml: 0,
      imageLimit: 40,
      mode: "investigation" as const,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
    expect(truncatedBundle.textCut).toBe(true);
    const kettleIndex = truncatedBundle.candidateImageUrls.findIndex((src) =>
      src.endsWith("/kettle.png"),
    );
    expect(kettleIndex).toBeGreaterThanOrEqual(0);
    const truncatedPositions = truncatedBundle.positions ?? [];
    const survivingKettle = truncatedPositions.find(
      (point) => "image" in point && point.image === kettleIndex,
    );
    expect(survivingKettle).toBeDefined();
    expect(survivingKettle!.offset).toBeGreaterThanOrEqual(0);
    expect(survivingKettle).not.toHaveProperty("end");
    expect(truncatedPositions.every((point) => !("end" in point))).toBe(true);
  } finally {
    await harness.cleanup();
  }
});

test("query order numbers require a complete printed identifier", async ({
  page,
}) => {
  await page.route("https://store.example/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<main>Order #SYN-100, also #SYN-101. OLD-SYN-102 SYN-103_2 <span hidden>SYN-104</span></main>",
    }),
  );
  await page.goto(
    "https://store.example/details?orderId=%FF&orderId=%2540abc&orderId=user%40example.org&orderId=abcdefghijklmnopqrstuvwxyz&orderId=SYN-10&orderId=SYN%2D101&order_id=SYN-102&order_id=SYN-103&order_number=SYN-104",
  );
  const bundle = await page.evaluate(compactPageBundle, {
    mode: "investigation" as const,
    text: 4000,
    recipeHtml: 0,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(bundle.queryOrderIds).toEqual([
    { value: "SYN-10", shown: false },
    { value: "SYN-101", shown: true },
    { value: "SYN-102", shown: false },
    { value: "SYN-103", shown: false },
    { value: "SYN-104", shown: false },
  ]);
});

const SIGN_IN = `<main><h1>Sign in</h1><p>${"Sign in to see your orders. ".repeat(30)}</p><input type="password"></main>`;

test("An explicit research handoff reuses the waiting tab and resumes only there", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const history = "https://shop.example.com/account/orders";
  const order = history + "/SYN-14";
  const landing = "https://shop.example.com/account";
  const challengeProof = history + "/SYN-16";
  const id = crypto.randomUUID();
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(
      order,
      '<title>Store</title><main><h1>Enter your email</h1><input type="email" autocomplete="username"></main>',
    );
    await harness.serve(
      challengeProof,
      "<title>Just a moment</title><main>Please wait.</main>",
    );
    await harness.serve(landing, "<main><h1>Account</h1></main>");
    await harness.serve(
      history,
      '<main><h1>Order history</h1><p>No orders yet.</p><input hidden type="password"></main>',
    );
    await connect(harness);
    queueRead(mock, order, "shop.example.com", {
      productResearch: true,
      productResearchHistory: history,
      skipImages: true,
    });
    if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]).toMatchObject({ errorCode: "login_required" });
    const pending = () => mock.callsTo(`research-handoffs/${id}/resume`);
    const orderTabs = () =>
      harness.worker.evaluate(
        async (url) =>
          (await chrome.tabs.query({}))
            .filter((tab) => tab.url === url)
            .map((tab) => ({ id: tab.id, active: tab.active })),
        order,
      );
    const [waiting] = await orderTabs();
    expect(waiting?.active).toBe(false);
    mock.queueResearchHandoff({
      id,
      openUrl: order,
      allowedProofUrls: [order, history, challengeProof],
    });
    if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
    await expect.poll(orderTabs).toEqual([{ id: waiting?.id, active: true }]);
    const handoff = harness.context
      .pages()
      .find((page) => page.url() === order);
    if (!handoff) throw new Error("Missing explicit handoff tab");
    expect(await handoff.locator("input[type=email]").count()).toBe(1);

    const otherTab = await harness.context.newPage();
    await otherTab.goto(history);
    await quiet(750);
    expect(pending()).toHaveLength(0);

    await handoff.goto(landing);
    await quiet(750);
    expect(pending()).toHaveLength(0);

    await handoff.goto(challengeProof);
    await quiet(750);
    expect(pending()).toHaveLength(0);

    await handoff.goto(history);
    await expect.poll(() => pending().length).toBe(1);
    expect(pending()[0]?.body).toEqual({ url: history });
    await handoff.reload();
    await quiet(750);
    expect(pending()).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

for (const [label, destination] of [
  [
    "store subdomain",
    "https://signin.shop.example.com/continue?session=synthetic",
  ],
  [
    "external identity host",
    "https://accounts.identity.example/continue?session=synthetic",
  ],
] as const) {
  test(`Product research reports sign-in on a ${label}`, async () => {
    const harness = await launch("consented");
    const { mock } = harness;
    const order = "https://shop.example.com/orders/SYN-17";
    try {
      mock.setConfig((config) => {
        config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      });
      await harness.context.route(order, (route) =>
        route.fulfill({ status: 302, headers: { location: destination } }),
      );
      await harness.serve(destination, SIGN_IN);
      queueRead(mock, order, "shop.example.com", {
        productResearch: true,
        skipImages: true,
      });
      await connect(harness);
      await expect.poll(() => mock.results.length).toBe(1);
      expect(mock.results[0]).toMatchObject({
        outcome: "failed",
        errorCode: "login_required",
      });
      expect(mock.results[0]).not.toHaveProperty("redirectOrigin");
      expect(mock.results[0]).not.toHaveProperty("observedUrl");
      await expect
        .poll(() =>
          harness.worker.evaluate(
            async (url) =>
              (await chrome.tabs.query({})).filter(
                (tab) => tab.url === url && !tab.active,
              ).length,
            destination,
          ),
        )
        .toBe(1);
    } finally {
      await harness.cleanup();
    }
  });
}

test("Product research reports only the HTTPS origin of an unfamiliar redirect and records activity without reading as Finished", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const order = "https://shop.example.com/orders/SYN-15";
  const destination =
    "https://unknown.example/continue/private-path?session=synthetic";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.context.route(order, (route) =>
      route.fulfill({
        status: 302,
        headers: { location: destination },
      }),
    );
    await harness.serve(destination, SIGN_IN);
    const runShortcode =
      "RUN-SYN25" as MockCubby["commands"][number]["runShortcode"];
    mock.runStatuses.set(runShortcode, {
      runShortcode,
      status: "failed",
      stage: null,
      summary: "The store redirected Chrome to another site.",
      steps: [],
      pendingIntervention: null,
      runUrl: `/runs/${runShortcode}`,
    });
    queueRead(mock, order, "shop.example.com", {
      runShortcode,
      productResearch: true,
      skipImages: true,
      storeName: "Example Supply",
      target: {
        kind: "product",
        shortcode: "PRD-SYN25",
        label: "Example Supply · Synthetic Kettle",
      },
    });
    const popup = await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]).toMatchObject({
      outcome: "failed",
      errorCode: "host_changed",
      redirectOrigin: "https://unknown.example",
    });
    expect(mock.results[0]).not.toHaveProperty("observedUrl");
    await expect
      .poll(() =>
        harness.context.pages().some((page) => page.url() === destination),
      )
      .toBe(false);

    // Failed background read is recorded in extension activity with store, subject, and plain token-free reason.
    const activity = await harness.worker.evaluate(async () => {
      const stored = await chrome.storage.local.get("activity");
      return (stored["activity"] ?? []) as {
        title: string;
        outcome: string;
        detail: string;
        entityShortcode?: string | null;
      }[];
    });
    expect(activity[0]).toMatchObject({
      title: "Example Supply · Synthetic Kettle",
      outcome: "failed",
      detail: "Redirected to unknown.example",
      entityShortcode: runShortcode,
    });
    expect(JSON.stringify(activity[0])).not.toContain("private-path");
    expect(JSON.stringify(activity[0])).not.toContain("session=synthetic");

    // Wait for RUN-SYN25's terminal status write (`markActiveRunTerminal`) to
    // settle in session storage before appending a synthetic Run, so a
    // concurrent read-modify-write from popup polling cannot overwrite it.
    await expect
      .poll(() =>
        harness.worker.evaluate(async (shortcode) => {
          const stored = await chrome.storage.session.get("activeRuns");
          const runs = Array.isArray(stored["activeRuns"])
            ? (stored["activeRuns"] as {
                runShortcode?: string;
                terminal?: boolean;
                terminalStatus?: string;
              }[])
            : [];
          return runs.some(
            (run) =>
              run.runShortcode === shortcode &&
              run.terminal === true &&
              run.terminalStatus === "failed",
          );
        }, runShortcode),
      )
      .toBe(true);

    // A terminal Run with missing status (404) never renders as "Finished" in the popup.
    await harness.worker.evaluate(async () => {
      const stored = await chrome.storage.session.get("activeRuns");
      const activeRuns = Array.isArray(stored["activeRuns"])
        ? stored["activeRuns"]
        : [];
      await chrome.storage.session.set({
        activeRuns: [
          ...activeRuns,
          {
            runShortcode: "RUN-SYN44",
            runUrl: "/runs/RUN-SYN44",
            targetLabel: "Example Supply · Missing Status",
            startedAt: Date.now() - 1_000,
            claimed: true,
            terminal: true,
          },
        ],
      });
    });
    await popup.reload();
    await expect(popup.locator("#captures")).toContainText(
      "Example Supply · Synthetic Kettle",
    );
    await expect(popup.locator("#captures")).toContainText("Couldn’t read");
    await expect(popup.locator("#captures")).toContainText(
      "Redirected to unknown.example",
    );
    await expect(popup.locator("#captures")).toContainText("Couldn’t finish");
    await expect(popup.locator("#captures")).toContainText(
      "Example Supply · Missing Status",
    );
    await expect(popup.locator("#captures")).toContainText("Couldn’t check");
    await expect(popup.locator("#captures")).not.toContainText("Finished");
  } finally {
    await harness.cleanup();
  }
});

test("purchase-repair read reports origin-only redirectOrigin on real host redirect and works with old-server claims", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const order = "https://shop.example.com/orders/SYN-16";
  const destination = "https://gateway.example/auth?token=secret-token";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.context.route(order, (route) =>
      route.fulfill({
        status: 302,
        headers: { location: destination },
      }),
    );
    await harness.serve(destination, "<main><h1>Gateway</h1></main>");
    // Simulate an older server claim (no `storeName`, plain `target.label`).
    queueRead(mock, order, "shop.example.com", {
      runShortcode:
        "RUN-SYN26" as MockCubby["commands"][number]["runShortcode"],
      target: {
        kind: "purchase",
        shortcode: "PUR-SYN26",
        label: "Order SYN-16",
      },
    });
    await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
    expect(mock.results[0]).toMatchObject({
      outcome: "failed",
      errorCode: "host_changed",
      redirectOrigin: "https://gateway.example",
    });
    const activity = await harness.worker.evaluate(async () => {
      const stored = await chrome.storage.local.get("activity");
      return (stored["activity"] ?? []) as {
        title: string;
        outcome: string;
        detail: string;
      }[];
    });
    expect(activity[0]).toMatchObject({
      title: "shop.example.com · Order SYN-16",
      outcome: "failed",
      detail: "Redirected to gateway.example",
    });
    expect(JSON.stringify(activity[0])).not.toContain("secret-token");
  } finally {
    await harness.cleanup();
  }
});

test("a sign-in page stays open for the member, one per site", async () => {
  const harness = await launch("consented");
  const { mock, worker } = harness;
  const shop = "https://shop.example.com";
  const openTabs = () =>
    worker.evaluate(async () =>
      (await chrome.tabs.query({}))
        .filter((tab) => tab.url?.startsWith("https://shop.example.com/"))
        .map(({ url, active }) => ({ url, active })),
    );
  const read = async (path: string) => {
    const done = mock.results.length;
    queueRead(mock, shop + path, "shop.example.com");
    if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length).toBe(done + 1);
    // The next claim waits for the runner, so this one has let go of its tab.
    await expect
      .poll(() =>
        worker.evaluate(async () =>
          Object.keys(await chrome.storage.session.get("runner")),
        ),
      )
      .toEqual([]);
    expect(mock.results[done]).toMatchObject({ errorCode: "login_required" });
  };
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    for (const path of ["/orders/1", "/orders/2", "/orders/3"])
      await harness.serve(shop + path, SIGN_IN);
    const popup = await connect(harness);
    await read("/orders/1");
    const waiting = [{ url: shop + "/orders/1", active: false }];
    await expect.poll(openTabs).toEqual(waiting);

    // A second Run at the same site leaves only the first tab.
    await read("/orders/2");
    await expect.poll(openTabs).toEqual(waiting);

    // Opening the site from the question shows that tab.
    const open = () =>
      popup.evaluate(
        (url) => chrome.runtime.sendMessage({ type: "open-url-tab", url }),
        shop + "/orders/2",
      );
    expect(await open()).toBe(true);
    expect(await openTabs()).toEqual([{ ...waiting[0], active: true }]);

    // Once the member moves on, that tab is theirs and the site opens anew.
    const tab = harness.context
      .pages()
      .find((page) => page.url() === shop + "/orders/1");
    await tab!.evaluate(() => history.pushState(null, "", "/account"));
    const urls = async () => new Set((await openTabs()).map(({ url }) => url));
    expect(await open()).toBe(true);
    await expect
      .poll(urls)
      .toEqual(new Set([shop + "/account", shop + "/orders/2"]));
    await read("/orders/3");
    await expect
      .poll(urls)
      .toEqual(
        new Set([shop + "/account", shop + "/orders/2", shop + "/orders/3"]),
      );
  } finally {
    await harness.cleanup();
  }
});

test("an open popup shows a Run Cubby started and the sign-in it left", async () => {
  const harness = await launch("consented");
  const { mock, worker } = harness;
  const run = "RUN-AAAA" as MockCubby["commands"][number]["runShortcode"];
  const list = "https://www.shop.example/orders";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    mock.runStatuses.set(run, {
      runShortcode: run,
      status: "running",
      stage: "investigating",
      summary: null,
      steps: [],
      pendingIntervention: null,
      runUrl: `/runs/${run}`,
    });
    await harness.serve(list, SIGN_IN);
    const popup = await connect(harness);
    const elsewhere = await visit(harness, "about:blank");
    await popupFor(popup, elsewhere);
    const waiting = popup.locator("#waiting");
    await expect(waiting).toBeHidden();
    queueRead(mock, list, "www.shop.example", {
      skipImages: true,
      target: {
        kind: "vendor_account",
        shortcode: "VAC-AAAA",
        label: "Synthetic shop",
      },
    });
    if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
    await expect(popup.locator("#latest-activity")).toHaveText(
      "Last: Working · Synthetic shop",
    );
    await expect(waiting).toContainText("shop.example needs you first");
    expect(
      await worker.evaluate(async () => {
        const { activeRuns } = await chrome.storage.session.get("activeRuns");
        return (activeRuns as { claimed?: boolean }[])[0]?.claimed;
      }),
    ).toBe(true);

    // The question of a Run speaks for its own site.
    const status = mock.runStatuses.get(run)!;
    status.pendingIntervention = {
      interventionId: "ask-1",
      taskId: "task-1",
      kind: "sign_in",
      prompt: "Sign in to the shop",
      openUrl: "https://account.shop.example/orders",
    };
    await popup.reload();
    await expect(popup.locator("#question-prompt")).toHaveText(
      "Sign in to the shop",
    );
    await expect(waiting).toBeHidden();
    status.pendingIntervention = null;
    status.status = "failed";
    await popup.reload();
    await expect(popup.locator("#latest-activity")).toHaveText(
      "Last: Couldn’t finish · Synthetic shop",
    );

    // The page that needs the member says so itself.
    const challenged = await visit(harness, list);
    await popupFor(popup, challenged);
    const answer = popup.locator("#answer-title");
    await expect(answer).toHaveText("This site needs you first");
    await expect(waiting).toBeHidden();
    // A complete order needs nothing from its site.
    const order = "https://www.shop.example/orders/1";
    await harness.serve(order, "<h1>Order</h1>");
    mock.contexts.set(order, {
      purchase: {
        shortcode: "PUR-SYN42",
        title: "Synthetic desk lamp",
        date: null,
        amount: 40.1,
        stage: "settled",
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
    const complete = await visit(harness, order);
    await popupFor(popup, complete);
    await expect(answer).toHaveText("This order is complete");
    await expect(waiting).toBeHidden();
    await popupFor(popup, elsewhere);
    await expect(waiting).toBeVisible();
    await challenged.close();
    await complete.close();

    // Another address of the same store finds the same tab.
    await waiting.getByRole("button", { name: "Open the site" }).click();
    const shopTabs = () =>
      worker.evaluate(async () =>
        (await chrome.tabs.query({}))
          .filter((tab) => tab.url?.includes("shop.example"))
          .map(({ url, active }) => ({ url, active })),
      );
    await expect.poll(shopTabs).toEqual([{ url: list, active: true }]);
    await elsewhere.bringToFront();
    await popup.evaluate(
      (url) => chrome.runtime.sendMessage({ type: "open-url-tab", url }),
      "https://account.shop.example/orders",
    );
    expect(await shopTabs()).toEqual([{ url: list, active: true }]);
  } finally {
    await harness.cleanup();
  }
});

test("a worker that stops while reporting a sign-in leaves its page open", async () => {
  const harness = await launch("consented");
  const { context, mock, worker } = harness;
  const url = "https://shop.example.com/orders/1";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await harness.serve(url, SIGN_IN);
    const popup = await connect(harness);
    await worker.evaluate(() => {
      const send = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        if (!/commands\/.*\/result$/u.test(String(input)))
          return send(input, init);
        void chrome.storage.session.set({ reporting: true });
        return new Promise(() => {});
      };
    });
    queueRead(mock, url, "shop.example.com");
    if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
    const session = (key: string) =>
      popup.evaluate(
        async (name) => (await chrome.storage.session.get(name))[name],
        key,
      );
    await expect.poll(() => session("reporting")).toBe(true);
    await stopWorker(harness, popup);
    const id = mock.config.grant.id;
    // The next worker tidies up what this one left before it answers.
    await popup.evaluate(
      (grantId) => chrome.runtime.sendMessage({ type: "check-now", grantId }),
      id,
    );
    expect(await session("runner")).toBeUndefined();
    expect(context.pages().map((page) => page.url())).toContain(url);
  } finally {
    await harness.cleanup();
  }
});

test("two stores on one shared platform each keep their sign-in page", async () => {
  const harness = await launch("consented");
  const { context, mock } = harness;
  const urls = ["/111111/account/orders", "/222222/account/orders"].map(
    (path) => "https://shopify.com" + path,
  );
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await connect(harness);
    for (const [index, url] of urls.entries()) {
      await harness.serve(url, SIGN_IN);
      queueRead(mock, url, "shopify.com");
      if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
      await expect.poll(() => mock.results.length).toBe(index + 1);
    }
    expect(mock.results).toMatchObject([
      { errorCode: "login_required" },
      { errorCode: "login_required" },
    ]);
    await quiet();
    expect(context.pages().map((page) => page.url())).toEqual(
      expect.arrayContaining(urls),
    );
  } finally {
    await harness.cleanup();
  }
});

test("a challenge probe and the full read agree on visible gates", async ({
  page,
}) => {
  const check = async (
    html: string,
    reason: "captcha" | "login_required" | null,
  ) => {
    await page.setContent(html);
    expect(await page.evaluate<PageProbe>(compactPageBundle)).toEqual({
      reason,
      url: page.url(),
    });
    const bundle = await page.evaluate(compactPageBundle, {
      mode: "investigation" as const,
      text: 4000,
      recipeHtml: 0,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
    expect(bundle.challenge).toBe(Boolean(reason));
    expect(bundle.challengeReason ?? null).toBe(reason);
  };
  await check("<title>Verify you are human</title>", "captcha");
  await check(
    "<p>Checking your browser before you go on. Your IP: 192.0.2.10</p>",
    "captcha",
  );
  await check(
    "<h1>Receipt</h1><p>Total $12</p><p>We are checking your browser for updates.</p>",
    null,
  );
  await check("<p>Verify your browser to download the invoice</p>", null);
  await check('<div hidden><input type="password"></div>', null);
  await check('<input type="password">', "login_required");
  await check(
    "<main>" + "Details ".repeat(80) + '</main><div data-sitekey="test"></div>',
    null,
  );
});

test("investigation lines follow rendered text while keeping title conflicts and split headings", async ({
  page,
}) => {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<main></main>" }),
  );
  await page.goto("https://fixture.test/catalog/cedar-bench");
  const read = async (html: string) => {
    await page.setContent(html);
    return page.evaluate(compactPageBundle, {
      mode: "investigation" as const,
      text: 4000,
      recipeHtml: 0,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
  };

  const generic = await read(
    `<title>Cedar Bench</title>
    <main><h1>Cedar Bench</h1><p>Weatherproof garden seating made from untreated cedar slats.</p></main>
    <aside aria-label="Recommended" inert><a href="/items/guide">Code to Order 10-20</a></aside>`,
  );
  expect(generic.kind).toBe("page");
  expect(generic.compactText).not.toContain("Code to Order 10-20");
  expect(generic.lines).toEqual([]);

  const conflict = await read(
    `<title>Order #SYN-1001</title>
    <main><h1>Receipt summary</h1><p>Order #SYN-1002</p><p>Order total: $24.00</p></main>`,
  );
  expect(conflict.title).toBe("Order #SYN-1001");
  expect(conflict.compactText).toContain("Order #SYN-1002");
  expect(conflict.lines).toContain("Order #SYN-1002");

  const split = await read(
    `<title>Order Details</title>
    <main><section><h1>Order</h1><p>Placed Oct 12, 2026</p><p>#SYN-1042</p><p>Order total: $32.00</p></section></main>`,
  );
  expect(split.lines).toContain("Order #SYN-1042");
});

const menuLinks = Array.from({ length: 60 }, (_, i) => {
  const name = "abcdefghij"[i % 10]! + "klmnop"[Math.floor(i / 10)]!;
  return `<div><a href="/c/topic-${name}">Topic ${name}</a></div>`;
}).join("");
const commandedLinks = async (page: Page, url: string) => {
  const { links } = await page.evaluate(
    compactPageBundle,
    bundleLimits(
      "investigation",
      { fields: {}, aliases: {}, implied: {} },
      url,
      "shop.example",
    ),
  );
  return links;
};
const itemRow = (href: string, attributes = "") =>
  `<div ${attributes}><div><a href="${href}">Sample Kettle</a></div><p>Qty 1</p><p>$10.00</p></div>`;

for (const [name, host, href, row = itemRow(href)] of [
  [
    "on another host of the store",
    "account",
    "https://shop.example/products/sample-kettle?variant=42",
  ],
  [
    "named with capitals and numbers",
    "www",
    "https://www.shop.example/p/Sample-Co-12-cup-Enamel-Stovetop-Kettle-00000000001234/100000001",
  ],
  [
    "named with repeated hyphens",
    "www",
    "https://www.shop.example/p/sample---enamel-stovetop-kettle--blue-/-/A-10000001",
  ],
  [
    "in a row with its own handler",
    "www",
    "https://www.shop.example/products/sample-kettle",
    itemRow(
      "https://www.shop.example/products/sample-kettle",
      'onclick="open()"',
    ),
  ],
  [
    "whose line prints the address's item number",
    "account",
    "https://www.shop.example/itm/358000000123",
    '<ul><li><a href="https://www.shop.example/itm/358000000123">Sample Kettle</a><p>Item number: 358000000123</p><p>$10.00</p></li></ul>',
  ],
] as const)
  test(`one order keeps its listing ${name}, past a long menu`, async ({
    page,
  }) => {
    const url = `https://${host}.shop.example/orders/100200`;
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<title>Order</title>${menuLinks}<main><h1>Order #: 100200</h1>${row}<p>Thank you for your order</p><p>2026-04-12 Delivered</p><p>Total $10.00</p></main>`,
      }),
    );
    await page.goto(url);
    const links = await commandedLinks(page, url);
    expect(links.slice(0, BROWSER_COMMAND_MAX_LINKS)).toContainEqual(
      expect.objectContaining({ href, text: "Sample Kettle" }),
    );
    expect(safeOrderDetailUrl(href, url, undefined, "shop.example")).toBe(true);
  });

test("a long order keeps its way back to the order history", async ({
  page,
}) => {
  const url = "https://www.shop.example/orders/100200";
  const rows = Array.from({ length: 45 }, (_, i) =>
    itemRow(
      `/products/sample-kettle-${"abcdefghi"[i % 9]!}${"klmno"[Math.floor(i / 9)]!}`,
    ),
  ).join("");
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<title>Order</title><main><h1>Order #100200</h1>${rows}<div><p>Total $450.00</p><a href="/account/orders">Order history</a><a href="/orders/100200?page=2">Page 2</a></div></main>`,
    }),
  );
  await page.goto(url);
  const links = await commandedLinks(page, url);
  const sent = links.slice(0, BROWSER_COMMAND_MAX_LINKS);
  expect(sent.map((link) => link.text)).toEqual(
    expect.arrayContaining(["Order history", "Page 2"]),
  );
  expect(sent.filter((link) => link.text === "Sample Kettle").length).toBe(45);
});

test("one order still refuses links that are not the store's listings", async ({
  page,
}) => {
  const url = "https://account.shop.example/orders/100200";
  const refused = [
    "https://other.example/products/sample-kettle",
    "https://shop.example.other.example/products/sample-kettle",
    "https://shop.example:8443/products/sample-kettle",
    "https://shop.example/orders/show?orderId=100201",
    "https://shop.example/products/sample-kettle?token=secret",
    "https://shop.example/share/AbCdEfGh1234567890AbCdEfGh",
    "https://shop.example/share/AbCdEf-GhIjKl-MnOpQr-StUvWx",
    "https://shop.example/share/550e8400-e29b-41d4-a716-446655440000",
    "https://shop.example/share/deadbeef-cafe-4123-89ab-123456789012",
    "https://shop.example/share/AbCdef-GhIjkl-MnOpqr-StUvwx-YzAbcd",
    "https://shop.example/share/XKCDQWERTYUI-ASDFGHJKLZXC",
    "https://shop.example/share/receipt_a1b2_c3d4_e5f6_g7h8.html",
    "https://shop.example/orders/100201",
    "https://shop.example/%6Frders/100201",
    "https://shop.example/order-details/100201",
    "https://orders.shop.example/100201",
    "https://m.logout.shop.example/done",
    "https://returns-portal.shop.example/100200",
    "https://shop.example/my-account/view-order/100201",
    "https://shop.example/order_details/100201",
    "https://shop.example/cart/remove/sample-kettle",
  ];
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<title>Order</title><main><h1>Order #100200</h1>${refused.map((href) => itemRow(href)).join("")}
      <ul><li><a href="https://www.shop.example/view/100000201">Sample Kettle</a><p>Order 100000201</p></li>
      <li><a href="https://www.shop.example/view/100000202">Sample Kettle</a><p>Item number: 1000002021</p></li>
      <li>1 item <a href="https://www.shop.example/view/100000203">Order #100000203</a></li>
      <li><p>Sample Kettle</p><p>SKU 100000204</p><a href="https://www.shop.example/archive/100000204">Archive item</a></li>
      <li><a href="https://www.shop.example/archive/100000205">Archive item #100000205</a></li></ul>
      <div><a href="/products/sample-kettle" onclick="buy()">Sample Kettle</a><p>$10.00</p></div></main>`,
    }),
  );
  await page.goto(url);
  const links = await commandedLinks(page, url);
  expect(links.map((link) => link.href)).toEqual([]);
});

test("Cubby names the site an order's listings may be on", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  const listing = "https://shop.example/products/sample-kettle";
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await connect(harness);
    for (const [index, listingDomain] of [
      "shop.example",
      "account.shop.example",
    ].entries()) {
      const url = `https://account.shop.example/orders/10020${index}`;
      await harness.serve(
        url,
        `<title>Order</title><main><h1>Order #10020${index}</h1><p>Placed Oct 12, 2026</p>${itemRow(listing)}<p>Order total $10.00</p></main>`,
      );
      queueRead(mock, url, "account.shop.example", { listingDomain });
      if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
      await expect
        .poll(() => mock.results.length, { timeout: 20_000 })
        .toBe(index + 1);
    }
    expect(
      mock.results.map(
        (result) =>
          result.outcome === "completed" &&
          result.observation.links.map((link) => link.href),
      ),
    ).toEqual([[listing], []]);
  } finally {
    await harness.cleanup();
  }
});
