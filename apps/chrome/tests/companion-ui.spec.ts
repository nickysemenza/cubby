import {
  knownIndexHash,
  normalizeKnownUrl,
} from "@cubby/schemas/values/browser-domains";
import { expect, test } from "@playwright/test";

import {
  connect,
  launch,
  LIST_URL,
  ORDER_URL,
  popupFor,
  visit,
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

test("popup uses the local index, offers a useful action, and lets Pi start without attachment", async () => {
  const harness = await launch("consented");
  try {
    const hash = await knownIndexHash(`url:${normalizeKnownUrl(ORDER_URL)}`);
    harness.mock.setConfig((config) => {
      config.knownIndex.hashes = [hash];
    });
    harness.mock.contexts.set(ORDER_URL, { purchase });
    const popup = await connect(harness);
    await popup.setViewportSize({ width: 396, height: 720 });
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
    try {
      await popupFor(popup, order);
      await expect(
        popup.getByText("Known to Cubby · Checking record…", { exact: false }),
      ).toBeVisible();
      await expect(
        popup.getByRole("button", { name: "Link products" }),
      ).toBeHidden();
    } finally {
      releaseContext();
    }
    await expect(
      popup.getByRole("button", { name: "Link products" }),
    ).toBeVisible();
    const ask = popup.getByRole("group", { name: "Ask Pi" });
    const attachment = ask.getByRole("checkbox", { name: /Attach this page/u });
    await expect(attachment).toBeChecked();
    await popup.bringToFront();
    await attachment.focus();
    await expect(attachment).toBeFocused();
    await attachment.press("Space");
    await ask
      .getByRole("checkbox", { name: "Use included credits and plan only" })
      .check();
    await ask
      .getByRole("combobox", { name: "Reconcile now" })
      .selectOption("refresh_all");
    expect(
      await ask.evaluate(
        (element) =>
          element.scrollWidth <= element.clientWidth &&
          element.getBoundingClientRect().right <= window.innerWidth,
      ),
    ).toBe(true);
    await expect(ask.getByRole("button")).toBeInViewport({ ratio: 1 });
    await expect(attachment).not.toBeChecked();
    // The order visit also records a passive clip. Let it reach the popup
    // before asserting that the subsequent Pi request is the newest event.
    await expect(popup.locator("#latest-activity")).toContainText(
      await order.title(),
    );
    await order.bringToFront();
    await ask.getByRole("button", { name: "Repair with Pi" }).click();
    await expect.poll(() => harness.mock.investigations.length).toBe(1);
    expect(harness.mock.investigations[0]).toMatchObject({
      targetKind: "purchase",
      includedOnly: true,
      reconciliation: { mode: "refresh_all" },
      shortcode: purchase.shortcode,
    });
    expect(harness.mock.investigations[0]).not.toHaveProperty("url");
    expect(harness.mock.investigations[0]).not.toHaveProperty(
      "initialObservation",
    );
    await expect(popup.locator("#latest-activity")).toContainText(
      purchase.title ?? "",
    );
  } finally {
    await harness.cleanup();
  }
});

test("a dated account reconciliation excludes the current page and order hints", async () => {
  const harness = await launch("consented");
  try {
    const popup = await connect(harness);
    await popup.setViewportSize({ width: 396, height: 720 });
    const list = await visit(harness, LIST_URL);
    await popupFor(popup, list);
    const group = popup.getByRole("group", { name: "Ask Pi" });
    await group.getByText("Limit order dates").click();
    const attachment = group.getByRole("checkbox", {
      name: /Attach this page/u,
    });
    await expect(attachment).toBeChecked();
    await group.getByLabel("From", { exact: true }).fill("2026-05-01");
    await group.getByLabel("To", { exact: true }).fill("2026-05-30");
    await expect(attachment).toBeDisabled();
    expect(
      await group.evaluate(
        (element) =>
          element.scrollWidth <= element.clientWidth &&
          element.getBoundingClientRect().right <= window.innerWidth,
      ),
    ).toBe(true);
    await expect(group.getByRole("button")).toBeInViewport({ ratio: 1 });
    await expect(attachment).not.toBeChecked();
    await group.getByRole("button").click();
    await expect.poll(() => harness.mock.investigations.length).toBe(1);
    expect(harness.mock.investigations[0]).toEqual({
      targetKind: "vendor_account",
      shortcode: "VACCT-SHP22",
      mode: "repair",
      reconciliation: {
        mode: "fill_gaps",
        from: "2026-05-01",
        to: "2026-05-30",
      },
    });
    const [status] = harness.mock.runStatuses.values();
    if (!status) throw Error("Missing account reconciliation");
    status.reconciliation = {
      mode: "fill_gaps",
      from: "2026-05-01",
      to: "2026-05-30",
    };
    status.savedOrders = { loaded: 25, total: 77 };
    const progress = popup.locator(".run-progress");
    const lines = popup.locator(".run-progress > div");
    await expect(lines).toHaveText([
      "Fill gaps · 2026-05-01 to 2026-05-30",
      "25 of 77 saved orders loaded",
    ]);
    status.savedOrders = {
      loaded: 25,
      total: 77,
      storeDetails: { opened: 0, total: 14 },
    };
    await expect(lines).toHaveText([
      "Fill gaps · 2026-05-01 to 2026-05-30",
      "25 of 77 saved orders loaded",
      "0 of 14 store order details opened",
    ]);
    status.savedOrders = {
      loaded: 25,
      total: 77,
      storeDetails: { opened: 6, total: 14 },
    };
    await expect(lines).toHaveText([
      "Fill gaps · 2026-05-01 to 2026-05-30",
      "25 of 77 saved orders loaded",
      "6 of 14 store order details opened",
    ]);
    status.savedOrders = {
      loaded: 77,
      total: 77,
      storeDetails: { opened: 6, total: 14 },
    };
    await expect(lines).toHaveText([
      "Fill gaps · 2026-05-01 to 2026-05-30",
      "77 of 77 saved orders loaded",
      "6 of 14 store order details opened",
    ]);
    await expect(progress).not.toContainText("verified");
    expect(
      await progress.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.getBoundingClientRect().right <= window.innerWidth,
      ),
    ).toBe(true);

    const panel = await harness.context.newPage();
    await panel.goto(
      `chrome-extension://${harness.extensionId}/options.html?surface=sidepanel`,
    );
    await panel.setViewportSize({ width: 320, height: 720 });
    const panelProgress = panel.locator(".run-progress");
    await expect(panel.locator(".run-progress > div")).toHaveText([
      "Fill gaps · 2026-05-01 to 2026-05-30",
      "77 of 77 saved orders loaded",
      "6 of 14 store order details opened",
    ]);
    expect(
      await panelProgress.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.getBoundingClientRect().right <= window.innerWidth,
      ),
    ).toBe(true);
  } finally {
    await harness.cleanup();
  }
});

