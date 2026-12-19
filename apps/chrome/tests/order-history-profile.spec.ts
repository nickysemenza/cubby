import {
  browserHistoryProfile,
  type BrowserEvidenceClaim,
  type BrowserEvidenceResult,
} from "@cubby/schemas/browser-repair";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { expect, test } from "@playwright/test";

import {
  ACCOUNT,
  connect,
  fireAlarm,
  FIRST_ORDER,
  launch,
  LIST_URL,
  orderList,
  orderPage,
  ORDERS,
  passiveClips,
  popupFor,
  quiet,
  visit,
} from "./harness.ts";
import { shopAccount } from "./mock-cubby.ts";

test("generic order history requires the original store account to resume", async () => {
  const harness = await launch("consented");
  try {
    const html = await orderList(Object.keys(ORDERS));
    await harness.serve(
      LIST_URL,
      html.replace(
        "<main>",
        '<nav aria-label="My account" data-account-id="customer-42">' +
          '<a rel="me" href="/members/customer-42">My profile</a></nav><main>',
      ),
    );
    const options = await connect(harness);
    const history = await visit(harness, LIST_URL);
    const grant = harness.mock.config.grant.id;
    const key = "orderHistoryProfiles:" + grant;
    const digest = await sha256Hex(
      JSON.stringify([ACCOUNT, "/members/customer-42"]),
    );
    const pauseKey = "evidencePause:" + grant + ":" + digest;
    const stored = (key: string) =>
      harness.worker.evaluate(
        async (key) => (await chrome.storage.local.get(key))[key],
        key,
      );
    await popupFor(options, history);
    await options.locator("#settings > summary").click();
    const section = options.locator("#order-history-profiles");
    const status = section.getByRole("status");
    const enable = section.getByRole("button", {
      name: "Enable checks for this account",
    });
    await expect(enable).toBeVisible();

    harness.mock.contexts.set(ACCOUNT + "/", { vendorAccount: null });
    await enable.click();
    await expect(status).toHaveText(
      "The Cubby account for this store could not be verified.",
    );
    expect(await stored(key)).toBeUndefined();
    harness.mock.contexts.delete(ACCOUNT + "/");

    await enable.click();
    await expect
      .poll(() => stored(key))
      .toEqual([
        {
          vendorAccount: shopAccount.vendorAccountId,
          historyUrl: LIST_URL,
          accountIdentityDigest: digest,
        },
      ]);
    await expect(enable).toHaveCount(0);
    await expect(
      section.getByRole("link", {
        name: shopAccount.vendorName + " order history",
      }),
    ).toHaveAttribute("href", LIST_URL);
    expect(harness.mock.callsTo("context").at(-1)?.body).toMatchObject({
      url: ACCOUNT + "/",
    });
    expect(JSON.stringify(harness.mock.callsTo("context"))).not.toContain(
      LIST_URL,
    );
    const check = section.getByRole("button", { name: "Check this account" });
    const lastKey = "lastTracking:" + grant;
    const before = await stored(lastKey);
    harness.mock.setEvidence((request) => {
      if (request.action !== "claim") throw new Error("Unexpected report");
      return { action: "claim", version: 1, claim: null };
    });
    await check.click();
    await expect(status).toHaveText("No new check started for this account.");
    const selected = harness.mock.callsTo("commands/next").at(-1)?.body;
    expect(selected).toMatchObject({
      evidence: {
        action: "claim",
        checkHistory: {
          vendorAccount: shopAccount.vendorAccountId,
          history: { origin: ACCOUNT, key: await sha256Hex(LIST_URL) },
          accountIdentityDigest: digest,
        },
      },
    });
    expect(selected).not.toHaveProperty("histories");
    expect(JSON.stringify(selected)).not.toContain(LIST_URL);
    expect(await stored(lastKey)).toEqual(before);
    await section.getByRole("button", { name: "Pause checks" }).click();
    await expect(check).toHaveCount(0);
    await expect.poll(() => stored(pauseKey)).toBe(true);
    // An already rendered button cannot start a check after pause.
    const stale = await options.evaluate(
      ({ grantId, history }) =>
        chrome.runtime.sendMessage({ type: "check-now", grantId, history }),
      {
        grantId: grant,
        history: {
          vendorAccount: shopAccount.vendorAccountId,
          historyUrl: LIST_URL,
          accountIdentityDigest: digest,
        },
      },
    );
    expect(stale).toBe(0);
    expect(
      harness.mock
        .callsTo("commands/next")
        .filter((call) => JSON.stringify(call.body).includes('"checkHistory"')),
    ).toHaveLength(1);

    const setAccount = (id: string) =>
      history.evaluate((id) => {
        const nav = document.querySelector("nav")!;
        nav.dataset.accountId = id;
        nav.querySelector("a")!.href = "/members/" + id;
      }, id);
    const verify = section.getByRole("button", { name: "Verify this account" });
    await setAccount("customer-43");
    await verify.click();
    await expect(status).toHaveText(
      "Sign in to the original store account to resume.",
    );
    expect(await stored(pauseKey)).toBe(true);

    await setAccount("customer-42");
    await verify.click();
    await expect.poll(() => stored(pauseKey)).toBe(false);
    await section.getByRole("button", { name: "Stop checking" }).click();
    await expect.poll(() => stored(key)).toEqual([]);
    await expect.poll(() => stored(pauseKey)).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});

for (const [suffix, scenario] of [
  ["?page=2", "observed"],
  ["?page=2", "selected"],
  ["?page=2", "continuation already claimed"],
  ["/page/2", "observed"],
  ["?pageNumber=2", "observed"],
  ["?p=2", "observed"],
  ["?page_number=2", "observed"],
  ["?page=2", "different run"],
  ["?page=2", "different order"],
  ["?page=2&token=secret", "unsafe"],
  ["/page/3", "unsafe"],
] as const)
  test(
    "an enrolled store checks the next link " + suffix + " · " + scenario,
    async () => {
      const harness = await launch("consented");
      try {
        const selected =
          scenario === "selected" ||
          scenario === "continuation already claimed";
        const { mock, context } = harness;
        mock.setConfig((config) => {
          const hour = new Date().getUTCHours();
          config.quietHours = selected
            ? { timeZone: "UTC", startHour: hour, endHour: (hour + 2) % 24 }
            : { timeZone: "UTC", startHour: 0, endHour: 0 };
        });
        const options = await connect(harness);
        if (selected) expect(mock.callsTo("commands/next")).toHaveLength(0);
        else
          await expect
            .poll(() => mock.callsTo("commands/next").length)
            .toBeGreaterThan(0);
        const profile = browserHistoryProfile.parse({
          vendorAccount: shopAccount.vendorAccountId,
          historyUrl: LIST_URL,
          accountIdentityDigest: await sha256Hex(
            JSON.stringify([ACCOUNT, "/members/customer-42"]),
          ),
        });
        const key = "orderHistoryProfiles:" + mock.config.grant.id;
        const binding = { origin: ACCOUNT, key: await sha256Hex(LIST_URL) };
        const nextUrl = LIST_URL + suffix;
        const visits: string[] = [];
        await context.route(ACCOUNT + "/**", (route) => {
          if (!route.request().isNavigationRequest()) return route.abort();
          const url = route.request().url();
          visits.push(url);
          return route.fulfill({
            contentType: "text/html",
            body: `<nav aria-label="My account" data-account-id="customer-42">
           <a rel="me" href="/members/customer-42">Profile</a>
         </nav><main><h1>My purchases</h1>
           <a href="/detail?order_number=${url === nextUrl ? "SO-4567" : "SO-1234"}">${url === nextUrl ? "View invoice" : "View purchase details"}</a>
           ${
             url === LIST_URL
               ? `
             <a aria-label="View invoice" href="/docs?order_number=SO-4567">Cancel order</a>
             <a aria-hidden="true" href="/docs?order_number=SO-4567">View invoice</a>
             <form><a href="/docs?order_number=SO-4567">Invoice</a></form>
           `
               : ""
           }
           ${url === LIST_URL ? '<nav aria-label="Order pages"><span aria-current="page">1</span><a href="' + nextUrl + '">2</a></nav>' : ""}
         </main>`,
          });
        });
        const results: BrowserEvidenceResult[] = [];
        const drains: boolean[] = [];
        let issued = 0;
        mock.setEvidence((request) => {
          if (request.action === "claim") {
            if (selected && request.checkHistory) {
              expect(request.checkHistory.resume).toBe(
                issued ? "RUN-AAAA" : undefined,
              );
              expect(request.histories).toBeUndefined();
            }
            const enabled = (
              selected
                ? request.checkHistory && [request.checkHistory]
                : request.histories
            )?.some(
              (p) =>
                p.history.key === binding.key &&
                p.history.origin === ACCOUNT &&
                p.vendorAccount === profile.vendorAccount &&
                p.accountIdentityDigest === profile.accountIdentityDigest,
            );
            let claim: BrowserEvidenceClaim | null = null;
            if (
              enabled &&
              !(scenario === "continuation already claimed" && issued === 1) &&
              issued === results.length &&
              issued < 2 &&
              (!issued ||
                (results[0]?.kind === "missing_order" &&
                  results[0].nextPage === 2))
            ) {
              drains.push(!!request.pendingOnly);
              issued++;
              claim = {
                run: (issued === 2 && scenario === "different run"
                  ? "RUN-BBBB"
                  : "RUN-AAAA") as BrowserEvidenceClaim["run"],
                lease: crypto.randomUUID(),
                automatic: true,
                expiresAt: new Date(Date.now() + 90000).toISOString(),
                target: {
                  kind: "missing_order",
                  vendorAccount: profile.vendorAccount,
                  accountIdentityDigest: profile.accountIdentityDigest,
                  history: binding,
                  page: issued,
                  orderNumber:
                    issued === 2 && scenario === "different order"
                      ? "SO-5678"
                      : "SO-4567",
                },
              };
            }
            return { action: "claim", version: 1, claim };
          }
          if (request.action === "report") results.push(request.result);
          if (request.action === "report" || request.action === "check")
            return { action: request.action, version: 1, accepted: true };
          throw new Error("Unexpected evidence request");
        });
        await options.evaluate(
          ({ key, profile }) => chrome.storage.local.set({ [key]: [profile] }),
          { key, profile },
        );
        if (suffix === "/page/2") {
          // A previous attempt lost the report before it reached Cubby.
          const prior = await sha256Hex(
            JSON.stringify([
              mock.config.grant.id,
              "RUN-AAAA",
              profile.vendorAccount,
              "SO-4567",
              profile.accountIdentityDigest,
              binding.key,
              2,
              LIST_URL + "?page=2",
            ]),
          );
          await options.evaluate(
            (id) =>
              chrome.storage.local.set({
                observedPages: { [id]: Date.now() + 60_000 },
              }),
            prior,
          );
        }
        if (selected) {
          const count = await options.evaluate(
            ({ grantId, history }) =>
              chrome.runtime.sendMessage({
                type: "check-now",
                grantId,
                history,
              }),
            { grantId: mock.config.grant.id, history: profile },
          );
          if (scenario === "continuation already claimed") {
            expect(count).toBe(1);
            expect(results).toMatchObject([
              { kind: "missing_order", nextPage: 2 },
            ]);
            expect(visits).toEqual([LIST_URL]);
            expect(mock.callsTo("commands/next")).toHaveLength(2);
            return;
          }
          expect(count).toBe(2);
        } else await fireAlarm(harness, "cubby-tasks");
        if (scenario !== "observed" && !selected) {
          await expect
            .poll(() => results.at(-1), { timeout: 10000 })
            .toMatchObject({
              kind: "refused",
              reason: scenario === "unsafe" ? "redirect" : "unavailable",
            });
          expect(visits).toEqual([LIST_URL]);
          expect(JSON.stringify(mock.calls)).not.toContain(nextUrl);
          return;
        }
        const fingerprints = () =>
          options.evaluate(async () =>
            Object.keys(
              (await chrome.storage.local.get("observedPages")).observedPages ??
                {},
            ),
          );
        await expect
          .poll(() => results, { timeout: 20000 })
          .toMatchObject([
            {
              kind: "missing_order",
              orderFound: false,
              hasNextPage: true,
              nextPage: 2,
            },
            {
              kind: "missing_order",
              orderFound: true,
              hasNextPage: false,
              finalUrl: ACCOUNT + "/",
            },
          ]);
        expect(await fingerprints()).toEqual([
          expect.stringMatching(/^[a-f0-9]{64}$/u),
        ]);
        expect(drains).toEqual([false, !selected]);
        expect(visits).toEqual([LIST_URL, nextUrl]);
        expect(JSON.stringify(results)).not.toContain(LIST_URL);
        expect(JSON.stringify(mock.calls)).not.toContain(nextUrl);
        expect(JSON.stringify(mock.callsTo("commands/next"))).not.toContain(
          LIST_URL,
        );
        expect(mock.clips).toEqual([]);
      } finally {
        await harness.cleanup();
      }
    },
  );

for (const [site, route, menu, path, id] of [
  [
    "amazon",
    "/your-orders/orders",
    "nav-al-your-account",
    "/gp/profile/",
    "amzn1.account.FIXTURE1234",
  ],
  ["ebay", "/mye/myebay/purchase", "gh-ug", "/usr/", "fixture-buyer"],
] as const) {
  test(`existing ${site} grant retains its digest and resumes only on its account`, async () => {
    const harness = await launch("consented");
    try {
      const url = "https://www." + site + ".com" + route;
      harness.mock.contexts.set(new URL(url).origin + "/", {
        vendorAccount: {
          shortcode: shopAccount.vendorAccountId,
          vendorName: shopAccount.vendorName,
        },
      });
      const html = await orderList(Object.keys(ORDERS));
      await harness.serve(
        url,
        html.replace(
          "<main>",
          `<nav id="${menu}"><a href="${path}${id}X">Profile</a></nav><main>`,
        ),
      );
      const options = await connect(harness);
      const grant = harness.mock.config.grant.id;
      const digest = await sha256Hex(site + ":" + id);
      const key = site + ":" + grant;
      const pause = "evidencePause:" + grant + ":" + digest;
      const profiles = "orderHistoryProfiles:" + grant;
      let newDigest = digest;
      const stored = () =>
        harness.worker.evaluate(
          async (keys) => chrome.storage.local.get(keys),
          [key, pause, profiles, "evidencePause:" + grant + ":" + newDigest],
        );
      await harness.worker.evaluate(
        async (values) => chrome.storage.local.set(values),
        { [key]: digest, [pause]: true },
      );
      const history = await visit(harness, url);
      await popupFor(options, history);
      await options.locator("#settings > summary").click();
      const section = options.locator("#order-history-profiles");
      const verify = section.getByRole("button", {
        name: "Verify this account",
      });
      await expect(section).toContainText("Saved sign-in");
      await expect(section).toContainText("Order checks paused");
      await expect(verify).toBeVisible();
      // Refresh the enrollment list while its old controls are still painted.
      // Once a listener is detached its button must stop accepting clicks.
      const retired = await verify.elementHandle();
      await harness.worker.evaluate(
        async (key) => chrome.storage.local.set({ [key]: true }),
        pause + "-other",
      );
      await expect
        .poll(() => retired.evaluate((node) => node.isConnected))
        .toBe(false);
      expect(await retired.evaluate((node) => node.matches(":disabled"))).toBe(
        true,
      );
      await verify.click();
      await expect(section.getByRole("status")).toHaveText(
        "Sign in to the original store account to resume.",
      );
      expect(await stored()).toEqual({ [key]: digest, [pause]: true });
      await history
        .locator("#" + menu + " a")
        .evaluate((a, href) => a.setAttribute("href", href), path + id);
      await verify.click();
      await expect.poll(stored).toEqual({ [key]: digest, [pause]: false });
      // A rolling redesign can expose the same account in both formats.
      // New opt-ins use the full origin and path, but the second marker
      // cannot enroll an account that already has a grant.
      if (site === "ebay") {
        await history.evaluate((id) => {
          const menu = document.createElement("nav");
          menu.setAttribute("aria-label", "My account");
          menu.dataset.accountId = id;
          menu.innerHTML = `<a rel="me" href="/members/${id}">Profile</a>`;
          document.body.prepend(menu);
        }, id);
        newDigest = await sha256Hex(
          JSON.stringify([new URL(url).origin, "/members/" + id]),
        );
      }
      const enable = section.getByRole("button", {
        name: "Add another account",
      });
      await enable.click();
      await expect(section.getByRole("status")).toHaveText(
        "This account is already enrolled.",
      );
      expect(await stored()).toEqual({ [key]: digest, [pause]: false });
      await section.getByRole("button", { name: "Pause checks" }).click();
      await expect.poll(stored).toEqual({ [key]: digest, [pause]: true });
      await section.getByRole("button", { name: "Stop checking" }).click();
      await expect.poll(stored).toEqual({});
      await expect(
        options.getByRole("button", { name: "Use this account" }),
      ).toHaveCount(0);
      await section
        .getByRole("button", { name: "Enable checks for this account" })
        .click();
      await expect.poll(stored).toEqual({
        [profiles]: [
          {
            historyUrl: url,
            vendorAccount: shopAccount.vendorAccountId,
            accountIdentityDigest: newDigest,
          },
        ],
        ["evidencePause:" + grant + ":" + newDigest]: false,
      });
    } finally {
      await harness.cleanup();
    }
  });

  test(`existing ${site} grant converts explicitly via Use this order history`, async () => {
    const harness = await launch("consented");
    try {
      const origin = "https://www." + site + ".com";
      const url = origin + route;
      const siblingUrl = "https://orders." + site + ".com" + route;
      const detailUrl = origin + "/orders/" + FIRST_ORDER;
      const listHtml = await orderList(Object.keys(ORDERS));
      const detailHtml = await orderPage(FIRST_ORDER);
      const withAccount = (html: string, accountId: string) =>
        html.replace(
          "<main>",
          `<nav id="${menu}"><a href="${path}${accountId}">Profile</a></nav><main>`,
        );
      await harness.serve(url, withAccount(listHtml, id + "X"));
      await harness.serve(url + "?page=2", withAccount(listHtml, id));
      await harness.serve(detailUrl, withAccount(detailHtml, id));
      await harness.serve(siblingUrl, withAccount(listHtml, id));

      const options = await connect(harness);
      const grant = harness.mock.config.grant.id;
      const digest = await sha256Hex(site + ":" + id);
      const key = site + ":" + grant;
      const pause = "evidencePause:" + grant + ":" + digest;
      const profiles = "orderHistoryProfiles:" + grant;
      let newDigest = digest;
      const stored = () =>
        harness.worker.evaluate(
          async (keys) => chrome.storage.local.get(keys),
          [key, pause, profiles, "evidencePause:" + grant + ":" + newDigest],
        );
      await harness.worker.evaluate(
        async (values) => chrome.storage.local.set(values),
        { [key]: digest, [pause]: true },
      );

      const section = options.locator("#order-history-profiles");
      const status = section.getByRole("status");
      const anyUseHistory = section.getByRole("button", {
        name: "Use this order history",
      });
      const history = await visit(harness, url);
      const openSettings = async () => {
        await popupFor(options, history);
        await expect(options.locator("#page-state")).toHaveText(
          "No matching record in Cubby.",
        );
        await options.locator("#settings > summary").click();
      };

      // Without trusted Cubby account context, explicit conversion is hidden.
      await openSettings();
      await expect(section).toContainText("Saved sign-in");
      await expect(anyUseHistory).toHaveCount(0);

      const accountContext = {
        vendorAccount: {
          shortcode: shopAccount.vendorAccountId,
          vendorName: shopAccount.vendorName,
        },
      };
      harness.mock.contexts.set(origin + "/", accountContext);
      harness.mock.contexts.set(
        new URL(siblingUrl).origin + "/",
        accountContext,
      );

      // Query string on the order history URL is not eligible.
      await history.goto(url + "?page=2");
      await openSettings();
      await expect(section).toContainText("Saved sign-in");
      await expect(anyUseHistory).toHaveCount(0);

      // A single-order page on the exact origin is not an order history page.
      await history.goto(detailUrl);
      await openSettings();
      await expect(section).toContainText("Saved sign-in");
      await expect(anyUseHistory).toHaveCount(0);

      // A query-free order history page on a sibling origin is not exact origin.
      await history.goto(siblingUrl);
      await openSettings();
      await expect(
        section.getByRole("button", {
          name: "Enable checks for this account",
        }),
      ).toBeVisible();
      await expect(anyUseHistory).toHaveCount(0);

      await history.goto(url);
      await openSettings();
      const savedRow = section
        .locator("#order-history-controls > .actions")
        .filter({ hasText: "Saved sign-in" });
      const useHistory = savedRow.getByRole("button", {
        name: "Use this order history",
      });
      await expect(savedRow).toContainText("Order checks paused");
      await expect(useHistory).toBeVisible();

      // Refuse conversion when signed into another store account.
      await useHistory.click();
      await expect(status).toHaveText(
        "Sign in to the original store account to resume.",
      );
      expect(await stored()).toEqual({ [key]: digest, [pause]: true });

      // Switch to the original account; on rolling redesign expose the new
      // origin-bound marker alongside the old marker.
      await history
        .locator("#" + menu + " a")
        .evaluate((a, href) => a.setAttribute("href", href), path + id);
      if (site === "ebay") {
        await history.evaluate((accountId) => {
          const nav = document.createElement("nav");
          nav.setAttribute("aria-label", "My account");
          nav.dataset.accountId = accountId;
          nav.innerHTML = `<a rel="me" href="/members/${accountId}">Profile</a>`;
          document.body.prepend(nav);
        }, id);
        newDigest = await sha256Hex(JSON.stringify([origin, "/members/" + id]));
        expect(newDigest).not.toBe(digest);
      }

      // Refuse conversion when server context changed after the popup opened.
      harness.mock.contexts.set(origin + "/", { vendorAccount: null });
      await useHistory.click();
      await expect(status).toHaveText(
        "The Cubby account for this store could not be verified.",
      );
      expect(await stored()).toEqual({ [key]: digest, [pause]: true });
      harness.mock.contexts.set(origin + "/", accountContext);

      const retiredUseHistory = await useHistory.elementHandle();
      await useHistory.click();
      await expect(status).toHaveText(
        "Order history saved. Your pause setting is unchanged.",
      );
      const expectedProfile = {
        vendorAccount: shopAccount.vendorAccountId,
        historyUrl: url,
        accountIdentityDigest: digest,
      };
      await expect.poll(stored).toEqual({
        [key]: null,
        [pause]: true,
        [profiles]: [expectedProfile],
      });
      await expect
        .poll(() => retiredUseHistory.evaluate((node) => node.isConnected))
        .toBe(false);
      expect(
        await retiredUseHistory.evaluate((node) => node.matches(":disabled")),
      ).toBe(true);
      await expect(
        section.locator("#order-history-controls > .actions"),
      ).toHaveCount(1);
      await expect(section).not.toContainText("Saved sign-in");
      await expect(anyUseHistory).toHaveCount(0);
      await expect(
        section.getByRole("button", { name: "Add another account" }),
      ).toHaveCount(0);
      await expect(
        section.getByRole("button", {
          name: "Enable checks for this account",
        }),
      ).toHaveCount(0);
      await expect(
        section.getByRole("link", {
          name: shopAccount.vendorName + " order history",
        }),
      ).toHaveAttribute("href", url);
      await expect(section).toContainText("Order checks paused");
      await expect(
        section.getByRole("button", { name: "Check this account" }),
      ).toHaveCount(0);

      await openSettings();
      await expect(anyUseHistory).toHaveCount(0);
      // Verify resume of the migrated profile: refuse wrong account, then resume.
      const verify = section.getByRole("button", {
        name: "Verify this account",
      });
      await expect(verify).toBeVisible();
      await history
        .locator("#" + menu + " a")
        .evaluate((a, href) => a.setAttribute("href", href), path + id + "X");
      await verify.click();
      await expect(status).toHaveText(
        "Sign in to the original store account to resume.",
      );
      expect(await stored()).toEqual({
        [key]: null,
        [pause]: true,
        [profiles]: [expectedProfile],
      });
      await history
        .locator("#" + menu + " a")
        .evaluate((a, href) => a.setAttribute("href", href), path + id);
      await verify.click();
      await expect(status).toHaveText("Account verified for eligible checks.");
      await expect.poll(stored).toEqual({
        [key]: null,
        [pause]: false,
        [profiles]: [expectedProfile],
      });
      await expect(section).not.toContainText("Order checks paused");
      await expect(verify).toHaveCount(0);
      await expect(
        section.getByRole("button", { name: "Check this account" }),
      ).toBeVisible();
      // The next discovery uses the selected history, without sending
      // its path or offering the previous order-number route in parallel.
      harness.mock.setEvidence(() => ({
        action: "claim",
        version: 1,
        claim: null,
      }));
      await options.evaluate(
        (grantId) => chrome.runtime.sendMessage({ type: "check-now", grantId }),
        grant,
      );
      const body = harness.mock.callsTo("commands/next").at(-1)?.body;
      expect(body).toMatchObject({
        histories: [
          {
            vendorAccount: shopAccount.vendorAccountId,
            accountIdentityDigest: digest,
            history: { origin, key: await sha256Hex(url) },
          },
        ],
        evidence: { action: "claim" },
      });
      expect(body).not.toHaveProperty("evidence." + site + "Profile");
      expect(JSON.stringify(body)).not.toContain(url);
    } finally {
      await harness.cleanup();
    }
  });
}

test("a store order grid uses the host and visible order numbers and exposes Reconcile now without passive upload or enrollment", async () => {
  const harness = await launch("consented");
  try {
    const historyUrl = `${ACCOUNT}/account/orders`;
    const rows = Array.from({ length: 6 }, (_, i) => ({
      printed: String(601231 + i),
      opaque: String(2001 + i).padStart(32, "b"),
      date: "May " + (i + 1) + ", 2026",
      total: "$" + (41 + i) + ".00",
    }));
    await harness.serve(
      historyUrl,
      `<!doctype html><html><head><meta charset="utf-8" /><title>Order History - Example Shop</title></head><body>
        <nav aria-label="My account" data-account-id="customer-42">
          <a rel="me" href="/members/customer-42">My profile</a>
        </nav>
        <main>
          <h1>Order History</h1>
          <div role="grid" aria-label="Order History">
            ${rows
              .map(
                (row) =>
                  `<div role="row"><span role="gridcell">#${row.printed}</span><span role="gridcell">Delivered ${row.date} · ${row.total}</span><span role="gridcell"><a href="/account/orders/${row.opaque}">View order</a></span></div>`,
              )
              .join("\n")}
          </div>
        </main>
      </body></html>`,
    );

    const options = await connect(harness);
    const grant = harness.mock.config.grant.id;
    const profilesKey = "orderHistoryProfiles:" + grant;
    const stored = (key: string) =>
      harness.worker.evaluate(
        async (key) => (await chrome.storage.local.get(key))[key],
        key,
      );

    const history = await visit(harness, historyUrl);
    await popupFor(options, history);

    await expect
      .poll(() => harness.mock.callsTo("context").length)
      .toBeGreaterThanOrEqual(1);

    const current = options.locator("#current");
    for (const code of [shopAccount.vendorId, shopAccount.vendorAccountId]) {
      await expect(
        current.getByRole("link").filter({ hasText: code }),
      ).toHaveAttribute("href", new RegExp("/" + code + "$", "u"));
    }
    const ask = current.getByRole("group", { name: "Ask Pi" });
    await expect(
      ask.getByRole("combobox", { name: "Reconcile now" }),
    ).toBeVisible();
    await expect(
      ask.getByRole("checkbox", { name: /Attach this page/u }),
    ).toHaveCount(0);

    await options.locator("#debug-drawer > summary").click();
    const paired = options.locator(
      '#debug-meta dt:text-is("Order rows with Pi links") + dd',
    );
    await expect(paired).toHaveText("6 of 6");
    await quiet();

    await options.locator("#settings > summary").click();
    const section = options.locator("#order-history-profiles");
    await expect(
      section.getByRole("button", { name: "Enable checks for this account" }),
    ).toHaveCount(0);
    await expect(
      section.getByRole("button", { name: "Use this order history" }),
    ).toHaveCount(0);
    expect(await stored(profilesKey)).toBeUndefined();

    const contextCalls = harness.mock.callsTo("context");
    expect(contextCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of contextCalls) {
      expect(call.body).toEqual({
        url: ACCOUNT + "/",
        visibleOrderIds: rows.map((row) => row.printed),
      });
    }
    expect(passiveClips(harness)).toEqual([]);
    expect(harness.mock.clips).toEqual([]);
    expect(harness.mock.uploads.size).toBe(0);
    expect(harness.mock.investigations).toEqual([]);

    const serializedCalls = JSON.stringify(harness.mock.calls);
    expect(serializedCalls).not.toContain("/account/orders");
    expect(serializedCalls).not.toContain("Order History");

    for (const row of rows) {
      expect(serializedCalls).not.toContain(row.opaque);
      expect(serializedCalls).not.toContain(row.total);
    }

    // A longer history can exceed the final navigation budget even when
    // every detail URL was paired locally.
    await history.locator('[role="grid"]').evaluate((grid) => {
      const first = grid.querySelector('[role="row"]')!;
      for (let i = 6; i < 41; i++) {
        const clone = first.cloneNode(true) as HTMLElement;
        clone.querySelector('[role="gridcell"]')!.textContent =
          "#" + (601231 + i);
        clone.querySelector("a")!.href =
          "/account/orders/" + String(2001 + i).padStart(32, "b");
        grid.append(clone);
      }
    });
    await options.locator("#debug-refresh").click();
    await expect(paired).toHaveText("40 of 41");

    await history.locator('[role="grid"] a').evaluateAll((links) => {
      for (const link of links)
        link.setAttribute("href", "/account/orders/shared");
    });
    await options.locator("#debug-refresh").click();
    await expect(paired).toHaveText("No unique row links");
  } finally {
    await harness.cleanup();
  }
});
