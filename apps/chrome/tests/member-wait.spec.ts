import { expect, test, type Page } from "@playwright/test";

import { connect, fireAlarm, launch, quiet, type Harness } from "./harness.ts";

const SHOP = "https://shop.example";
const ORDER = `${SHOP}/orders/1`;
const SIGN_IN = `<title>Sign in</title><main><h1>Sign in</h1><p>${"Sign in to see your orders. ".repeat(30)}</p><input type="password"></main>`;
const CHECK = `<title>Just a moment...</title><main><h1>Verify you are human</h1><p>${"Complete the security check to go on. ".repeat(30)}</p><div class="g-recaptcha"></div></main>`;
const ACCOUNT = `<title>Your orders</title><main><h1>Your orders</h1><p>${"Synthetic order history. ".repeat(30)}</p></main>`;

const HOME = `<title>Synthetic shop</title><main><h1>Welcome</h1><p>${"Synthetic things for the home. ".repeat(30)}</p></main>`;
const ORDERS = `<title>Order history</title><main><h1>Order history</h1>${[1, 2, 3].map((id) => `<article><h2>Order #SYN-100${id}</h2><p>Placed December ${id}, 2026</p><p>Total $1${id}.00</p><a href="/orders/SYN-100${id}">View order details</a></article>`).join("")}</main>`;

type Run = Harness["mock"]["commands"][number]["runShortcode"];
type Kind = "sign_in" | "captcha";
type Listener = { dispatch(id: string): void };
type WorkerNotices = typeof globalThis & {
  created: { id: string; title: string; message: string }[];
};

/** What the pill says, seen past the closed shadow root as no page can. */
async function pill(page: Page) {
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
    const { outerHTML } = await cdp.send("DOM.getOuterHTML", {
      backendNodeId: all(host).find((node) => node.nodeName === "P")!
        .backendNodeId,
    });
    return {
      text: outerHTML.replace(/<[^>]*>/gu, ""),
      buttons: all(host).filter((node) => node.nodeName === "BUTTON").length,
    };
  } finally {
    await cdp.detach();
  }
}
/** A tab the browser opened is a page here only a little later. */
type Shown = Page | (() => Page | undefined);
const says = (page: Shown, text: string) =>
  expect
    .poll(async () => {
      const shown = typeof page === "function" ? page() : page;
      return shown ? pill(shown).catch(() => null) : null;
    })
    .toEqual({ text, buttons: 0 });
const saysNothing = (page: Page) =>
  expect.poll(() => pill(page).catch(() => "moving")).toBeNull();

