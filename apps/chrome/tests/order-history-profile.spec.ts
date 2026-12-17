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
  launch,
  LIST_URL,
  orderList,
  ORDERS,
  popupFor,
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
    expect(harness.mock.callsTo("context").at(-1)?.body).toMatchObject({
      url: ACCOUNT + "/",
    });
    expect(JSON.stringify(harness.mock.callsTo("context"))).not.toContain(
      LIST_URL,
    );
    await section.getByRole("button", { name: "Pause checks" }).click();
    await expect.poll(() => stored(pauseKey)).toBe(true);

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
        const { mock, context } = harness;
        mock.setConfig((config) => {
          config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
        });
        const options = await connect(harness);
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
            const enabled = request.histories?.some(
              (p) =>
                p.history.key === binding.key &&
                p.history.origin === ACCOUNT &&
                p.vendorAccount === profile.vendorAccount &&
                p.accountIdentityDigest === profile.accountIdentityDigest,
            );
            let claim: BrowserEvidenceClaim | null = null;
            if (
              enabled &&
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
        await fireAlarm(harness, "cubby-tasks");
        if (scenario !== "observed") {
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
        expect(drains).toEqual([false, true]);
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
