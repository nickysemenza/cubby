import {
  browserClipOut,
  type BrowserRunStatusOut,
} from "@cubby/schemas/browser-companion";
import {
  knownIndexHash,
  normalizeKnownUrl,
} from "@cubby/schemas/values/browser-domains";
import { expect, test } from "@playwright/test";

import {
  connect,
  launch,
  LIST_URL,
  openSettings,
  ORDER_URL,
  popupFor,
  quiet,
  storedActivity,
  visit,
  type Harness,
} from "./harness.ts";
import type { MockContext } from "./mock-cubby.ts";

const OTHER_URL = "https://fixtures.example/reading-list";

const purchase: NonNullable<MockContext["purchase"]> = {
  shortcode: "PUR-SYN42",
  title: "Synthetic desk lamp",
  date: null,
  amount: 40.1,
  stage: "itemized",
  completenessScore: 0.5,
  openGapCount: 1,
  openGaps: [],
  itemized: true,
  unlinkedItemCount: 1,
  missingCoverCount: 0,
  hasHeldEvidence: false,
  recommendedAction: "enrich",
};

const panelFor = async (harness: Harness) => {
  const panel = await harness.context.newPage();
  await panel.goto(
    `chrome-extension://${harness.extensionId}/options.html?surface=sidepanel`,
  );
  await panel.setViewportSize({ width: 320, height: 900 });
  return panel;
};

const knowOrder = async (harness: Harness) => {
  const hash = await knownIndexHash(`url:${normalizeKnownUrl(ORDER_URL)}`);
  harness.mock.setConfig((config) => {
    config.knownIndex.hashes = [hash];
  });
  harness.mock.contexts.set(ORDER_URL, { purchase });
};

/** The Run the mock started, for a test to move along. */
const startedRun = async (harness: Harness) => {
  await expect.poll(() => harness.mock.runStatuses.size).toBe(1);
  const [status] = harness.mock.runStatuses.values();
  if (!status) throw Error("Missing synthetic Run");
  return status;
};

