import { expect, test, type Page } from "@playwright/test";

import { connect, fireAlarm, launch, PNG, type Harness } from "./harness.ts";

const SHOP = "https://shop.example";
const SECOND = "https://second.example";
const ORDER = `${SHOP}/orders/1`;
const SECOND_ORDER = `${SECOND}/orders/2`;
const ICON_LINK = `<link rel="icon" href="/site-icon.png">`;
const SIGN_IN = `<!doctype html><head><meta charset="utf-8">${ICON_LINK}<title>Sign in</title></head><body><main><h1>Sign in</h1><p>${"Sign in to see your orders. ".repeat(30)}</p><input type="password"></main></body>`;
const ACCOUNT = `<!doctype html><head><meta charset="utf-8">${ICON_LINK}<title>Your orders</title></head><body><main><h1>Your orders</h1><p>${"Synthetic order history. ".repeat(30)}</p></main></body>`;
const STRICT_CSP =
  "default-src 'none'; img-src https:; style-src 'none'; script-src 'none'; require-trusted-types-for 'script'";

type Run = Harness["mock"]["commands"][number]["runShortcode"];

async function overlayInfo(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", {
      depth: -1,
      pierce: true,
    });
    const all = (node: typeof root): (typeof root)[] => [
      node,
      ...[...(node.children ?? []), ...(node.shadowRoots ?? [])].flatMap(all),
    ];
    const host = all(root).find((node) => node.nodeName === "CUBBY-READING");
    if (!host) return null;
    const nodes = all(host);
    const frame = nodes.find(
      (node) => node.nodeName === "DIV" && node.attributes?.includes("frame"),
    );
    const p = nodes.find((node) => node.nodeName === "P");
    const toneIdx = frame?.attributes?.indexOf("data-tone") ?? -1;
    const tone = toneIdx >= 0 ? frame?.attributes?.[toneIdx + 1] : undefined;
    const text = p
      ? (
          await cdp.send("DOM.getOuterHTML", { backendNodeId: p.backendNodeId })
        ).outerHTML.replace(/<[^>]*>/gu, "")
      : "";
    const link = nodes.find((node) => node.nodeName === "A");
    const purpose = nodes.find((node) => node.attributes?.includes("purpose"));
    if (tone === "waiting")
      return {
        tone,
        text,
        why: purpose?.children?.[0]?.children?.[0]?.nodeValue,
        href: link?.attributes?.[link.attributes.indexOf("href") + 1],
      };
    return { tone, text };
  } finally {
    await cdp.detach();
  }
}

const faviconState = (page: Page) =>
  page.evaluate(() => {
    const links = [
      ...document.head.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'),
    ];
    return {
      cubby: links.some((el) => el.hasAttribute("data-cubby-favicon")),
      hrefs: links.map((el) => el.getAttribute("href") ?? ""),
    };
  });

