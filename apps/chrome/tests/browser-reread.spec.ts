import { connect, fireAlarm, launch } from "./harness.ts";
import type { MockCubby } from "./mock-cubby.ts";
import { expect, test } from "@playwright/test";
import { compactPageBundle } from "../src/compact-bundle.ts";

test("a Run can revisit a visible section beyond the text limit without widening private access", async ({
  page,
}) => {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Overview</h1><p>${"intro ".repeat(100)}</p><section data-private><h2>Statement</h2>private note</section><h2>Statement</h2><p data-sensitive>secret</p><p>Amount paid</p><h3>Taxes</h3><h3>Taxes</h3></main>`,
    }),
  );
  await page.goto("https://fixture.test/records");
  const read = async (sectionHint: string) =>
    (
      await page.evaluate(compactPageBundle, {
        text: 90,
        recipeHtml: 0,
        mode: "evidence" as const,
        sectionHint,
        jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
      })
    ).compactText;
  const original = await read("");
  expect(original).toContain("Overview");
  expect(original).not.toContain("Amount paid");
  const focused = await read("statement");
  expect(focused).toContain("Amount paid");
  expect(focused).not.toMatch(/private note|secret|Overview/);
  expect(await read("Taxes")).toBe(original);
  expect(await read(".*")).toBe(original);
});

test("a Run rereads the loaded document and follows an observed link in its own tab", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  const { mock, context } = harness;
  const url = "https://shop.example.com/history";
  const detail = "https://shop.example.com/order/details";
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
        body: `<title>Fixture</title><main><h1>Orders</h1><p>${"Order line ".repeat(40)}</p><a href="${detail}">View order details</a><script>document.write(sessionStorage.getItem("test") || "Fresh tab"); sessionStorage.setItem("test","Retained tab")</script></main>`,
      });
    });
    const queue = (
      kind: "read" | "reread" | "follow",
      address: string,
      run: string,
    ) =>
      mock.commands.push({
        id: crypto.randomUUID(),
        claimToken: crypto.randomUUID(),
        runShortcode: run as MockCubby["commands"][number]["runShortcode"],
        kind,
        url: address,
        expectedHost: "shop.example.com",
        sectionHint: null,
        claimExpiresAt: new Date(Date.now() + 90000).toISOString(),
      });
    function status(run: string, state: "running" | "cancelled") {
      mock.runStatuses.set(run, {
        runShortcode: run as MockCubby["commands"][number]["runShortcode"],
        status: state,
        stage: null,
        summary: null,
        targetLabel: null,
        targetShortcode: null,
        steps: [],
        pendingIntervention: null,
        pendingProposal: null,
        runUrl: "/runs/" + run,
      });
    }
    status("RUN-AAAA", "running");
    status("RUN-BBBB", "running");
    queue("read", url + "#current", "RUN-AAAA");
    const page = await connect(harness);
    await expect.poll(() => mock.results.length).toBe(1);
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
    queue("follow", detail, "RUN-AAAA");
    queue("reread", detail, "RUN-BBBB");
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length, { timeout: 25000 }).toBe(4);
    expect(
      mock.results.map((r) =>
        r.outcome === "completed"
          ? r.observation.text.match(/Fresh tab|Retained tab/u)?.[0]
          : [r.errorCode, r.errorMessage, visits],
      ),
    ).toEqual(["Fresh tab", "Fresh tab", "Retained tab", "Fresh tab"]);
    expect(visits).toEqual([url, detail, detail]);
    await expect
      .poll(async () => (await runner())?.taskId)
      .toBe("between-turns");
    const owned = context.pages().find((tab) => tab.url() === detail)!;
    await owned.bringToFront();
    await expect.poll(runner).toBeUndefined();
    await page.bringToFront();
    queue("reread", detail, "RUN-BBBB");
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => mock.results.length, { timeout: 12000 }).toBe(5);
    expect(visits).toEqual([url, detail, detail, detail]);
    await expect
      .poll(async () => (await runner())?.taskId)
      .toBe("between-turns");
    status("RUN-BBBB", "cancelled");
    await page.evaluate(() =>
      chrome.runtime.sendMessage({
        type: "run-status",
        runShortcode: "RUN-BBBB",
      }),
    );
    await expect.poll(runner).toBeUndefined();
    expect(context.pages().filter((tab) => tab.url() === detail)).toEqual([
      owned,
    ]);
    expect(owned.isClosed()).toBe(false);
    await page.close();
  } finally {
    await harness.cleanup();
  }
});