test("the popup answers from the local index first and takes the action by keyboard", async () => {
  const harness = await launch("consented");
  try {
    await knowOrder(harness);
    const popup = await connect(harness);
    await popup.setViewportSize({ width: 380, height: 600 });
    const order = await visit(harness, ORDER_URL);
    let releaseContext = () => {};
    const contextGate = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    await popup.route(
      `${harness.mock.origin}/api/capture/context`,
      async (route) => {
        await contextGate;
        await route.continue();
      },
    );
    const fill = popup.getByRole("button", { name: "Fill in this order" });
    try {
      await popupFor(popup, order);
      await expect(popup.locator("#answer-title")).toHaveText(
        "This page is in Cubby",
      );
      await expect(fill).toBeHidden();
    } finally {
      releaseContext();
    }
    await expect(fill).toBeInViewport({ ratio: 1 });
    expect(
      await popup.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await fill.focus();
    await fill.press("Enter");
    await expect.poll(() => harness.mock.investigations.length).toBe(1);
    expect(harness.mock.investigations[0]).toMatchObject({
      targetKind: "purchase",
      reconciliation: { mode: "fill_gaps" },
      shortcode: purchase.shortcode,
      url: ORDER_URL,
    });
    // The action is gone, so focus moves to what replaced it.
    await expect(popup.locator("#answer-title")).toHaveText(
      "Cubby is working on this",
    );
    await expect(popup.locator("#answer-title")).toBeFocused();
  } finally {
    await harness.cleanup();
  }
});

for (const surface of ["popup", "panel"] as const)
  test(`the open page refreshes when Cubby finishes working on it · ${surface}`, async () => {
    const harness = await launch("consented");
    try {
      await knowOrder(harness);
      const popup = await connect(harness);
      const panel = surface === "panel" ? await panelFor(harness) : null;
      const order = await visit(harness, ORDER_URL);
      await popupFor(popup, order);
      const view = panel ?? popup;
      await expect(view.locator("#answer-title")).toHaveText(
        "This order is missing details",
      );
      await popup.getByRole("button", { name: "Fill in this order" }).click();
      const status = await startedRun(harness);
      await expect(view.locator("#answer-title")).toHaveText(
        "Cubby is working on this",
      );
      const reads = harness.mock.callsTo("context").length;
      // Cubby saves directly: the Run ends with no proposal to watch.
      harness.mock.contexts.set(ORDER_URL, {
        purchase: {
          ...purchase,
          openGapCount: 0,
          unlinkedItemCount: 0,
          recommendedAction: "view",
        },
      });
      status.status = "completed";
      status.stage = "completed";
      status.summary = "Added 1 item.";
      await expect(view.locator("#answer-title")).toHaveText(
        "This order is complete",
      );
      await expect(view.locator("#answer-note")).toContainText("Added 1 item.");
      await quiet(3_000);
      // One refresh for each open view, and none after that.
      expect(harness.mock.callsTo("context").length - reads).toBe(
        panel ? 2 : 1,
      );
    } finally {
      await harness.cleanup();
    }
  });

test("an account check reports its progress", async () => {
  const harness = await launch("consented");
  try {
    const popup = await connect(harness);
    const list = await visit(harness, LIST_URL);
    await popupFor(popup, list);
    await popup.getByRole("button", { name: "Check these orders" }).click();
    const status = await startedRun(harness);
    status.savedOrders = { loaded: 25, total: 77 };
    await expect(popup.locator("#answer-facts li")).toHaveText([
      "25 of 77 saved orders checked",
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("the panel shows what happened and keeps unknown tabs local", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    await knowOrder(harness);
    await harness.serve(
      OTHER_URL,
      "<title>Synthetic reading list</title><h1>Reading list</h1>",
    );
    const popup = await connect(harness);
    const panel = await panelFor(harness);
    const order = await visit(harness, ORDER_URL);
    await popupFor(popup, order);
    await panel.getByRole("button", { name: "Fill in this order" }).click();
    const status = await startedRun(harness);
    status.steps = [
      {
        id: "1",
        url: ORDER_URL,
        title: "Order details",
        status: "completed",
      },
    ];
    await expect(panel.locator("#steps li")).toHaveText(["Order detailsRead"]);
    await expect(popup.locator("#steps")).toBeHidden();
    const run = panel
      .locator("#captures")
      .getByRole("link", { name: purchase.title ?? "" });
    await expect(run).toHaveAttribute("href", /\/runs\/RUN-/u);

    await visit(harness, OTHER_URL);
    const check = panel.getByRole("button", { name: "Check in Cubby" });
    await expect(check).toBeVisible();
    await expect(run).toBeVisible();
    for (const [width, colorScheme] of [
      [320, "dark"],
      [560, "light"],
    ] as const) {
      await panel.setViewportSize({ width, height: 900 });
      await panel.emulateMedia({ colorScheme });
      await expect(panel.locator("html")).toHaveAttribute(
        "data-theme",
        colorScheme,
      );
      expect(
        await panel.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
    }
    // A refresh of the known order can finish after switching tabs.
    for (const call of harness.mock.callsTo("context"))
      expect(call.body).toMatchObject({ url: ORDER_URL });
    await check.click();
    await expect(panel.getByText("Not in Cubby yet")).toBeVisible();
    expect(harness.mock.callsTo("context").at(-1)?.body).toMatchObject({
      url: OTHER_URL,
    });
  } finally {
    await harness.cleanup();
  }
});

test("a changed account and an unreachable Cubby are distinct, and neither can act on the page", async () => {
  const harness = await launch("consented");
  try {
    await knowOrder(harness);
    const popup = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    await popup.route(`${harness.mock.origin}/api/capture/context`, (route) =>
      route.fulfill({ status: 409, json: { error: "conflict" } }),
    );
    await popupFor(popup, order);
    await expect(
      popup.getByRole("button", { name: "Sync account" }),
    ).toBeVisible();
    const fill = popup.getByRole("button", { name: "Fill in this order" });
    await expect(fill).toBeHidden();

    await harness.mock.close();
    await popupFor(popup, order);
    await expect(popup.locator("#answer-title")).toHaveText(
      "Cubby is unavailable",
    );
    await expect(popup.locator("#answer")).toContainText(
      "in Cubby at the last sync",
    );
    await expect(fill).toBeHidden();
    await expect(
      popup.getByRole("button", { name: "Try again" }),
    ).toBeVisible();
  } finally {
    await harness.cleanup();
  }
});

test("a page is answered while the settings still sync, and what they say wins", async () => {
  const harness = await launch("consented");
  try {
    await knowOrder(harness);
    const popup = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    const { mock } = harness;
    const title = popup.locator("#answer-title");
    const fill = popup.getByRole("button", { name: "Fill in this order" });
    const lookups = () => mock.callsTo("context").length;
    const hold = (fails?: number) => {
      let release = () => {};
      const until = new Promise<void>((resolve) => (release = resolve));
      mock.held.set("config", { until, ...(fails && { fails }) });
      return release;
    };

    let settings = hold();
    await popupFor(popup, order);
    await expect(fill).toBeVisible();
    await expect(popup.locator("#progress")).toBeHidden();
    settings();
    await expect.poll(() => mock.configResponses.at(-1)).toBe(304);
    await expect(fill).toBeVisible();
    expect(lookups()).toBe(1);

    settings = hold(503);
    await popupFor(popup, order);
    await expect(fill).toBeVisible();
    settings();
    await expect(title).toHaveText("Cubby is unavailable");
    await expect(fill).toBeHidden();

    // Another account answers nothing until its own settings are here.
    settings = hold();
    mock.setConfig((config) => {
      config.grant.id = crypto.randomUUID();
    });
    await popupFor(popup, order);
    await expect(
      popup.locator("#progress").getByText("Looking it up in Cubby"),
    ).toBeVisible();
    await expect(fill).toBeHidden();
    await expect(title).not.toHaveText("The Cubby account changed");
    settings();
    await expect(fill).toBeVisible();
    mock.held.clear();

    const before = lookups();
    await popup.evaluate(() => chrome.storage.local.set({ paused: true }));
    await popupFor(popup, order);
    await expect(title).toHaveText("Cubby is paused");
    await expect.poll(() => mock.configResponses.at(-1)).toBe(304);
    await quiet();
    expect(lookups()).toBe(before);
    await popup.evaluate(() => chrome.storage.local.set({ paused: false }));

    // Signed out, then in again: the settings come first once more.
    const cookies = await harness.context.cookies();
    await harness.context.clearCookies();
    await popupFor(popup, order);
    await expect(title).toHaveText("Sign in to Cubby");
    await harness.context.addCookies(cookies);
    await popupFor(popup, order);
    await expect(fill).toBeVisible();

    mock.revoke();
    await popupFor(popup, order);
    await expect(title).toHaveText("Cubby is off in this browser");
    const asked = lookups();
    await popupFor(popup, order);
    await expect(title).toHaveText("Cubby is off in this browser");
    await quiet();
    expect(lookups()).toBe(asked);
  } finally {
    await harness.cleanup();
  }
});

test("the lines around an order never contradict its answer", async () => {
  const harness = await launch("consented");
  try {
    const page = "https://shop.example/receipt";
    await harness.serve(page, "<h1>Receipt</h1>");
    harness.mock.contexts.set(page, { purchase });
    await harness.serve(OTHER_URL, "<h1>Reading list</h1>");
    const popup = await connect(harness);
    const order = await visit(harness, page);
    await popupFor(popup, order);
    await popup.getByRole("button", { name: "Fill in this order" }).click();
    const status = await startedRun(harness);
    const settled = {
      ...purchase,
      stage: "settled" as const,
      openGapCount: 0,
      unlinkedItemCount: 0,
    };
    harness.mock.contexts.set(page, {
      purchase: { ...settled, recommendedAction: "view" },
    });
    status.status = "failed";
    const title = popup.locator("#answer-title");
    await expect(title).toHaveText("This order is complete");
    await expect(popup.locator("#answer-facts")).toContainText(
      "Payment matches",
    );
    const latest = popup.locator("#latest-activity");
    await expect(popup.locator("#answer-note")).toBeHidden();
    await expect(latest).toBeHidden();
    await openSettings(popup);
    await expect(popup.locator("#captures")).toContainText("Couldn’t finish");

    await popupFor(popup, await visit(harness, OTHER_URL));
    await expect(latest).toHaveText(
      "Last: Couldn’t finish · Synthetic desk lamp",
    );

    harness.mock.contexts.set(page, {
      purchase: {
        ...settled,
        hasHeldEvidence: true,
        recommendedAction: "review",
      },
    });
    await popupFor(popup, order);
    await expect(title).toHaveText("This order needs a check");
    await expect(popup.locator("#answer-facts")).not.toContainText(
      "Payment matches",
    );
  } finally {
    await harness.cleanup();
  }
});

test("overlapping requests send one page seed and recheck a changed scope", async () => {
  const harness = await launch("consented");
  try {
    const popup = await connect(harness);
    await visit(harness, ORDER_URL);
    await popup.evaluate(
      async ({ url, shortcode }) => {
        const tab = (await chrome.tabs.query({})).find(
          (candidate) => candidate.url === url,
        );
        if (!tab?.id) throw new Error("Missing order tab");
        const start = (focusOrderIds?: string[]) =>
          chrome.runtime.sendMessage({
            type: "investigate",
            targetKind: "purchase",
            shortcode,
            url,
            tabId: tab.id,
            targetLabel: "Synthetic lamp",
            ...(focusOrderIds && { focusOrderIds }),
          });
        await Promise.all([start(), start()]);
        await start(["SYN-1"]);
      },
      { url: ORDER_URL, shortcode: purchase.shortcode },
    );
    expect(
      harness.mock.investigations.map((row) => Boolean(row.initialObservation)),
    ).toEqual([true, false, true]);
  } finally {
    await harness.cleanup();
  }
});

test("panel never sends a rejected member URL when skipping a wait", async () => {
  const harness = await launch("consented");
  try {
    await knowOrder(harness);
    const popup = await connect(harness);
    const panel = await panelFor(harness);
    const order = await visit(harness, ORDER_URL);
    await popupFor(popup, order);
    await popup.getByRole("button", { name: "Fill in this order" }).click();
    const status = await startedRun(harness);
    status.pendingIntervention = {
      interventionId: "first",
      taskId: "1",
      kind: "missing_url",
      prompt: "Which page?",
      openUrl: null,
    };
    // The question is the answer on its own page, in both views.
    await expect(popup.locator("#answer-title")).toHaveText("Which page?");
    await expect(popup.locator("#question")).toBeVisible();
    const box = panel.locator("#question");
    const input = box.getByLabel("Page address");
    await input.fill(ORDER_URL);
    const note = box.getByLabel("Note (optional)");
    await note.fill("Original browser");
    // A fast status poll can rebuild the form before the next assertion.
    // Wait for the panel to render each account, even if the form stays visible.
    const original = {
      id: harness.mock.config.grant.id,
      name: harness.mock.config.member.name,
    };
    const switchGrant = async (next: typeof original) => {
      if (!next.name) throw Error("Missing synthetic member name");
      harness.mock.setConfig((config) => {
        config.grant.id = next.id;
        config.member.name = next.name;
      });
      await harness.worker.evaluate(async (config) => {
        const cached = (await chrome.storage.local.get("config")).config;
        if (!cached || typeof cached !== "object")
          throw Error("Missing cached config");
        await chrome.storage.local.set({ config: { ...cached, config } });
      }, harness.mock.config);
      await expect(panel.locator("#account")).toContainText(next.name);
    };
    await switchGrant({ id: crypto.randomUUID(), name: "Another member" });
    await switchGrant(original);
    await expect(input).toHaveValue("");
    await expect(note).toHaveValue("");
    await input.fill("http://shop.example.com");
    await box.getByRole("button", { name: "Continue" }).click();
    await expect(
      panel.getByText("Enter a page address that starts with https://", {
        exact: false,
      }),
    ).toBeVisible();
    await input.fill(ORDER_URL);
    await box.getByRole("button", { name: "Continue" }).click();
    await expect(panel.getByText("Outside selection.")).toBeVisible();
    await expect(input).toHaveValue(ORDER_URL);
    await box.getByRole("button", { name: "Skip this question" }).click();
    const calls = () =>
      harness.mock.callsTo("runs/" + status.runShortcode + "/intervention");
    await expect.poll(() => calls().length).toBe(2);
    expect(calls().map((c) => c.body)).toEqual([
      {
        interventionId: "first",
        taskId: "1",
        action: "continue",
        url: ORDER_URL,
      },
      { interventionId: "first", taskId: "1", action: "cancel" },
    ]);
  } finally {
    await harness.cleanup();
  }
});

/** Holds matching requests back, from the pages and the worker alike. */
const hold = async (harness: Harness, path: RegExp) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = 0;
  await harness.context.route(path, async (route) => {
    held += 1;
    await gate;
    await route.continue();
  });
  return { held: () => held, release };
};

test("a Run that ends as another account signs in never sends it the open page", async () => {
  const harness = await launch("consented");
  try {
    await knowOrder(harness);
    const popup = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    await popupFor(popup, order);
    await popup.getByRole("button", { name: "Fill in this order" }).click();
    const status = await startedRun(harness);
    await expect(popup.locator("#answer-title")).toHaveText(
      "Cubby is working on this",
    );
    const other = structuredClone(harness.mock.config);
    other.grant.id = crypto.randomUUID();
    other.member.name = "Another member";
    // The account changes just as the Run's answer arrives, and each redraw
    // is slower than the last to notice.
    await popup.evaluate(async (config) => {
      const { local, session } = chrome.storage;
      const { config: cached } = await local.get("config");
      const get = session.get.bind(session);
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      let delay = 0;
      Object.defineProperty(chrome.runtime, "sendMessage", {
        configurable: true,
        value: async (message: { type: string }) => {
          const answer = (await send(message)) as { status?: string } | null;
          if (
            message.type === "run-status" &&
            answer?.status === "completed" &&
            !delay
          ) {
            delay = 500;
            void local.set({ config: Object.assign({}, cached, { config }) });
          }
          return answer;
        },
      });
      Object.defineProperty(session, "get", {
        configurable: true,
        value: async (keys: string[]) => {
          if (delay && keys.includes("activeRuns")) {
            const wait = delay;
            delay += 500;
            await new Promise((resolve) => setTimeout(resolve, wait));
          }
          return get(keys);
        },
      });
    }, other);
    const sent: string[] = [];
    popup.on("request", (request) =>
      sent.push(new URL(request.url()).pathname),
    );
    status.status = "completed";
    status.stage = "completed";
    await expect(popup.locator("#account")).toContainText("Another member");
    await quiet(3_000);
    expect(sent).toEqual([]);
    await expect(popup.locator("#question")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("a second click sends nothing while a save or an answer is finishing", async () => {
  const harness = await launch("consented");
  try {
    await knowOrder(harness);
    await harness.serve(
      OTHER_URL,
      "<title>Synthetic reading list</title><h1>Reading list</h1>",
    );
    harness.mock.contexts.set(OTHER_URL, {
      recentProjects: [{ shortcode: "PRJ-SYN2", name: "Garden shed" }],
    });
    const popup = await connect(harness);
    await popupFor(popup, await visit(harness, OTHER_URL));
    const save = popup.getByRole("button", { name: "Garden shed" });
    await expect(save).toBeEnabled();
    const context = await hold(harness, /\/api\/capture\/context$/u);
    await save.click();
    await expect.poll(context.held).toBe(1);
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await save.dispatchEvent("click");
    context.release();
    await expect(save).toBeEnabled();
    expect(harness.mock.callsTo("quick-action")).toHaveLength(1);

    await popupFor(popup, await visit(harness, ORDER_URL));
    await popup.getByRole("button", { name: "Fill in this order" }).click();
    const status = await startedRun(harness);
    status.pendingIntervention = {
      interventionId: "first",
      taskId: "1",
      kind: "clarification",
      prompt: "Which lamp?",
      openUrl: null,
    };
    await popup.getByLabel("Your answer").fill("The desk lamp");
    const answer = popup.getByRole("button", { name: "Continue" });
    const sent = await hold(
      harness,
      /\/api\/capture\/runs\/.+\/intervention$/u,
    );
    const answerAgain = () =>
      popup.evaluate(() => {
        const form = document.querySelector<HTMLFormElement>("#question-form")!;
        form.querySelector<HTMLButtonElement>("[type=submit]")!.click();
        form.requestSubmit();
      });
    await answer.click();
    await expect.poll(sent.held).toBe(1);
    await expect(answer).toHaveAttribute("aria-disabled", "true");
    await answerAgain();
    // Cubby has the answer, but its Run still reports the question. The form
    // closes on the next redraw, which can come before or after this.
    const runs = await hold(harness, /\/api\/capture\/runs\/[^/]+$/u);
    sent.release();
    await expect.poll(runs.held).toBeGreaterThan(0);
    await answerAgain();
    runs.release();
    // The form is gone, so focus moves to the answer.
    await expect(popup.locator("#question")).toBeHidden();
    await expect(popup.locator("#answer-title")).toBeFocused();
    await answerAgain();
    await quiet(500);
    expect(sent.held()).toBe(1);
  } finally {
    await harness.cleanup();
  }
});

test("a Run is asked about only for the account that started it", async () => {
  const harness = await launch("consented");
  try {
    const popup = await connect(harness);
    const ask = (expectedGrantId: string) =>
      popup.evaluate(
        (grant) =>
          chrome.runtime.sendMessage({
            type: "run-status",
            runShortcode: "RUN-SYN45",
            expectedGrantId: grant,
          }),
        expectedGrantId,
      );
    // The poll left just before the account changed.
    expect(await ask(crypto.randomUUID())).toBeNull();
    expect(harness.mock.callsTo("runs/RUN-SYN45")).toHaveLength(0);
    await ask(harness.mock.config.grant.id);
    expect(harness.mock.callsTo("runs/RUN-SYN45")).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("a disabled browser opens no address", async () => {
  const harness = await launch("consented");
  try {
    const popup = await connect(harness);
    await popup.getByRole("button", { name: "Disable this browser" }).click();
    await expect(popup.locator("#answer-title")).toHaveText(
      "Cubby is off in this browser",
    );
    const opened = await popup.evaluate(async (url) => {
      const result = await chrome.runtime.sendMessage({
        type: "open-url-tab",
        url,
      });
      const targets = await chrome.tabs.query({ url });
      return { result, tabs: targets.length };
    }, OTHER_URL);
    expect(opened).toEqual({ result: false, tabs: 0 });
  } finally {
    await harness.cleanup();
  }
});

test("browserClipOut accepts optional runShortcode and validates it with the run shortcode schema", () => {
  const base = {
    destination: "order" as const,
    intent: "save" as const,
    stage: "captured" as const,
    entity: null,
    preview: { summary: "Evidence accepted for Pi." },
    attachedMedia: [],
    reviewReasons: [],
    deduped: false,
    enrichment: null,
  };
  expect(browserClipOut.safeParse(base).success).toBe(true);
  expect(
    browserClipOut.safeParse({ ...base, runShortcode: "RUN-SYN55" }).success,
  ).toBe(true);
  expect(
    browserClipOut.safeParse({ ...base, runShortcode: "not-a-run" }).success,
  ).toBe(false);
});

test("a pending Pi order clip tracks Run status on its page without claiming saved and refreshes when done", async () => {
  const harness = await launch("consented");
  try {
    const manualOrderUrl = "https://shop.example/orders/9012";
    await harness.serve(
      manualOrderUrl,
      "<title>Order #SYN-9012 - Example Shop</title><h1>Order #SYN-9012</h1><p>Total $40.10</p>",
    );
    await harness.serve(
      OTHER_URL,
      "<title>Synthetic reading list</title><h1>Reading list</h1>",
    );
    const popup = await connect(harness);
    const panel = await panelFor(harness);
    const order = await visit(harness, manualOrderUrl);
    await popupFor(popup, order);
    await expect(popup.locator("#answer-title")).toHaveText("Not in Cubby yet");

    const runShortcode = "RUN-SYN55" as BrowserRunStatusOut["runShortcode"];
    const runStatus: BrowserRunStatusOut = {
      runShortcode,
      status: "running",
      stage: "Reading order evidence",
      summary: "Reading saved order evidence.",
      steps: [],
      pendingIntervention: null,
      runUrl: `/runs/${runShortcode}`,
    };
    harness.mock.runStatuses.set(runShortcode, runStatus);
    harness.mock.clipAnswers.push({
      stage: "captured",
      entity: null,
      runShortcode,
      preview: { summary: "Evidence saved; Pi is reading this order." },
    });

    await popup.getByRole("button", { name: "Save order" }).click();
    await expect(popup.locator("#answer-title")).toHaveText(
      "Cubby is working on this",
    );
    await expect(popup.locator("#answer-facts")).toContainText(
      "Reading saved order evidence.",
    );
    await expect(popup.locator("#answer-link")).toHaveAttribute(
      "href",
      `${harness.mock.origin}/runs/${runShortcode}`,
    );
    await expect(popup.locator("#answer")).not.toContainText("Itemized");
    await expect(popup.locator("#answer")).not.toContainText("Saved to Cubby");
    expect(await storedActivity(harness)).toHaveLength(0);

    // Session storage keeps the page URL and order number out of the clip scope.
    const activeRuns = await harness.worker.evaluate(
      async () =>
        ((await chrome.storage.session.get("activeRuns")).activeRuns ??
          []) as Record<string, unknown>[],
    );
    expect(activeRuns).toHaveLength(1);
    expect(activeRuns[0]).toMatchObject({
      runShortcode,
      runUrl: `/runs/${runShortcode}`,
    });
    expect(activeRuns[0]).not.toHaveProperty("passiveFingerprint");
    expect(JSON.stringify(activeRuns[0])).not.toContain(manualOrderUrl);
    expect(JSON.stringify(activeRuns[0]?.["clipScope"])).not.toContain(
      "SYN-9012",
    );

    // An unrelated unmatched page never matches a pending clip Run whose entity is null.
    await popupFor(popup, await visit(harness, OTHER_URL));
    await expect(popup.locator("#answer-title")).toHaveText("Not in Cubby yet");
    await expect(popup.locator("#latest-activity")).toContainText(
      "Last: Working",
    );

    // Returning to the order page shows the active Run again and refreshes on completion.
    await popupFor(popup, order);
    await expect(popup.locator("#answer-title")).toHaveText(
      "Cubby is working on this",
    );
    await expect(panel.locator("#captures")).toContainText("Working");
    harness.mock.contexts.set(manualOrderUrl, {
      purchase: {
        ...purchase,
        stage: "settled",
        openGapCount: 0,
        unlinkedItemCount: 0,
        recommendedAction: "view",
      },
    });
    runStatus.status = "completed";
    runStatus.stage = "completed";
    runStatus.summary = "Saved 2 items.";
    await expect(popup.locator("#answer-title")).toHaveText(
      "This order is complete",
    );
    await expect(popup.locator("#answer-note")).toContainText("Saved 2 items.");
    await expect(popup.locator("#answer-note a")).toHaveAttribute(
      "href",
      `${harness.mock.origin}/runs/${runShortcode}`,
    );
    const pollsAtCompletion = harness.mock.callsTo(
      `runs/${runShortcode}`,
    ).length;
    await quiet(3_000);
    expect(harness.mock.callsTo(`runs/${runShortcode}`).length).toBe(
      pollsAtCompletion,
    );
  } finally {
    await harness.cleanup();
  }
});

test("a cancelled pending Pi order clip restores retry without marking saved", async () => {
  const harness = await launch("consented");
  try {
    const manualOrderUrl = "https://shop.example/orders/9013";
    await harness.serve(
      manualOrderUrl,
      "<title>Order #SYN-9013 - Example Shop</title><h1>Order #SYN-9013</h1><p>Total $28.50</p>",
    );
    const popup = await connect(harness);
    const order = await visit(harness, manualOrderUrl);
    await popupFor(popup, order);

    const firstRun = "RUN-SYN56" as BrowserRunStatusOut["runShortcode"];
    const firstStatus: BrowserRunStatusOut = {
      runShortcode: firstRun,
      status: "running",
      stage: "Reading order evidence",
      summary: null,
      steps: [],
      pendingIntervention: null,
      runUrl: `/runs/${firstRun}`,
    };
    harness.mock.runStatuses.set(firstRun, firstStatus);
    harness.mock.clipAnswers.push({
      stage: "captured",
      entity: null,
      runShortcode: firstRun,
      preview: { summary: "Evidence accepted." },
    });

    await popup.getByRole("button", { name: "Save order" }).click();
    await expect(popup.locator("#answer-title")).toHaveText(
      "Cubby is working on this",
    );

    firstStatus.status = "cancelled";
    firstStatus.stage = "cancelled";
    firstStatus.summary = "Stopped before saving.";

    await expect(popup.locator("#answer-title")).toHaveText("Not in Cubby yet");
    await expect(popup.locator("#answer-note")).toContainText(
      "Cubby couldn’t finish this. Stopped before saving.",
    );
    await expect(
      popup.getByRole("button", { name: "Save order" }),
    ).toBeVisible();
    expect(await storedActivity(harness)).toHaveLength(0);

    // Retrying enqueues a fresh Run and switches back to working state.
    const secondRun = "RUN-SYN57" as BrowserRunStatusOut["runShortcode"];
    harness.mock.runStatuses.set(secondRun, {
      runShortcode: secondRun,
      status: "running",
      stage: "Reading order evidence",
      summary: "Retrying order evidence.",
      steps: [],
      pendingIntervention: null,
      runUrl: `/runs/${secondRun}`,
    });
    harness.mock.clipAnswers.push({
      stage: "captured",
      entity: null,
      runShortcode: secondRun,
      preview: { summary: "Evidence accepted." },
    });
    await popup.getByRole("button", { name: "Save order" }).click();
    await expect(popup.locator("#answer-title")).toHaveText(
      "Cubby is working on this",
    );
    await expect(popup.locator("#answer-link")).toHaveAttribute(
      "href",
      `${harness.mock.origin}/runs/${secondRun}`,
    );
    expect(harness.mock.clips).toHaveLength(2);
  } finally {
    await harness.cleanup();
  }
});