test("tab group alerts with emoji/orange/auto-expand, updates favicons and toolbar badge, and confirms sign-in without ghost groups", async () => {
  const harness = await launch("consented", { notices: true });
  const { context, mock, worker } = harness;
  try {
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const pages = new Map([["/orders/1", SIGN_IN]]);
    await context.route(`${SHOP}/**`, (route) => {
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({
        contentType: "text/html",
        body: pages.get(path) ?? ACCOUNT,
      });
    });
    await harness.serve(SECOND_ORDER, SIGN_IN);
    await connect(harness);

    const startRun = (code: string) => {
      const run = code as Run;
      mock.runStatuses.set(run, {
        runShortcode: run,
        status: "running",
        stage: "investigating",
        summary: null,
        steps: [],
        pendingIntervention: null,
        runUrl: `/runs/${run}`,
      });
      return mock.runStatuses.get(run)!;
    };
    const readCommand = async (
      code: string,
      url: string,
      productResearch = false,
    ) => {
      const done = mock.results.length;
      mock.commands.push({
        id: crypto.randomUUID(),
        runShortcode: code as Run,
        kind: "read",
        ...(productResearch && { productResearch: true, skipImages: true }),
        url,
        expectedHost: new URL(url).hostname,
        sectionHint: null,
        claimToken: crypto.randomUUID(),
        claimExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
      await expect
        .poll(() => mock.results.length, { timeout: 15_000 })
        .toBe(done + 1);
    };
    const groups = () =>
      worker.evaluate(async () =>
        ((await chrome.tabGroups.query?.({})) ?? []).map(
          ({ id, title, color, collapsed }) => ({
            id,
            title,
            color,
            collapsed,
          }),
        ),
      );
    const globalBadge = () =>
      worker.evaluate(() => chrome.action.getBadgeText({}));

    const first = startRun("RUN-AAAA");
    await readCommand("RUN-AAAA", ORDER, true);
    const shopTab = context
      .pages()
      .find((page) => page.url().startsWith(SHOP))!;

    // Before Cubby asks, the group stays quiet green and collapsed.
    await expect.poll(groups).toEqual([
      expect.objectContaining({
        title: "Cubby",
        color: "green",
        collapsed: true,
      }),
    ]);
    const groupId = (await groups())[0]!.id;

    // Once Cubby asks for sign-in, the group flips to orange ⚠️ Cubby and expands.
    first.status = "completed";
    first.pendingIntervention = {
      interventionId: "ask-1",
      taskId: "task-1",
      kind: "sign_in",
      prompt: "Sign in",
      openUrl: null,
    };
    await fireAlarm(harness, "cubby-tasks");

    await expect.poll(groups).toEqual([
      {
        id: groupId,
        title: "⚠️ Cubby",
        color: "orange",
        collapsed: false,
      },
    ]);
    await expect.poll(globalBadge).toBe("!");
    await expect
      .poll(() => overlayInfo(shopTab))
      .toEqual({
        tone: "waiting",
        why: "Checking product details against your order",
        href: expect.stringMatching(/\/runs\/RUN-AAAA$/u),
        text: "Sign in and Cubby will continue",
      });
    await expect
      .poll(() => faviconState(shopTab))
      .toEqual({
        cubby: true,
        hrefs: [expect.stringContaining("ce4907")],
      });

    // If the member collapses the alert group manually, later polls respect it.
    await worker.evaluate(
      (id) => chrome.tabGroups.update?.(id, { collapsed: true }),
      groupId,
    );
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(groups).toEqual([
      {
        id: groupId,
        title: "⚠️ Cubby",
        color: "orange",
        collapsed: true,
      },
    ]);

    // A second waiting site joins the same group (zero duplicate groups) and bumps badge to "2".
    const second = startRun("RUN-BBBB");
    await readCommand("RUN-BBBB", SECOND_ORDER);
    second.pendingIntervention = {
      interventionId: "ask-2",
      taskId: "task-2",
      kind: "sign_in",
      prompt: "Sign in",
      openUrl: SECOND_ORDER,
    };
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(groups).toHaveLength(1);
    expect((await groups())[0]!.id).toBe(groupId);
    await expect.poll(globalBadge).toBe("2");

    // Passing sign-in on shop.example flashes the green resumed toast and restores its favicon.
    pages.set("/orders/1", ACCOUNT);
    await shopTab.reload();
    await expect
      .poll(() => overlayInfo(shopTab))
      .toEqual({
        tone: "done",
        text: "Signed in — Cubby is continuing",
      });
    await expect
      .poll(() => faviconState(shopTab))
      .toEqual({
        cubby: false,
        hrefs: ["/site-icon.png"],
      });
    await expect.poll(globalBadge).toBe("!");
    await expect
      .poll(() => mock.callsTo("runs/RUN-AAAA/intervention"))
      .toHaveLength(1);

    // Clearing the second wait restores the group to green "Cubby" and clears the badge.
    second.status = "cancelled";
    second.pendingIntervention = null;
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(groups).toEqual([
      expect.objectContaining({
        id: groupId,
        title: "Cubby",
        color: "green",
      }),
    ]);
    await expect.poll(globalBadge).toBe("");
  } finally {
    await harness.cleanup();
  }
});

test("working read shows ⏳ Cubby group, toolbar badge, live phase and favicon, including on strict CSP", async () => {
  const harness = await launch("consented");
  const { context, mock, worker } = harness;
  let releasePhoto = () => {};
  const photoHeld = new Promise<void>((resolve) => (releasePhoto = resolve));
  try {
    const productUrl = `${SHOP}/products/kettle`;
    const normalUrl = `${SHOP}/products/normal`;
    const photoUrl = `${SHOP}/img/kettle.png`;
    const strictUrl = `${SHOP}/products/strict`;
    await harness.serve(
      productUrl,
      `<!doctype html><head><meta charset="utf-8">${ICON_LINK}<title>Kettle</title><meta property="og:type" content="product"><meta property="og:title" content="Kettle"><meta property="og:image" content="${photoUrl}"></head><body><main><h1>Kettle</h1><p>Price $19.99</p><img src="${photoUrl}" alt="Kettle"></main></body>`,
    );
    await harness.serve(
      normalUrl,
      `<!doctype html><head><meta charset="utf-8">${ICON_LINK}<title>Normal</title></head><body><main><h1>Normal</h1></main></body>`,
    );
    await context.route(photoUrl, async (route) => {
      await photoHeld;
      await route.fulfill({ contentType: "image/png", body: PNG });
    });
    await context.route(strictUrl, (route) =>
      route.fulfill({
        contentType: "text/html",
        headers: { "content-security-policy": STRICT_CSP },
        body: `<!doctype html><head><meta charset="utf-8">${ICON_LINK}<title>Strict</title></head><body><main><h1>Strict</h1></main></body>`,
      }),
    );
    const options = await connect(harness);

    // 1. Background Run command holds while loading/staging photo -> ⏳ Cubby · <store> + toolbar "…" + green working favicon.
    mock.commands.push({
      id: crypto.randomUUID(),
      runShortcode: "RUN-CCCC" as Run,
      kind: "read",
      url: productUrl,
      expectedHost: "shop.example",
      storeName: "Example Supply",
      target: {
        kind: "product",
        shortcode: "PRD-SYN22",
        label: "Example Supply · Kettle",
      },
      sectionHint: null,
      claimToken: crypto.randomUUID(),
      claimExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    if (mock.doorbell.ring() === 0) await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => context.pages().some((page) => page.url() === productUrl))
      .toBe(true);
    const bgTab = context.pages().find((page) => page.url() === productUrl)!;

    await expect
      .poll(() =>
        worker.evaluate(async () =>
          ((await chrome.tabGroups.query?.({})) ?? []).map(
            ({ title, color }) => ({
              title,
              color,
            }),
          ),
        ),
      )
      .toEqual([{ title: "⏳ Cubby · Example Supply", color: "green" }]);
    await expect
      .poll(() => worker.evaluate(() => chrome.action.getBadgeText({})))
      .toBe("…");
    await expect
      .poll(() => faviconState(bgTab))
      .toEqual({
        cubby: true,
        hrefs: [expect.stringContaining("0d7d45")],
      });
    releasePhoto();
    await expect.poll(() => mock.results.length, { timeout: 15_000 }).toBe(1);
    await expect
      .poll(() =>
        worker.evaluate(async () =>
          ((await chrome.tabGroups.query?.({})) ?? []).map(
            ({ title, color }) => ({
              title,
              color,
            }),
          ),
        ),
      )
      .toEqual([{ title: "Cubby", color: "green" }]);
    await expect
      .poll(() => worker.evaluate(() => chrome.action.getBadgeText({})))
      .toBe("");

    // Multi-store and old-server fallback formatting for the Cubby tab group title.
    const formatted = await options.evaluate(async () => {
      const { formatTabGroupTitle } = (await import(
        chrome.runtime.getURL("tab-presence.js")
      )) as typeof import("../src/tab-presence.ts");
      return {
        idle: formatTabGroupTitle("idle", ["Example Supply"]),
        alert: formatTabGroupTitle("alert", ["Example Supply"]),
        noStore: formatTabGroupTitle("working", []),
        oneStore: formatTabGroupTitle("working", ["Example Supply"]),
        dedupSameStore: formatTabGroupTitle("working", [
          "Example Supply",
          "example supply",
        ]),
        multiStore: formatTabGroupTitle("working", [
          "Second Store",
          "Example Supply",
          "Third Store",
        ]),
      };
    });
    expect(formatted).toEqual({
      idle: "Cubby",
      alert: "⚠️ Cubby",
      noStore: "⏳ Cubby",
      oneStore: "⏳ Cubby · Example Supply",
      dedupSameStore: "⏳ Cubby · Example Supply",
      multiStore: "⏳ Cubby · Example Supply +2",
    });

    // 2. Manual PageRead phase update & favicon restore + strict CSP preservation.
    const normal = await context.newPage();
    await normal.goto(normalUrl);
    const strict = await context.newPage();
    await strict.goto(strictUrl);
    const [normalId, strictId] = await options.evaluate(
      async ([u1, u2]) => {
        const tabs = await chrome.tabs.query({});
        return [
          tabs.find((t) => t.url === u1)!.id!,
          tabs.find((t) => t.url === u2)!.id!,
        ];
      },
      [normalUrl, strictUrl] as const,
    );

    await options.evaluate(async (tabId) => {
      const { PageRead } = (await import(
        chrome.runtime.getURL("page-overlay.js")
      )) as typeof import("../src/page-overlay.ts");
      (
        globalThis as { __testRead?: InstanceType<typeof PageRead> }
      ).__testRead = new PageRead().show(tabId);
    }, normalId);
    await expect
      .poll(() => overlayInfo(normal))
      .toEqual({
        tone: "reading",
        text: "Cubby is reading this page",
      });
    await expect
      .poll(() => faviconState(normal))
      .toEqual({
        cubby: true,
        hrefs: [expect.stringContaining("0d7d45")],
      });

    await options.evaluate(() => {
      (
        globalThis as { __testRead?: { setPhase(label: string): void } }
      ).__testRead?.setPhase("Saving photos…");
    });
    await expect
      .poll(() => overlayInfo(normal))
      .toEqual({
        tone: "reading",
        text: "Saving photos…",
      });
    await options.evaluate(async () => {
      await (
        globalThis as { __testRead?: { end(): Promise<void> } }
      ).__testRead?.end();
    });
    await expect.poll(() => overlayInfo(normal)).toBeNull();
    await expect
      .poll(() => faviconState(normal))
      .toEqual({
        cubby: false,
        hrefs: ["/site-icon.png"],
      });

    // Strict CSP (`img-src https:`) keeps the original favicon untouched.
    await options.evaluate(async (tabId) => {
      const { PageRead } = (await import(
        chrome.runtime.getURL("page-overlay.js")
      )) as typeof import("../src/page-overlay.ts");
      (
        globalThis as { __strictRead?: InstanceType<typeof PageRead> }
      ).__strictRead = new PageRead().show(tabId);
    }, strictId);
    await expect
      .poll(() => overlayInfo(strict))
      .toEqual({
        tone: "reading",
        text: "Cubby is reading this page",
      });
    await strict.waitForTimeout(400);
    const strictTabFavicon = await options.evaluate(
      async (id) =>
        (
          (await chrome.tabs.get(id)) as chrome.tabs.Tab & {
            favIconUrl?: string;
          }
        ).favIconUrl ?? "",
      strictId,
    );
    expect(strictTabFavicon).toContain("data:image/svg+xml");
    await options.evaluate(async () => {
      await (
        globalThis as { __strictRead?: { end(): Promise<void> } }
      ).__strictRead?.end();
    });
    await expect
      .poll(() => faviconState(strict))
      .toEqual({
        cubby: false,
        hrefs: ["/site-icon.png"],
      });
  } finally {
    releasePhoto();
    await harness.cleanup();
  }
});