test("panel retains the same Pi case and history while unknown tabs stay local", async () => {
  const harness = await launch("consented");
  try {
    const hash = await knownIndexHash(`url:${normalizeKnownUrl(ORDER_URL)}`);
    harness.mock.setConfig((config) => {
      config.knownIndex.hashes = [hash];
    });
    harness.mock.contexts.set(ORDER_URL, { purchase });
    await harness.serve(
      OTHER_URL,
      "<title>Synthetic reading list</title><h1>Reading list</h1>",
    );
    const popup = await connect(harness);
    const panel = await harness.context.newPage();
    await panel.goto(
      `chrome-extension://${harness.extensionId}/options.html?surface=sidepanel`,
    );
    await panel.setViewportSize({ width: 320, height: 900 });
    const order = await visit(harness, ORDER_URL);
    await popupFor(popup, order);
    await expect(
      panel.getByRole("button", { name: "Link products" }),
    ).toBeVisible();
    await popup
      .getByRole("group", { name: "Ask Pi" })
      .getByRole("button", { name: "Repair with Pi" })
      .click();
    await expect.poll(() => harness.mock.investigations.length).toBe(1);
    expect(harness.mock.investigations[0]).toMatchObject({
      url: ORDER_URL,
      reconciliation: { mode: "fill_gaps" },
    });
    const firstRun = await panel.locator(".run-target").getAttribute("href");
    expect(firstRun).toMatch(/\/runs\/RUN-/u);
    await expect(panel.locator("#active-run")).toContainText(
      "Reading store page",
    );
    await expect(
      panel
        .locator("#captures")
        .getByRole("link", { name: purchase.title ?? "" }),
    ).toHaveAttribute("href", firstRun!);
    await expect(
      panel.getByRole("link", { name: "All work ↗" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/work`);

    await visit(harness, OTHER_URL);
    await expect(
      panel.getByRole("button", { name: "Check in Cubby" }),
    ).toBeVisible();
    await expect(panel.locator(".run-target")).toHaveAttribute(
      "href",
      firstRun!,
    );
    await expect(
      panel
        .locator("#captures")
        .getByRole("link", { name: purchase.title ?? "" }),
    ).toBeVisible();

    // Exercise wider fallback fonts even on machines with narrow system fonts.
    await panel.addStyleTag({
      content: ".entity-link {font-family: monospace; letter-spacing: .45px}",
    });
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
    await panel.getByRole("button", { name: "Check in Cubby" }).click();
    await expect(panel.getByText("No matching record in Cubby.")).toBeVisible();
    expect(harness.mock.callsTo("context").at(-1)?.body).toMatchObject({
      url: OTHER_URL,
    });
  } finally {
    await harness.cleanup();
  }
});

test("account mismatch and offline cache are distinct, and neither offers a page attachment", async () => {
  const harness = await launch("consented");
  try {
    const hash = await knownIndexHash(`url:${normalizeKnownUrl(ORDER_URL)}`);
    harness.mock.setConfig((config) => {
      config.knownIndex.hashes = [hash];
    });
    const popup = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    await popup.route(`${harness.mock.origin}/api/capture/context`, (route) =>
      route.fulfill({ status: 409, json: { error: "conflict" } }),
    );
    await popupFor(popup, order);
    await expect(
      popup.getByRole("button", { name: "Sync account" }),
    ).toBeVisible();
    await expect(popup.getByRole("group", { name: "Ask Pi" })).toBeHidden();

    await harness.mock.close();
    await popupFor(popup, order);
    await expect(
      popup.getByText(/Known from the last sync\. Cubby is unavailable/u),
    ).toBeVisible();
    await expect(popup.getByRole("group", { name: "Ask Pi" })).toBeHidden();
    await expect(
      popup.getByRole("button", { name: "Retry sync" }),
    ).toBeVisible();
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
        const start = (mode: string, includedOnly?: true) =>
          chrome.runtime.sendMessage({
            type: "investigate",
            targetKind: "purchase",
            shortcode,
            url,
            tabId: tab.id,
            targetLabel: "Synthetic lamp",
            reconciliation: { mode },
            ...(includedOnly && { includedOnly }),
          });
        await Promise.all([start("fill_gaps"), start("fill_gaps")]);
        await start("refresh_all");
        await start("refresh_all", true);
      },
      { url: ORDER_URL, shortcode: purchase.shortcode },
    );
    expect(
      harness.mock.investigations.map((row) => Boolean(row.initialObservation)),
    ).toEqual([true, false, true, true]);
    expect(harness.mock.investigations.at(-1)).toMatchObject({
      includedOnly: true,
    });
  } finally {
    await harness.cleanup();
  }
});

test("panel never sends a rejected member URL when skipping a wait", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.contexts.set(ORDER_URL, { purchase });
    const popup = await connect(harness);
    const panel = await harness.context.newPage();
    await panel.goto(
      `chrome-extension://${harness.extensionId}/options.html?surface=sidepanel`,
    );
    const order = await visit(harness, ORDER_URL);
    await popupFor(popup, order);
    await popup.getByRole("button", { name: "Repair with Pi" }).click();
    await expect.poll(() => harness.mock.runStatuses.size).toBe(1);
    const [status] = harness.mock.runStatuses.values();
    if (!status) throw Error("Missing synthetic investigation");
    status.pendingIntervention = {
      interventionId: "first",
      taskId: "1",
      kind: "missing_url",
      prompt: "Which page?",
      openUrl: null,
    };
    const box = panel.locator(".run-intervention-box");
    const input = box.getByPlaceholder("Paste order URL (optional)");
    await input.fill(ORDER_URL);
    const note = box.getByPlaceholder("Note for Pi (optional)");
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
      panel.getByText("Enter a valid HTTPS page URL or clear the field."),
    ).toBeVisible();
    await input.fill(ORDER_URL);
    await box.getByRole("button", { name: "Continue" }).click();
    await expect(panel.getByText("Outside selection.")).toBeVisible();
    await expect(input).toHaveValue(ORDER_URL);
    await box.getByRole("button", { name: "Skip wait" }).click();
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