/** A shop, a Run that wants its page, and every notice Cubby makes. */
async function waiting(body: string) {
  const harness = await launch("consented", { notices: true });
  const { context, mock, worker } = harness;
  mock.setConfig((config) => {
    config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
  });
  const pages = new Map([["/orders/1", body]]);
  await context.route(`${SHOP}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    return route.fulfill({
      contentType: "text/html",
      body: pages.get(path) ?? ACCOUNT,
    });
  });
  await worker.evaluate(() => {
    const kept = globalThis as WorkerNotices;
    kept.created = [];
    const { notifications } = chrome;
    const create = notifications!.create.bind(notifications);
    notifications!.create = (id, options) => {
      kept.created.push({ id, title: options.title, message: options.message });
      return create(id, options);
    };
  });
  const options = await connect(harness);
  const start = (code: string) => {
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
  /** Hands the Run's page to the browser, which finds it needs the member. */
  const read = async (code: string, url = ORDER) => {
    const done = mock.results.length;
    mock.commands.push({
      id: crypto.randomUUID(),
      runShortcode: code as Run,
      kind: "read",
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
    return mock.results[done]!;
  };
  const asks = (kind: Kind, id: string, openUrl = ORDER) => ({
    interventionId: id,
    taskId: `task-${id}`,
    kind,
    prompt: "Synthetic question",
    openUrl,
  });
  const check = () => fireAlarm(harness, "cubby-tasks");
  const created = () =>
    worker.evaluate(() => (globalThis as WorkerNotices).created);
  const open = () =>
    worker.evaluate(async () => {
      const { getAll } = chrome.notifications as unknown as {
        getAll(): Promise<Record<string, true>>;
      };
      return Object.keys(await getAll());
    });
  const answers = () =>
    [...mock.runStatuses.keys()].flatMap((code) =>
      mock.callsTo(`runs/${code}/intervention`),
    );
  /** The address and state of every tab at the shop. */
  const tabs = () =>
    worker.evaluate(async () =>
      (await chrome.tabs.query({}))
        .filter((tab) => tab.url?.startsWith("https://shop.example/"))
        .map(({ url, active }) => ({ url, active })),
    );
  const waits = () =>
    worker.evaluate(
      async () =>
        ((await chrome.storage.session.get("memberWaits"))["memberWaits"] ??
          []) as { run: string }[],
    );
  /** Keeps Cubby's answer about `code` back until the result is called. */
  const holdStatus = (code: string) => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    mock.held.set(`runs/${code}`, { until });
    return () => {
      mock.held.delete(`runs/${code}`);
      release();
    };
  };
  const shopTab = () =>
    context.pages().find((page) => page.url().startsWith(SHOP))!;
  return {
    ...harness,
    options,
    pages,
    start,
    read,
    asks,
    check,
    created,
    open,
    answers,
    tabs,
    waits,
    holdStatus,
    shopTab,
  };
}

test("a Run that waits gives one notice, and none once the wait is over", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const first = shop.start("RUN-AAAA");
    const second = shop.start("RUN-BBBB");
    expect(await shop.read("RUN-AAAA")).toMatchObject({
      errorCode: "login_required",
    });
    // The Run has not asked, so nothing is needed yet.
    await shop.check();
    await quiet();
    expect(await shop.created()).toEqual([]);
    expect(await pill(shop.shopTab())).toBeNull();

    first.pendingIntervention = shop.asks("sign_in", "ask-1");
    await shop.check();
    await expect.poll(shop.open).toHaveLength(1);
    await says(shop.shopTab, "Sign in and Cubby will continue");
    expect(await shop.created()).toEqual([
      expect.objectContaining({
        title: "shop.example needs you first",
        message: "Sign in and Cubby will continue",
      }),
    ]);

    // Later checks, a reload and a second Run at the same page stay quiet.
    await shop.shopTab().reload();
    await says(shop.shopTab, "Sign in and Cubby will continue");
    await shop.read("RUN-BBBB");
    second.pendingIntervention = shop.asks("sign_in", "ask-2");
    await shop.check();
    await quiet();
    expect(await shop.created()).toHaveLength(1);

    // One Run has its answer, the other still waits in that tab.
    first.pendingIntervention = null;
    await shop.check();
    await quiet();
    expect(await shop.open()).toHaveLength(1);
    second.status = "cancelled";
    second.pendingIntervention = null;
    await shop.check();
    await expect.poll(shop.open).toEqual([]);
    await saysNothing(shop.shopTab());

    // A result is no reason to disturb the member, a new question is.
    first.status = "completed";
    await shop.check();
    await quiet();
    expect(await shop.created()).toHaveLength(1);
    expect(shop.answers()).toEqual([]);
    const third = shop.start("RUN-CCCC");
    await shop.read("RUN-CCCC");
    third.pendingIntervention = shop.asks("sign_in", "ask-3");
    await shop.check();
    await expect.poll(shop.open).toHaveLength(1);
    expect(await shop.created()).toHaveLength(2);

    await shop.options
      .getByRole("button", { name: "Disable this browser" })
      .click();
    await shop.options.getByRole("button", { name: "Yes, disable" }).click();
    await expect.poll(shop.waits).toEqual([]);
    await expect.poll(shop.open).toEqual([]);
    await saysNothing(shop.shopTab());
  } finally {
    await shop.cleanup();
  }
});

test("a pressed notice shows the tab that waits, or opens its page again", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const run = shop.start("RUN-AAAA");
    await shop.read("RUN-AAAA");
    run.pendingIntervention = shop.asks("sign_in", "ask-1");
    await shop.check();
    await expect.poll(shop.open).toHaveLength(1);
    const [id] = await shop.open();
    const press = (notice: string) =>
      shop.worker.evaluate((id) => {
        const { onClicked } = chrome.notifications!;
        (onClicked as unknown as Listener).dispatch(id);
      }, notice);
    const { tabs } = shop;
    expect(await tabs()).toEqual([{ url: ORDER, active: false }]);
    // Also when the member is a step further than where Cubby stopped.
    await shop.shopTab().evaluate(() => history.pushState(null, "", "/login"));
    await press(id!);
    const step = { url: `${SHOP}/login`, active: true };
    await expect.poll(tabs).toEqual([step]);
    await expect.poll(shop.open).toEqual([]);

    // The member closed that tab. The page they open goes on for it.
    await shop.shopTab().close();
    await press(id!);
    await expect.poll(tabs).toEqual([{ url: ORDER, active: true }]);
    await says(shop.shopTab, "Sign in and Cubby will continue");
    expect(await shop.created()).toHaveLength(1);
    shop.pages.set("/orders/1", ACCOUNT);
    await shop.shopTab().reload();
    await expect.poll(() => shop.answers().length).toBe(1);
  } finally {
    await shop.cleanup();
  }
});

for (const { kind, body, code, text } of [
  {
    kind: "sign_in" as const,
    body: SIGN_IN,
    code: "login_required",
    text: "Sign in and Cubby will continue",
  },
  {
    kind: "captcha" as const,
    body: CHECK,
    code: "captcha",
    text: "Complete the check and Cubby will continue",
  },
])
  test(`Cubby goes on by itself once the page is past its ${kind}`, async () => {
    const shop = await waiting(body);
    try {
      const run = shop.start("RUN-AAAA");
      expect(await shop.read("RUN-AAAA")).toMatchObject({ errorCode: code });
      run.pendingIntervention = shop.asks(kind, "ask-1");
      await shop.check();
      await says(shop.shopTab, text);
      const tab = shop.shopTab();

      // Steps in between, on the shop's sign-in and on another site's.
      await shop.serve("https://login.identity.example/", SIGN_IN);
      shop.pages.set("/login", SIGN_IN);
      await tab.goto(`${SHOP}/login`);
      await says(tab, text);
      await tab.goto("https://login.identity.example/");
      await quiet();
      expect(await pill(tab)).toBeNull();
      // Another tab at the shop says nothing about this one.
      const other = await shop.context.newPage();
      await other.goto(`${SHOP}/about`);
      await quiet();
      expect(shop.answers()).toEqual([]);
      expect(await shop.open()).toHaveLength(1);

      // Orders elsewhere show a sign-in, but not that a check was passed.
      if (kind === "captcha") {
        shop.pages.set("/account/orders", ORDERS);
        await other.goto(`${SHOP}/account/orders`);
        await quiet();
        expect(shop.answers()).toEqual([]);
      }

      shop.pages.set("/orders/1", ACCOUNT);
      await tab.goto(ORDER);
      await expect.poll(() => shop.answers().length).toBe(1);
      expect(shop.answers()[0]!.body).toEqual({
        interventionId: "ask-1",
        taskId: "task-ask-1",
        action: "continue",
      });
      await expect.poll(shop.open).toEqual([]);
      await saysNothing(tab);
      // Cubby has not taken the question away yet. One answer is enough.
      await tab.reload();
      await shop.check();
      await quiet();
      expect(shop.answers()).toHaveLength(1);
      expect(await shop.created()).toHaveLength(1);
    } finally {
      await shop.cleanup();
    }
  });

for (const { name, body, after } of [
  {
    after: 1_500,
    name: "says it is verifying the browser",
    body: `<title>Shop</title><p>Verifying browser capabilities</p><p>Please wait while we verify your browser. You will be forwarded automatically.</p><p>If you contact us, please quote this synthetic troubleshooting number.</p>`,
  },
  { after: 3_000, name: "names itself a check", body: CHECK },
])
  test(`a page that ${name} and then lets the browser through is read`, async () => {
    const shop = await waiting(
      `${body}<script>setTimeout(() => location.replace("/orders/2"), ${after})</script>`,
    );
    try {
      shop.start("RUN-AAAA");
      const result = await shop.read("RUN-AAAA");
      expect(result).toMatchObject({
        outcome: "completed",
        observation: {
          text: expect.stringContaining("Synthetic order history."),
        },
      });
      expect(await shop.waits()).toEqual([]);
    } finally {
      await shop.cleanup();
    }
  });

test("a check that turns into a sign-in asks for the sign-in", async () => {
  const shop = await waiting(
    `${CHECK}<script>setTimeout(() => { document.title = "Shop"; document.body.innerHTML = "<h1>Welcome back</h1><input type=password>"; }, 1500)</script>`,
  );
  try {
    shop.start("RUN-AAAA");
    expect(await shop.read("RUN-AAAA")).toMatchObject({
      errorCode: "login_required",
    });
  } finally {
    await shop.cleanup();
  }
});

test("a check that stays is left to the member, also without a captcha", async () => {
  const shop = await waiting(
    `<title>Shop</title><p>Verifying browser capabilities</p><p>Please wait.</p>`,
  );
  try {
    shop.start("RUN-AAAA");
    expect(await shop.read("RUN-AAAA")).toMatchObject({ errorCode: "captcha" });
  } finally {
    await shop.cleanup();
  }
});

test("a member who is faster than the question is not asked", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const run = shop.start("RUN-AAAA");
    await shop.read("RUN-AAAA");
    shop.pages.set("/orders/1", ACCOUNT);
    await shop.shopTab().reload();
    await quiet();
    run.pendingIntervention = shop.asks("sign_in", "ask-1");
    await shop.check();
    await expect.poll(() => shop.answers().length).toBe(1);
    expect(await shop.created()).toEqual([]);
  } finally {
    await shop.cleanup();
  }
});

test("a store that answers with its homepage waits until orders show, in any tab", async () => {
  const shop = await waiting(`<script>location.replace("/")</script>`);
  try {
    shop.pages.set("/", HOME);
    const run = shop.start("RUN-AAAA");
    expect(await shop.read("RUN-AAAA")).toMatchObject({
      errorCode: "login_required",
    });
    await expect.poll(shop.tabs).toEqual([{ url: `${SHOP}/`, active: false }]);
    run.pendingIntervention = shop.asks("sign_in", "ask-1");
    await shop.check();
    await says(shop.shopTab, "Sign in and Cubby will continue");
    await shop.shopTab().reload();
    await quiet();
    expect(shop.answers()).toEqual([]);

    const other = await shop.context.newPage();
    await other.goto(`${SHOP}/about`);
    await quiet();
    expect(shop.answers()).toEqual([]);
    shop.pages.set("/account/orders", ORDERS);
    await other.goto(`${SHOP}/account/orders`);
    await expect.poll(() => shop.answers().length).toBe(1);
    await expect.poll(shop.open).toEqual([]);
  } finally {
    await shop.cleanup();
  }
});

test("Cubby goes on for a Run that ended before its member signed in", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const run = shop.start("RUN-AAAA");
    await shop.read("RUN-AAAA");
    run.pendingIntervention = shop.asks("sign_in", "ask-1");
    await shop.check();
    await says(shop.shopTab, "Sign in and Cubby will continue");

    // The Run stops waiting. Its member signs in while it still finishes.
    run.pendingIntervention = null;
    await shop.check();
    await saysNothing(shop.shopTab());
    shop.pages.set("/orders/1", ACCOUNT);
    await shop.shopTab().reload();
    await quiet();
    expect(shop.answers()).toEqual([]);
    run.status = "completed";
    run.pendingIntervention = shop.asks("sign_in", "stop-1");
    await shop.check();
    await expect.poll(() => shop.answers().length).toBe(1);
    expect(shop.answers()[0]!.body).toMatchObject({
      interventionId: "stop-1",
      action: "continue",
    });
    await expect.poll(shop.waits).toEqual([]);
    expect(await shop.created()).toHaveLength(1);
  } finally {
    await shop.cleanup();
  }
});

test("a Run that asks again at the same site gives no second notice", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const run = shop.start("RUN-AAAA");
    for (const [index, id] of ["ask-1", "ask-2"].entries()) {
      shop.pages.set("/orders/1", SIGN_IN);
      await shop.read("RUN-AAAA");
      run.pendingIntervention = shop.asks("sign_in", id);
      await shop.check();
      await says(shop.shopTab, "Sign in and Cubby will continue");
      // The notice does not wait for the pill, nor the pill for it.
      await expect.poll(shop.created).toHaveLength(1);
      shop.pages.set("/orders/1", ACCOUNT);
      await shop.shopTab().reload();
      await expect.poll(() => shop.answers().length).toBe(index + 1);
      run.pendingIntervention = null;
      await expect.poll(shop.open).toEqual([]);
    }
    await quiet();
    expect(await shop.created()).toHaveLength(1);
  } finally {
    await shop.cleanup();
  }
});

test("a page that hangs holds up no notice, neither its own nor another store's", async () => {
  const shop = await waiting(SIGN_IN);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    const other = "https://second.example/orders/2";
    await shop.serve(other, SIGN_IN);
    const first = shop.start("RUN-AAAA");
    const second = shop.start("RUN-BBBB");
    await shop.read("RUN-AAAA");
    await shop.read("RUN-BBBB", other);

    // The page runs nothing more until its request has an answer.
    let hangs = false;
    await shop.context.route(`${SHOP}/hold`, async (route) => {
      hangs = true;
      await held;
      await route.fulfill({ body: "" });
    });
    const tab = shop.shopTab();
    await tab.evaluate(() => {
      setTimeout(() => {
        const request = new XMLHttpRequest();
        request.open("GET", "/hold", false);
        request.send();
      });
    });
    await expect.poll(() => hangs).toBe(true);

    first.pendingIntervention = shop.asks("sign_in", "ask-1");
    await shop.check();
    await expect.poll(shop.created).toHaveLength(1);
    // Nor does taking its pill away hold up the next one.
    first.status = "cancelled";
    first.pendingIntervention = null;
    await shop.check();
    await expect.poll(shop.open).toEqual([]);
    second.pendingIntervention = shop.asks("sign_in", "ask-2", other);
    await shop.check();
    await expect
      .poll(shop.created)
      .toEqual([
        expect.objectContaining({ title: "shop.example needs you first" }),
        expect.objectContaining({ title: "second.example needs you first" }),
      ]);

    release();
    await quiet();
    await saysNothing(tab);
  } finally {
    release();
    await shop.cleanup();
  }
});

test("a slow answer about a wait holds up no read and cannot restore removed waits", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const run = shop.start("RUN-AAAA");
    shop.start("RUN-BBBB");
    await shop.read("RUN-AAAA");
    run.pendingIntervention = shop.asks("sign_in", "ask-1");
    const asked = shop.mock.callsTo("runs/RUN-AAAA").length;
    const release = shop.holdStatus("RUN-AAAA");
    await shop.check();
    await expect
      .poll(() => shop.mock.callsTo("runs/RUN-AAAA").length)
      .toBeGreaterThan(asked);
    await shop.read("RUN-BBBB");
    expect((await shop.waits()).map(({ run }) => run)).toEqual([
      "RUN-AAAA",
      "RUN-BBBB",
    ]);

    // Remove the waits before the outstanding status response returns.
    await shop.worker.evaluate(() =>
      chrome.storage.session.remove("memberWaits"),
    );
    release();
    await quiet();
    expect(await shop.waits()).toEqual([]);
    expect(await shop.created()).toEqual([]);
    expect(await pill(shop.shopTab())).toBeNull();
  } finally {
    await shop.cleanup();
  }
});

test("an answer in Capture ends a wait before its question is known here", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const run = shop.start("RUN-AAAA");
    await shop.read("RUN-AAAA");
    run.pendingIntervention = shop.asks("sign_in", "ask-1");
    const answered = await shop.options.evaluate(
      (intervention) =>
        chrome.runtime.sendMessage({
          type: "run-intervention",
          runShortcode: "RUN-AAAA",
          intervention,
        }) as Promise<{ ok: boolean }>,
      { interventionId: "ask-1", taskId: "task-ask-1", action: "cancel" },
    );
    expect(answered.ok).toBe(true);
    // Cubby takes the question away a little later.
    await shop.check();
    shop.pages.set("/orders/1", ACCOUNT);
    await shop.shopTab().reload();
    await quiet();
    expect(await shop.created()).toEqual([]);
    expect(await pill(shop.shopTab())).toBeNull();
    expect(shop.answers().map(({ body }) => body)).toEqual([
      expect.objectContaining({ action: "cancel" }),
    ]);
  } finally {
    await shop.cleanup();
  }
});

test("another shop on a shared platform is another site", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const platform = "https://exploretock.com";
    const orders = `${platform}/shop-a/orders`;
    await shop.serve(orders, SIGN_IN);
    await shop.serve(`${platform}/shop-b/orders`, ACCOUNT);
    const run = shop.start("RUN-AAAA");
    await shop.read("RUN-AAAA", orders);
    run.pendingIntervention = shop.asks("sign_in", "ask-1", orders);
    await shop.check();
    const tab = () =>
      shop.context.pages().find((page) => page.url().startsWith(platform))!;
    await says(tab, "Sign in and Cubby will continue");
    await expect.poll(shop.created).toEqual([
      expect.objectContaining({
        title: "exploretock.com/shop-a needs you first",
      }),
    ]);
    await tab().goto(`${platform}/shop-b/orders`);
    await quiet();
    expect(await pill(tab())).toBeNull();
    expect(shop.answers()).toEqual([]);
  } finally {
    await shop.cleanup();
  }
});

test("a tab the member took elsewhere is not shown for the site", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const run = shop.start("RUN-AAAA");
    await shop.read("RUN-AAAA");
    run.pendingIntervention = shop.asks("sign_in", "ask-1");
    await shop.check();
    await says(shop.shopTab, "Sign in and Cubby will continue");
    await expect.poll(shop.created).toHaveLength(1);
    await shop.serve("https://news.example/", ACCOUNT);
    await shop.shopTab().goto("https://news.example/");
    await shop.options.evaluate(
      (url) => chrome.runtime.sendMessage({ type: "open-url-tab", url }),
      ORDER,
    );
    await expect.poll(shop.tabs).toEqual([{ url: ORDER, active: true }]);
    await says(shop.shopTab, "Sign in and Cubby will continue");
    await quiet();
    expect(await shop.created()).toHaveLength(1);
  } finally {
    await shop.cleanup();
  }
});

test("nothing is drawn while Capture is paused, nor once the tab is past the page", async () => {
  const shop = await waiting(SIGN_IN);
  try {
    const run = shop.start("RUN-AAAA");
    await shop.read("RUN-AAAA");
    run.pendingIntervention = shop.asks("sign_in", "ask-1");
    await shop.check();
    await says(shop.shopTab, "Sign in and Cubby will continue");
    const pause = (paused: boolean) =>
      shop.worker.evaluate(
        (paused) => chrome.storage.local.set({ paused }),
        paused,
      );
    await pause(true);
    await shop.shopTab().reload();
    await quiet();
    expect(await pill(shop.shopTab())).toBeNull();
    await pause(false);
    await shop.shopTab().reload();
    await says(shop.shopTab, "Sign in and Cubby will continue");

    // Cubby cannot take the answer yet. The page is past all the same.
    const path = "runs/RUN-AAAA/intervention";
    shop.mock.held.set(path, { until: Promise.resolve(), fails: 503 });
    shop.pages.set("/orders/1", ACCOUNT);
    await shop.shopTab().reload();
    await expect.poll(() => shop.answers().length).toBeGreaterThan(0);
    await quiet();
    await saysNothing(shop.shopTab());
    expect(await shop.open()).toEqual([]);
    shop.mock.held.delete(path);
    const tried = shop.answers().length;
    await shop.check();
    await expect.poll(() => shop.answers().length).toBe(tried + 1);
    await expect.poll(shop.waits).toEqual([]);
  } finally {
    await shop.cleanup();
  }
});
