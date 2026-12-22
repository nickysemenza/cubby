import {
  parcelSummary,
  desktopParcelDetails,
  dividedParcelDetails,
} from "./parcel-layout.ts";
import {
  BROWSER_EVIDENCE_MAX_PAGE,
  browserEvidenceDestination,
  browserEvidenceUrlMatches,
  verifiedParcelStatus,
  type BrowserEvidenceClaim,
  type BrowserEvidenceRequest,
  type BrowserEvidenceResult,
  type BrowserEvidenceTarget,
} from "@cubby/schemas/browser-repair";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { expect, test } from "@playwright/test";

import { isDeniedUrl, verificationDestination } from "../src/deny-list.ts";
import { connect, fireAlarm, launch, orderList, ORDERS } from "./harness.ts";

const orderNumber = "12-34567-89012";
const STORE_ORIGIN = "https://store.example";
const STORE_HISTORY_URL = `${STORE_ORIGIN}/orders`;
const STORE_VENDOR_ACCOUNT = "VACCT-SHP22" as Extract<
  BrowserEvidenceTarget,
  { kind: "missing_order" }
>["vendorAccount"];
const storeNav = (account = "fixture-buyer") =>
  `<nav aria-label="My account" data-account-id="${account}"><a rel="me" href="/account/${account}">Account</a></nav>`;
const storeIdentity = (account = "fixture-buyer") =>
  sha256Hex(JSON.stringify([STORE_ORIGIN, `/account/${account}`]));
const storeProfile = async (
  identity?: string,
  historyUrl = STORE_HISTORY_URL,
) => ({
  vendorAccount: STORE_VENDOR_ACCOUNT,
  historyUrl,
  accountIdentityDigest: identity ?? (await storeIdentity()),
});
const storeOrderTarget = async (
  overrides: {
    identity?: string;
    orderNumber?: string;
    page?: number;
  } = {},
) => ({
  kind: "missing_order" as const,
  accountIdentityDigest: overrides.identity ?? (await storeIdentity()),
  vendorAccount: STORE_VENDOR_ACCOUNT,
  history: {
    origin: STORE_ORIGIN,
    key: await sha256Hex(STORE_HISTORY_URL),
  },
  orderNumber: overrides.orderNumber ?? orderNumber,
  page: overrides.page ?? 1,
});

const trackingDestination = (origin: string, trackingNumber: string) => ({
  kind: "carrier_tracking" as const,
  destinationUrl: `${origin}/track?id=${trackingNumber}`,
  trackingNumber,
});

const DEFAULT_TRACKING_SITES = [
  { origin: "https://www.ups.com", label: "UPS" },
  { origin: "https://tools.usps.com", label: "USPS" },
  { origin: "https://www.fedex.com", label: "FedEx" },
];

async function setup(
  target: BrowserEvidenceTarget,
  html: string,
  options: {
    parcelReview?: boolean;
    legacy?: boolean;
    loseReport?: boolean;
    automatic?: boolean;
    revokedBeforeNavigation?: boolean;
    restricted?: boolean;
    enroll?: boolean;
  } = {},
) {
  const harness = await launch(options.restricted ? "restricted" : "consented");
  harness.mock.setConfig((config) => {
    config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    config.trackingSites = DEFAULT_TRACKING_SITES;
  });
  const claim: BrowserEvidenceClaim = {
    ...(options.automatic ? { automatic: true as const } : {}),
    run: "RUN-AAAA" as BrowserEvidenceClaim["run"],
    lease: "00000000-0000-4000-8000-000000000024",
    expiresAt: new Date(Date.now() + 90_000).toISOString(),
    target,
  };
  const grantId = harness.mock.config.grant.id;
  const origin = browserEvidenceDestination(target)!;
  const expectedOrderUrl =
    target.kind === "missing_order"
      ? target.page === 1
        ? STORE_HISTORY_URL
        : `${STORE_HISTORY_URL}?page=${target.page}`
      : undefined;
  if (target.kind === "carrier_tracking" && options.enroll !== false) {
    await harness.worker.evaluate(
      async ([key, siteOrigin]) =>
        chrome.storage.local.set({ [key]: [siteOrigin] }),
      [`trackingOrigins:${grantId}`, origin.origin] as const,
    );
  }
  if (target.kind === "missing_order" && options.enroll !== false) {
    const profile = await storeProfile(target.accountIdentityDigest);
    const seed: Record<string, unknown> = {
      [`orderHistoryProfiles:${grantId}`]: [profile],
    };
    if (target.page > 1 && expectedOrderUrl) {
      const fingerprint = await sha256Hex(
        JSON.stringify([
          grantId,
          claim.run,
          target.vendorAccount,
          target.orderNumber,
          target.accountIdentityDigest,
          target.history.key,
          target.page,
          expectedOrderUrl,
        ]),
      );
      seed.observedPages = { [fingerprint]: Date.now() + 60_000 };
    }
    await harness.worker.evaluate(
      async (values) => chrome.storage.local.set(values),
      seed,
    );
  }
  const visited: string[] = [];
  let visits = 0;
  await harness.context.route(
    (url) => url.origin === origin.origin,
    (route) => {
      visited.push(route.request().url());
      visits += 1;
      const matched = expectedOrderUrl
        ? route.request().url() === expectedOrderUrl
        : browserEvidenceUrlMatches(target, route.request().url());
      if (!matched) return route.fulfill({ status: 404 });
      return route.fulfill({ contentType: "text/html", body: html });
    },
  );
  const requests: BrowserEvidenceRequest[] = [];
  const results: BrowserEvidenceResult[] = [];
  let given = false;
  harness.mock.setEvidence(
    (request) => {
      requests.push(request);
      switch (request.action) {
        case "claim": {
          const next = given ? null : claim;
          given = true;
          return { action: "claim", version: 1, claim: next };
        }
        case "check":
          return {
            action: "check",
            version: 1,
            accepted: !options.revokedBeforeNavigation,
          };
        case "report":
          results.push(request.result);
          if (options.loseReport) return null;
          return { action: "report", version: 1, accepted: true };
        default:
          throw new Error(`Unexpected evidence action: ${String(request)}`);
      }
    },
    options.parcelReview,
    options.legacy,
  );
  return {
    harness,
    visited,
    visits: () => visits,
    results,
    requests,
    async start() {
      const page = await connect(harness);
      await page.close();
    },
  };
}

test("a same-address reload invalidates a background order observation", async () => {
  const target = await storeOrderTarget();
  const fixture = await setup(
    target,
    `${storeNav()}
    <main><h1>Purchase history</h1>
    <a href="/details?orderId=${orderNumber}">View order details</a></main>`,
    { automatic: true },
  );
  try {
    // Reload the disposable tab after extraction but before Chrome delivers
    // the result. Identical URLs alone cannot establish document identity.
    await fixture.harness.worker.evaluate(() => {
      const execute = chrome.scripting.executeScript.bind(chrome.scripting);
      Object.defineProperty(chrome.scripting, "executeScript", {
        configurable: true,
        value: async (
          injection: Parameters<typeof chrome.scripting.executeScript>[0],
        ) => {
          const frames = await execute(injection);
          const first = frames[0]?.result;
          if (
            first &&
            typeof first === "object" &&
            "kind" in first &&
            first.kind === "order"
          ) {
            const { tabId } = injection.target;
            const loaded = new Promise<void>((resolve) => {
              const listener = (id: number, change: { status?: string }) => {
                if (id === tabId && change.status === "complete") {
                  chrome.tabs.onUpdated.removeListener(listener);
                  resolve();
                }
              };
              chrome.tabs.onUpdated.addListener(listener);
            });
            await chrome.tabs.reload(tabId, { bypassCache: true });
            await loaded;
          }
          return frames;
        },
      });
    });
    await fixture.start();
    await expect.poll(fixture.visits).toBeGreaterThan(1);
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "unavailable" }]);
  } finally {
    await fixture.harness.cleanup();
  }
});

for (const reference of ["same-origin", "paired"] as const)
  test(`bound retailer evidence observes only the exact requested order · ${reference}`, async () => {
    const target = await storeOrderTarget({ page: 9 });
    const fixture = await setup(
      target,
      `
    <title>Purchase history</title>
    ${storeNav()}
    <main>
      <h1>Purchase history</h1>
      ${reference === "same-origin" ? `<a href="/orders/details?orderId=${orderNumber}">View order details</a>` : `<section><h2>Orders</h2><section role="region"><div><span>Order number:</span><span>${orderNumber}</span></div><a href="https://vod.store.example/vod/FetchOrderDetails?orderId=${orderNumber}">View order details</a></section></section>`}
      <button>Buy this item again</button>
      <p>Synthetic private detail that should never be uploaded</p>
    </main>`,
      { automatic: true },
    );
    try {
      await fixture.harness.worker.evaluate(
        (key) => chrome.storage.local.set({ [key]: Date.now() }),
        `lastTracking:${fixture.harness.mock.config.grant.id}`,
      );
      await fixture.start();
      await expect
        .poll(() => fixture.results)
        .toEqual([
          {
            kind: "missing_order",
            orderFound: true,
            accountIdentityDigest: target.accountIdentityDigest,
            finalUrl: browserEvidenceDestination(target)!.href,
            hasNextPage: false,
          },
        ]);
      expect(
        fixture.requests
          .map((request) => request.action)
          .filter((action) => action !== "claim"),
      ).toEqual(["check", "check", "report"]);
      await expect
        .poll(() => fixture.requests.filter((r) => r.action === "claim").length)
        .toBeGreaterThan(1);
      expect(
        fixture.requests.filter((r) => r.action === "claim")[1],
      ).toMatchObject({ pendingOnly: true });
      expect(fixture.harness.mock.clips).toEqual([]);
      expect(fixture.harness.mock.uploads.size).toBe(0);
    } finally {
      await fixture.harness.cleanup();
    }
  });

test("history scan limit leaves the missing order unresolved", async () => {
  const fixture = await setup(
    await storeOrderTarget({ page: BROWSER_EVIDENCE_MAX_PAGE }),
    `${storeNav()}
     <main><h1>Purchase history</h1>
       <a href="/details?orderId=12-34567-89013">View order details</a>
       <a rel="next" href="/orders?page=${BROWSER_EVIDENCE_MAX_PAGE + 1}">Next</a>
     </main>`,
    { automatic: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toMatchObject([
        { kind: "missing_order", orderFound: false, hasNextPage: true },
      ]);
    await expect
      .poll(() =>
        fixture.harness.worker.evaluate(async () => {
          const { activity } = await chrome.storage.local.get("activity");
          return Array.isArray(activity) ? activity[0] : undefined;
        }),
      )
      .toMatchObject({
        outcome: "needs_human",
        detail: "History scan limit reached. Order still unresolved.",
      });
  } finally {
    await fixture.harness.cleanup();
  }
});

test("scheduled update activates after its own evidence poll drains", async () => {
  const harness = await launch("consented", { updater: true });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  try {
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    await connect(harness);
    await harness.worker.evaluate(async () => {
      await chrome.alarms.clear("cubby-tasks");
      Object.defineProperty(chrome.runtime, "sendNativeMessage", {
        value: (
          _host: string,
          request: { cmd: string },
          done: (value: unknown) => void,
        ) => {
          if (request.cmd === "check") {
            void (async () => {
              await chrome.storage.session.set({ nativeAttempt: request.cmd });
              done({ ok: true, stagedVersion: "99.0.0.1" });
            })();
          } else {
            void chrome.storage.session.set({ nativeAttempt: request.cmd });
            done({ ok: false });
          }
        },
      });
    });
    harness.mock.setEvidence(async (request) => {
      if (request.action !== "claim") throw new Error("Unexpected request");
      started = true;
      await hold;
      return { action: "claim", version: 1, claim: null };
    });
    await fireAlarm(harness, "cubby-config");
    await expect.poll(() => started).toBe(true);
    const attempted = () =>
      harness.worker.evaluate(
        async () =>
          (await chrome.storage.session.get("nativeAttempt")).nativeAttempt,
      );
    await expect(attempted()).resolves.toBeUndefined();
    release();
    await expect.poll(attempted).toBe("activate");
  } finally {
    release();
    await harness.cleanup();
  }
});

for (const replaced of [false, true]) {
  test(
    replaced
      ? "deferred staged update drops the retry when staging changes"
      : "deferred staged update activates after the Run finishes without another download",
    async () => {
      const harness = await launch("consented", {
        updater: true,
        nativeProbe: true,
      });
      try {
        harness.mock.setConfig((config) => {
          config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
        });
        const options = await connect(harness);
        await options.close();
        await harness.worker.evaluate(async (changed) => {
          await chrome.alarms.clear("cubby-tasks");
          await chrome.storage.session.set({
            activeRuns: [
              {
                runShortcode: "RUN-AAAA",
                runUrl: "https://cubby.example/runs/RUN-AAAA",
                targetLabel: "Synthetic active run",
                startedAt: Date.now(),
              },
            ],
          });
          const calls: Array<{ host: string; cmd: string }> = [];
          (
            globalThis as typeof globalThis & {
              __updaterNativeCalls?: Array<{ host: string; cmd: string }>;
            }
          ).__updaterNativeCalls = calls;
          Object.defineProperty(chrome.runtime, "sendNativeMessage", {
            configurable: true,
            value: (
              host: string,
              request: { cmd: string },
              done: (value: unknown) => void,
            ) => {
              calls.push({ host, cmd: request.cmd });
              if (request.cmd === "check" || request.cmd === "status") {
                done({
                  ok: true,
                  stagedVersion:
                    changed && request.cmd === "status"
                      ? "99.0.0.2"
                      : "99.0.0.1",
                });
              } else {
                done({ ok: false });
              }
            },
          });
        }, replaced);

        const nativeCalls = () =>
          harness.worker.evaluate(
            () =>
              (
                globalThis as typeof globalThis & {
                  __updaterNativeCalls?: Array<{ host: string; cmd: string }>;
                }
              ).__updaterNativeCalls ?? [],
          );

        await fireAlarm(harness, "cubby-config");
        await expect
          .poll(async () => (await nativeCalls()).map((call) => call.cmd))
          .toContain("check");
        await expect
          .poll(() => nativeProbe(harness))
          .toMatchObject({
            data: {
              deferredUpdate: {
                version: "99.0.0.1",
                reason: "Waiting for active work to finish.",
              },
            },
          });

        const busyCalls = await nativeCalls();
        const busyCmds = busyCalls.map((call) => call.cmd);
        expect(busyCmds).not.toContain("activate");
        expect(busyCmds.filter((cmd) => cmd === "check")).toHaveLength(1);

        await harness.worker.evaluate(async () => {
          await chrome.storage.session.remove([
            "activeRuns",
            "activeRun",
            "selectedRunShortcode",
          ]);
        });

        await fireAlarm(harness, "cubby-tasks");
        await expect
          .poll(() => nativeProbe(harness))
          .not.toHaveProperty("data.deferredUpdate");
        const calls = await nativeCalls();
        expect(
          calls.every((call) => call.host === "com.cubby.capture.updater"),
        ).toBe(true);
        expect(calls.map((call) => call.cmd)).toEqual(
          replaced ? ["check", "status"] : ["check", "status", "activate"],
        );
      } finally {
        await harness.cleanup();
      }
    },
  );
}

test("uses baked running version and reloads on deferred already-activated disk updates", async () => {
  const harness = await launch("consented", {
    updater: true,
    nativeProbe: true,
    extensionVersion: "2.71.0",
  });
  try {
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    // Simulate an on-disk manifest.json swap while the 2.71.0 service worker
    // is still running in memory.
    await harness.worker.evaluate(() => {
      const original = chrome.runtime.getManifest();
      Object.defineProperty(chrome.runtime, "getManifest", {
        configurable: true,
        value: () => ({ ...original, version: "99.0.0.1" }),
      });
    });

    const options = await connect(harness);
    await options.close();

    expect(
      (
        harness.mock.callsTo("heartbeat")[0]?.body as {
          extensionVersion?: string;
        }
      )?.extensionVersion,
    ).toBe("2.71.0");
    await expect(nativeProbe(harness, "ping")).resolves.toMatchObject({
      ok: true,
      data: { version: "2.71.0" },
    });

    await harness.worker.evaluate(async () => {
      await chrome.alarms.clear("cubby-tasks");
      await chrome.storage.session.set({
        activeRuns: [
          {
            runShortcode: "RUN-BBBB",
            runUrl: "https://cubby.example/runs/RUN-BBBB",
            targetLabel: "Synthetic active run",
            startedAt: Date.now(),
          },
        ],
      });
      const state = globalThis as typeof globalThis & {
        __diskUpdateCalls?: Array<{ host: string; cmd: string }>;
        __diskUpdateReloads?: number;
      };
      state.__diskUpdateCalls = [];
      state.__diskUpdateReloads = 0;
      Object.defineProperty(chrome.runtime, "reload", {
        configurable: true,
        value: () => {
          state.__diskUpdateReloads = (state.__diskUpdateReloads ?? 0) + 1;
        },
      });
      Object.defineProperty(chrome.runtime, "sendNativeMessage", {
        configurable: true,
        value: (
          host: string,
          request: { cmd: string },
          done: (value: unknown) => void,
        ) => {
          state.__diskUpdateCalls!.push({ host, cmd: request.cmd });
          done({
            ok: true,
            status: "nothing_staged",
            installedVersion: "99.0.0.1",
          });
        },
      });
    });

    const nativeCalls = () =>
      harness.worker.evaluate(
        () =>
          (
            globalThis as typeof globalThis & {
              __diskUpdateCalls?: Array<{ host: string; cmd: string }>;
            }
          ).__diskUpdateCalls ?? [],
      );
    const reloadCount = () =>
      harness.worker.evaluate(
        () =>
          (
            globalThis as typeof globalThis & {
              __diskUpdateReloads?: number;
            }
          ).__diskUpdateReloads ?? 0,
      );

    await fireAlarm(harness, "cubby-config");
    await expect
      .poll(async () => (await nativeCalls()).map((call) => call.cmd))
      .toContain("check");
    await expect
      .poll(() => nativeProbe(harness))
      .toMatchObject({
        data: {
          deferredUpdate: {
            version: "99.0.0.1",
            reason: "Waiting for active work to finish.",
          },
        },
      });
    expect((await nativeCalls()).map((call) => call.cmd)).toEqual(["check"]);
    expect(await reloadCount()).toBe(0);

    await harness.worker.evaluate(async () => {
      await chrome.storage.session.remove([
        "activeRuns",
        "activeRun",
        "selectedRunShortcode",
      ]);
    });

    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(reloadCount).toBe(1);
    await expect
      .poll(() => nativeProbe(harness))
      .not.toHaveProperty("data.deferredUpdate");
    const calls = await nativeCalls();
    expect(
      calls.every((call) => call.host === "com.cubby.capture.updater"),
    ).toBe(true);
    expect(calls.map((call) => call.cmd)).toEqual([
      "check",
      "status",
      "activate",
    ]);

    // A subsequent automatic check with the same unchanged running version must
    // not enter a reload loop (e.g., when loaded from local dist/ instead of Extension/).
    await fireAlarm(harness, "cubby-config");
    await expect
      .poll(async () => (await nativeCalls()).map((call) => call.cmd))
      .toEqual(["check", "status", "activate", "check"]);
    expect(await reloadCount()).toBe(1);

    // The explicit manual Reload action still works even after the automatic
    // one-shot attempt was recorded.
    const manualPage = await harness.context.newPage();
    await manualPage.goto(
      `chrome-extension://${harness.extensionId}/options.html`,
    );
    const manualResult = await manualPage.evaluate(() =>
      chrome.runtime.sendMessage({ type: "updater-activate" }),
    );
    await manualPage.close();
    expect(manualResult).toMatchObject({ ok: true });
    expect(await reloadCount()).toBe(2);
  } finally {
    await harness.cleanup();
  }
});

test("defers updater activation during an evidence poll and observation", async () => {
  const harness = await launch("consented", { updater: true });
  let releasePoll!: () => void;
  let releaseObservation!: () => void;
  const poll = new Promise<void>((resolve) => {
    releasePoll = resolve;
  });
  const observation = new Promise<void>((resolve) => {
    releaseObservation = resolve;
  });
  const target = trackingDestination(
    "https://tools.usps.com",
    "9400000000000000000000",
  );
  let polling = false;
  let observing = false;
  try {
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = DEFAULT_TRACKING_SITES;
    });
    await harness.worker.evaluate(
      (key) => chrome.storage.local.set({ [key]: ["https://tools.usps.com"] }),
      `trackingOrigins:${harness.mock.config.grant.id}`,
    );
    await harness.context.route(
      browserEvidenceDestination(target)!.href,
      async (route) => {
        observing = true;
        await observation;
        await route.fulfill({
          contentType: "text/html",
          body: `<main><p data-testid="tracking-number">${target.trackingNumber}</p><p data-testid="tracking-status">Delivered</p></main>`,
        });
      },
    );
    harness.mock.setEvidence(async (request) => {
      if (request.action === "check")
        return { action: "check", version: 1, accepted: true };
      if (request.action === "report")
        return { action: "report", version: 1, accepted: true };
      if (request.action !== "claim")
        throw new Error(`Unexpected evidence action: ${String(request)}`);
      if (polling) return { action: "claim", version: 1, claim: null };
      polling = true;
      await poll;
      return {
        action: "claim",
        version: 1,
        claim: {
          run: "RUN-AAAA" as BrowserEvidenceClaim["run"],
          lease: crypto.randomUUID(),
          expiresAt: new Date(Date.now() + 90_000).toISOString(),
          target,
        },
      };
    });
    const page = await connect(harness);
    const activate = () =>
      page.evaluate(() =>
        chrome.runtime.sendMessage({ type: "updater-activate" }),
      );
    await expect.poll(() => polling).toBe(true);
    expect(await activate()).toMatchObject({
      deferred: true,
      message: "Waiting for background task to finish.",
    });

    releasePoll();
    await expect.poll(() => observing).toBe(true);
    expect(await activate()).toMatchObject({
      deferred: true,
      message: "Waiting for active work to finish.",
    });

    releaseObservation();
    await expect.poll(activate).toEqual({
      ok: false,
      message: "Could not activate update.",
    });
  } finally {
    releasePoll();
    releaseObservation();
    await harness.cleanup();
  }
});

for (const sameOrigin of [false, true]) {
  test(`Pi completes during slow evidence · ${sameOrigin ? "same" : "independent"} evidence origin`, async () => {
    const harness = await launch("consented");
    const { context, mock } = harness;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      mock.setConfig((config) => {
        config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
        config.trackingSites = DEFAULT_TRACKING_SITES;
      });
      await harness.worker.evaluate(
        (key) =>
          chrome.storage.local.set({
            [key]: ["https://tools.usps.com", "https://www.ups.com"],
          }),
        `trackingOrigins:${mock.config.grant.id}`,
      );
      const firstTarget = trackingDestination(
        "https://tools.usps.com",
        "9400000000000000000000",
      );
      const secondTarget = sameOrigin
        ? trackingDestination(
            "https://tools.usps.com",
            "9400000000000000000001",
          )
        : trackingDestination("https://www.ups.com", "1Z0000000000000000");
      const targets = [firstTarget, secondTarget];
      const claims: BrowserEvidenceClaim[] = targets.map((target, index) => ({
        target,
        run: (index === 0
          ? "RUN-AAAA"
          : "RUN-BBBB") as BrowserEvidenceClaim["run"],
        lease: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 90_000).toISOString(),
      }));
      const reports: string[] = [];
      let firstVisit = false;
      let secondVisit = false;
      for (const [index, target] of targets.entries()) {
        const url = browserEvidenceDestination(target)!.href;
        await context.route(
          (candidate) => candidate.href === url,
          async (route) => {
            if (index === 0) {
              firstVisit = true;
              await hold;
            } else {
              secondVisit = true;
            }
            await route.fulfill({
              contentType: "text/html",
              body: `<main><p data-testid="tracking-number">${target.trackingNumber}</p><p data-testid="tracking-status">Delivered</p></main>`,
            });
          },
        );
      }
      mock.setEvidence((request) => {
        switch (request.action) {
          case "claim":
            return {
              action: "claim",
              version: 1,
              claim: claims.shift() ?? null,
            };
          case "check":
            return { action: "check", version: 1, accepted: true };
          case "report":
            if (request.result.kind === "parcel_page")
              reports.push(request.run);
            return { action: "report", version: 1, accepted: true };
          default:
            throw new Error(`Unexpected evidence action: ${String(request)}`);
        }
      });

      await connect(harness);
      await expect.poll(() => firstVisit).toBe(true);
      await fireAlarm(harness, "cubby-tasks");
      await expect.poll(() => claims.length).toBe(0);
      if (!sameOrigin) await expect.poll(() => reports).toEqual(["RUN-BBBB"]);

      const url = "https://shop.example.com/records";
      await harness.serve(
        url,
        `<main><h1>Records</h1><p>${"Order line ".repeat(40)}</p></main>`,
      );
      mock.commands.push({
        id: crypto.randomUUID(),
        claimToken: crypto.randomUUID(),
        runShortcode:
          "RUN-CCCC" as (typeof mock.commands)[number]["runShortcode"],
        kind: "read",
        url,
        expectedHost: "shop.example.com",
        sectionHint: null,
        claimExpiresAt: new Date(Date.now() + 90_000).toISOString(),
      });
      await fireAlarm(harness, "cubby-tasks");
      await expect
        .poll(() => mock.results)
        .toMatchObject([{ outcome: "completed" }]);
      expect(reports).not.toContain("RUN-AAAA");
      expect(secondVisit).toBe(!sameOrigin);

      release();
      await expect
        .poll(() => [...reports].toSorted())
        .toEqual(["RUN-AAAA", "RUN-BBBB"]);
      await expect
        .poll(() =>
          harness.worker.evaluate(async () => {
            const session = await chrome.storage.session.get([
              "evidenceRunner:0",
              "evidenceRunner:1",
            ]);
            return Object.keys(session).filter((key) =>
              key.startsWith("evidenceRunner:"),
            );
          }),
        )
        .toEqual([]);
    } finally {
      release();
      await harness.cleanup();
    }
  });
}

test("refuses an account switch even when the exact order appears", async () => {
  const fixture = await setup(
    await storeOrderTarget(),
    `
    <title>Purchase history</title>
    ${storeNav("someone-else")}
    <main><h1>Purchase history</h1>
    <a href="/orders/details?orderId=${orderNumber}">View order details</a></main>`,
    { automatic: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "identity" }]);
    expect(fixture.harness.mock.clips).toEqual([]);
  } finally {
    await fixture.harness.cleanup();
  }
});

for (const route of ["?number=", "/"])
  test(`negotiates the exact saved tracking destination and binds checks and reports (${route})`, async () => {
    const trackingNumber = "1Z0000000000000000";
    const sourceUrl = "https://www.ups.com/tracking" + route + trackingNumber;
    const target = {
      ...trackingDestination("https://www.ups.com", trackingNumber),
      sourceUrl,
    } as const;
    for (const invalid of [
      sourceUrl + "&session=secret",
      sourceUrl + "1",
      sourceUrl + "#",
      sourceUrl.replace("www.", "other."),
      sourceUrl.replace("www.", "user@www."),
      sourceUrl.replace("/tracking", "/cancel"),
      sourceUrl.replace(
        route === "/" ? "/tracking/" : "number=",
        route === "/" ? "/redirect/" : "redirect=",
      ),
    ])
      expect(
        browserEvidenceDestination({ ...target, sourceUrl: invalid }),
      ).toBeNull();
    const fixture = await setup(
      target,
      '<main><div data-testid="tracking-number">' +
        trackingNumber +
        '</div><div data-testid="tracking-status">Delivered</div></main>',
    );
    try {
      await fixture.start();
      await expect.poll(() => fixture.results.length).toBe(1);
      expect(fixture.results[0]).toMatchObject({
        kind: "parcel_page",
        finalUrl: new URL(sourceUrl).origin,
      });
      expect(fixture.visited[0]).toBe(sourceUrl);
      expect(fixture.requests[0]).toMatchObject({
        action: "claim",
        parcelLinks: "paths",
      });

      for (const action of ["check", "report"])
        expect(fixture.requests.find((r) => r.action === action)).toMatchObject(
          {
            lease: "00000000-0000-4000-8000-000000000024",
          },
        );
    } finally {
      await fixture.harness.cleanup();
    }
  });

for (const [carrier, trackingNumber] of [
  ["ups", "1Z0000000000000000"],
  ["usps", "9400000000000000000000"],
  ["usps", "AA123456789US"],
  ["usps", "BB123456789CA"],
  ["fedex", "999000000001"],
] as const) {
  test(`collects only matching ${carrier} tracking evidence for ${trackingNumber}`, async () => {
    const origin =
      carrier === "ups"
        ? "https://www.ups.com"
        : carrier === "usps"
          ? "https://tools.usps.com"
          : "https://www.fedex.com";
    const target = trackingDestination(origin, trackingNumber);
    const canonical = browserEvidenceDestination(target)!;
    expect(
      browserEvidenceDestination({ ...target, sourceUrl: canonical.href }),
    ).toEqual(canonical);
    const fixture = await setup(
      target,
      `<title>Tracking</title><main>
        <p data-testid="tracking-number">${trackingNumber}</p>
        <p data-testid="tracking-status">Delivered</p>
        <button>Change delivery</button>
      </main>`,
    );
    try {
      await fixture.start();
      await expect
        .poll(() => fixture.results)
        .toEqual([
          {
            kind: "parcel_page",
            trackingNumber,
            excerpt: trackingNumber + "\nDelivered",
            finalUrl: browserEvidenceDestination(target)!.origin,
          },
        ]);
      const [result] = fixture.results;
      if (result?.kind !== "parcel_page")
        throw new Error("Missing parcel excerpt");
      expect(
        verifiedParcelStatus(result, {
          numberQuote: trackingNumber,
          statusQuote: "Delivered",
          status: "delivered",
        }),
      ).toBe("delivered");
      expect(fixture.harness.mock.clips).toEqual([]);
    } finally {
      await fixture.harness.cleanup();
    }
  });
}

test("keeps the parcel binding through a canonical redirect and ignores future milestones", async () => {
  const trackingNumber = "9400000000000000000000";
  const finalUrl = "https://tools.usps.com/opaque?session=private#status";
  const fixture = await setup(
    trackingDestination("https://tools.usps.com", trackingNumber),
    `<title>Tracking</title><script>history.replaceState(null, "", "${finalUrl}")</script><main>
      <p data-testid="tracking-number">${trackingNumber}</p>
      <ol data-testid="tracking-status"><li>Label created</li><li aria-current="step">On the way</li>
      <li>Out for delivery</li><li>Delivered</li></ol></main>`,
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([
        {
          kind: "parcel_page",
          trackingNumber,
          excerpt: trackingNumber + "\nOn the way",
          finalUrl: browserEvidenceDestination(
            trackingDestination("https://tools.usps.com", trackingNumber),
          )!.origin,
        },
      ]);
    const [result] = fixture.results;
    if (result?.kind !== "parcel_page")
      throw new Error("Missing parcel excerpt");
    expect(
      verifiedParcelStatus(result, {
        numberQuote: trackingNumber,
        statusQuote: "On the way",
        status: "in_transit",
      }),
    ).toBe("in_transit");
    expect(fixture.harness.mock.clips).toEqual([]);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("a separate progress list cannot resolve an unknown parcel status", async () => {
  const trackingNumber = "9400000000000000000000";
  const fixture = await setup(
    trackingDestination("https://tools.usps.com", trackingNumber),
    `<main><p class="tracking-number">${trackingNumber}</p>
      <div class="delivery_status"><span class="status">Available for pickup</span></div>
      <ol><li aria-current="step">Delivered</li></ol></main>`,
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "unavailable" }]);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("a server without parcel review cannot trigger a tracking visit", async () => {
  const fixture = await setup(
    trackingDestination("https://tools.usps.com", "9400000000000000000000"),
    "<main>Delivered</main>",
    { parcelReview: false },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "unavailable" }]);
    expect(fixture.visits()).toBe(0);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("revocation after claim blocks the first external request", async () => {
  const fixture = await setup(
    trackingDestination("https://www.ups.com", "1Z0000000000000000"),
    "<title>Tracking</title>",
    { revokedBeforeNavigation: true },
  );
  try {
    const page = await fixture.harness.context.newPage();
    await page.goto(
      `chrome-extension://${fixture.harness.extensionId}/options.html`,
    );
    await page.evaluate(async () =>
      chrome.storage.local.set({
        "trackingOrigins:00000000-0000-4000-8000-000000000001": [
          "https://www.ups.com",
        ],
      }),
    );
    await fixture.start();
    await expect
      .poll(() =>
        fixture.requests.some((request) => request.action === "check"),
      )
      .toBe(true);
    expect(
      await page.evaluate(async () =>
        chrome.storage.local.get(
          "lastTracking:00000000-0000-4000-8000-000000000001",
        ),
      ),
    ).toEqual({});
    expect(fixture.visits()).toBe(0);
    expect(fixture.results).toEqual([]);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("an older order enrollment without host access stays local and is not advertised", async () => {
  const profile = await storeProfile();
  const fixture = await setup(
    await storeOrderTarget({ identity: profile.accountIdentityDigest }),
    "<main>Orders</main>",
    { restricted: true, automatic: true, enroll: false },
  );
  try {
    const key = "orderHistoryProfiles:" + fixture.harness.mock.config.grant.id;
    await fixture.harness.worker.evaluate(
      async (values) => chrome.storage.local.set(values),
      { [key]: [profile] },
    );
    await fixture.start();
    await expect
      .poll(() => fixture.requests.some((row) => row.action === "claim"))
      .toBe(true);
    const claims = fixture.requests.filter((row) => row.action === "claim");
    expect(claims.every((row) => !row.histories?.length)).toBe(true);
    expect(fixture.visits()).toBe(0);
    expect(
      await fixture.harness.worker.evaluate(
        async (key) => (await chrome.storage.local.get(key))[key],
        key,
      ),
    ).toEqual([profile]);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("missing Chrome permission returns a manual fallback without opening the tracker", async () => {
  const fixture = await setup(
    trackingDestination("https://tools.usps.com", "9400000000000000000000"),
    "<title>Tracking</title>",
    { restricted: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "permission" }]);
    expect(fixture.visits()).toBe(0);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("checks a single store order with an exact signed-in config ID", async () => {
  const customerId = "A1SYNTHETIC1234";
  const target = await storeOrderTarget({
    identity: await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "config", customerId]),
    ),
    orderNumber: "123-1234567-1234567",
  });
  const fixture = await setup(
    target,
    `<script>window.__cfg = { customerId: "${customerId}" };</script><main><h1>Your Orders</h1><a href="/orders/details?orderId=${target.orderNumber}">Details</a></main>`,
    { automatic: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([
        {
          kind: "missing_order",
          orderFound: true,
          accountIdentityDigest: target.accountIdentityDigest,
          finalUrl: browserEvidenceDestination(target)!.href,
          hasNextPage: false,
        },
      ]);
    expect(fixture.harness.mock.clips).toEqual([]);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("a pending-only poll still reaches Pi on Worker rollback", async () => {
  const harness = await launch("consented");
  try {
    const { mock } = harness;
    mock.setEvidence(
      () => ({ action: "claim", version: 1, claim: null }),
      false,
      true,
    );
    mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = DEFAULT_TRACKING_SITES;
    });
    const page = await connect(harness);
    await expect
      .poll(() => mock.callsTo("commands/next").length)
      .toBeGreaterThan(0);
    await page.locator("#tracking-sites summary").click();
    await page.getByRole("checkbox", { name: "USPS" }).check();
    await page.evaluate(() =>
      chrome.storage.local.set({
        "lastTracking:00000000-0000-4000-8000-000000000001": Date.now(),
      }),
    );
    const id = crypto.randomUUID();
    mock.commands.push({
      id,
      claimToken: crypto.randomUUID(),
      claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      runShortcode:
        "RUN-AAAA" as (typeof mock.commands)[number]["runShortcode"],
      kind: "read",
      url: "https://example.test/",
      expectedHost: "different.example.test",
      sectionHint: null,
    });
    const polls = mock.callsTo("commands/next").length;
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => mock.callsTo(`commands/${id}/result`).length)
      .toBe(1);
    const poll = mock.callsTo("commands/next")[polls]?.body;
    expect(poll).toMatchObject({
      trackingOrigins: ["https://tools.usps.com"],
      pendingEvidence: { action: "claim", version: 1 },
    });
    expect(poll).not.toHaveProperty("evidence");
  } finally {
    await harness.cleanup();
  }
});

for (const accepted of [false, true]) {
  test(`parcel retry counts an acknowledgement even without verification · ${accepted}`, async () => {
    const target = trackingDestination(
      "https://www.ups.com",
      "1Z0000000000000000",
    );
    const harness = await launch("consented");
    try {
      harness.mock.setConfig((config) => {
        const hour = new Date().getUTCHours();
        config.quietHours = {
          timeZone: "UTC",
          startHour: hour,
          endHour: (hour + 2) % 24,
        };
        config.trackingSites = DEFAULT_TRACKING_SITES;
      });
      await harness.context.route(
        browserEvidenceDestination(target)!.href,
        (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<title>Tracking</title><main><div>Tracking number: ${target.trackingNumber}</div><div>Delivered</div></main>`,
          }),
      );
      const { mock } = harness;
      let reported = false;
      mock.setEvidence((request) => {
        if (request.action === "claim")
          return {
            action: "claim",
            version: 1,
            claim: request.resumeParcel
              ? {
                  run: request.resumeParcel,
                  automatic: true,
                  lease: crypto.randomUUID(),
                  expiresAt: new Date(Date.now() + 90_000).toISOString(),
                  target,
                }
              : null,
          };
        if (request.action === "check")
          return { action: "check", version: 1, accepted: true };
        expect(request).toMatchObject({
          action: "report",
          result: { kind: "parcel_page" },
        });
        reported = true;
        return accepted
          ? {
              action: "report",
              version: 1,
              accepted: true,
              verifiedStatus: null,
            }
          : null;
      }, true);
      const page = await connect(harness);
      await page.locator("#tracking-sites summary").click();
      await page.getByRole("checkbox", { name: "UPS", exact: true }).check();
      const retry = await page.evaluate(() =>
        chrome.runtime.sendMessage({
          type: "check-now",
          grantId: "00000000-0000-4000-8000-000000000001",
          resumeParcel: "RUN-AAAA",
        }),
      );
      expect(reported).toBe(true);
      expect(retry).toBe(accepted ? 1 : 0);
    } finally {
      await harness.cleanup();
    }
  });
}

test("Check now uses the saved tracking origins once inside the discovery interval", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.trackingSites = DEFAULT_TRACKING_SITES;
    });
    const requests: BrowserEvidenceRequest[] = [];
    harness.mock.setEvidence((request) => {
      requests.push(request);
      return { action: "claim", version: 1, claim: null };
    });
    const page = await connect(harness);
    await page.evaluate(async () => {
      await chrome.storage.local.set({
        "lastTracking:00000000-0000-4000-8000-000000000001": Date.now(),
      });
    });
    await page.locator("#tracking-sites summary").click();
    await page.getByRole("checkbox", { name: "USPS" }).check();
    const toggle = page.locator("#tracking-sites");
    await toggle.getByRole("button", { name: /pause package checks/i }).click();
    await page.reload();
    await page.locator("#settings > summary").click();
    const resume = toggle.getByRole("button", {
      name: /resume package checks/i,
    });
    await expect(resume).toBeVisible();
    await expect(toggle.getByRole("checkbox")).toHaveCount(0);
    await toggle.locator("summary").click();
    const selected = toggle.getByRole("checkbox", { name: "USPS" });
    await selected.focus();
    await selected.press("Space");
    await expect(toggle).toContainText("No sites selected");
    await expect(selected).toBeFocused();
    await expect(resume).toBeVisible();
    await selected.press("Space");
    await expect(toggle).toContainText("Package checks paused (USPS)");
    await expect(selected).toBeFocused();
    await page.getByRole("button", { name: "Check now", exact: true }).click();
    await expect(page.locator("#check-now-status")).toHaveText(
      "No new check started.",
    );
    expect(
      requests.filter((r) => r.action === "claim" && r.trackingOrigins?.length),
    ).toEqual([]);
    // A storage refresh between pressing and releasing Resume must keep
    // the same button, even when the last selected origin changes.
    await resume.focus();
    await page.keyboard.down("Space");
    await selected.evaluate((box: HTMLInputElement) => box.click());
    await expect(toggle).toContainText("No sites selected");
    await expect(resume).toBeFocused();
    await selected.evaluate((box: HTMLInputElement) => box.click());
    await expect(toggle).toContainText("Package checks paused (USPS)");
    await expect(resume).toBeFocused();
    await page.keyboard.up("Space");
    await expect(
      toggle.getByRole("button", { name: /pause package checks/i }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Check now", exact: true }).click();
    await expect(page.locator("#check-now-status")).toHaveText(
      "No new check started.",
    );
    expect(
      requests.filter((r) => r.action === "claim" && r.trackingOrigins?.length),
    ).toEqual([
      {
        action: "claim",
        version: 1,
        parcelLinks: "paths",
        trackingOrigins: ["https://tools.usps.com"],
      },
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("retry parcel targets only its Run for retryOrigin", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.trackingSites = DEFAULT_TRACKING_SITES;
    });
    const requests: BrowserEvidenceRequest[] = [];
    harness.mock.setEvidence((request) => {
      requests.push(request);
      return { action: "claim", version: 1, claim: null };
    });
    const page = await connect(harness);
    await page.evaluate(async () =>
      chrome.storage.local.set({
        activity: [
          {
            key: "evidence:RUN-AAAA",
            kind: "background",
            at: new Date().toISOString(),
            title: "Updated explanation",
            detail: "Different wording",
            retryOrigin: "https://www.ups.com",
            entityShortcode: "RUN-AAAA",
            outcome: "needs_human",
          },
        ],
      }),
    );
    await page.reload();
    await page.locator("#history-heading").click();
    await page.locator("#settings > summary").click();
    const button = page.getByRole("button", { name: "Retry parcel" });
    await button.click();
    await expect(
      page.getByText("Enable the carrier in settings after verification."),
    ).toBeVisible();
    await page.locator("#tracking-sites summary").click();
    await page.getByRole("checkbox", { name: "UPS", exact: true }).check();
    await button.click();
    await expect
      .poll(() =>
        requests.filter((r) => r.action === "claim" && r.resumeParcel),
      )
      .toEqual([
        {
          action: "claim",
          version: 1,
          parcelLinks: "paths",
          trackingOrigins: ["https://www.ups.com"],
          resumeParcel: "RUN-AAAA",
        },
      ]);
  } finally {
    await harness.cleanup();
  }
});

for (const [issue, numbers] of [
  ["missing", []],
  ["different", ["9400000000000000000001"]],
  ["multiple", ["9400000000000000000001", "9400000000000000000000"]],
] as const) {
  test(`a redirected page with ${issue} parcel identity cannot report delivery`, async () => {
    const fixture = await setup(
      trackingDestination("https://tools.usps.com", "9400000000000000000000"),
      `<script>history.replaceState(null,"","/tracking/?tLabels=9400000000000000000000")</script>
      <main>${numbers.map((number) => `<p data-testid="tracking-number">${number}</p>`).join("")}
      <p data-testid="tracking-status">Delivered</p></main>`,
    );
    try {
      await fixture.start();
      await expect
        .poll(() => fixture.results)
        .toEqual([{ kind: "refused", reason: "unavailable" }]);
    } finally {
      await fixture.harness.cleanup();
    }
  });
}

for (const [route, reason] of [
  ["/result", "unavailable"],
  ["/account/security", "permission"],
] as const) {
  test(`separate parcel results on ${route} cannot prove delivery`, async () => {
    const trackingNumber = "9400000000000000000000";
    const fixture = await setup(
      trackingDestination("https://tools.usps.com", trackingNumber),
      `<script>history.replaceState(null,"","${route}")</script><main>
      <div><span class="tracking-number">${trackingNumber}</span></div>
      <article>Other parcel<p data-testid="tracking-status">Delivered</p></article></main>`,
    );
    try {
      await fixture.start();
      await expect
        .poll(() => fixture.results)
        .toEqual([{ kind: "refused", reason }]);
    } finally {
      await fixture.harness.cleanup();
    }
  });
}

for (const [label, markup] of [
  ["visible sign-in", '<form action="/session"><input type="password"></form>'],
  [
    "account checkpoint",
    '<form action="/checkpoint/continue"><input autocomplete="one-time-code"></form>',
  ],
] as const) {
  test(`${label} stops evidence even beside an exact parcel`, async () => {
    const trackingNumber = "1Z0000000000000000";
    const fixture = await setup(
      trackingDestination("https://www.ups.com", trackingNumber),
      `<main><p>Tracking number: ${trackingNumber}</p><p>Delivered</p>${markup}</main>`,
      { parcelReview: true },
    );
    try {
      await fixture.start();
      await expect
        .poll(() => fixture.results)
        .toEqual([{ kind: "refused", reason: "challenge" }]);
    } finally {
      await fixture.harness.cleanup();
    }
  });
}

for (const interactive of [false, true]) {
  test(
    interactive
      ? "a verification dialog still pauses parcel checks beside a badge"
      : "a passive attribution badge leaves the exact parcel readable",
    async () => {
      const trackingNumber = "1Z0000000000000000";
      const fixture = await setup(
        trackingDestination("https://www.ups.com", trackingNumber),
        `<title>Tracking</title><main><div>Tracking number: ${trackingNumber}</div><div>Delivered</div></main>
       <div class="grecaptcha-badge"><iframe src="/recaptcha/api2/anchor?size=invisible"></iframe></div>
       ${interactive ? '<dialog open style="opacity:0"><iframe src="/recaptcha/api2/bframe"></iframe></dialog>' : ""}`,
        { parcelReview: true, automatic: true },
      );
      try {
        const page = await fixture.harness.context.newPage();
        await page.goto(
          `chrome-extension://${fixture.harness.extensionId}/options.html`,
        );
        await page.evaluate(async () =>
          chrome.storage.local.set({
            "trackingOrigins:00000000-0000-4000-8000-000000000001": [
              "https://www.ups.com",
            ],
          }),
        );
        await fixture.start();
        await expect
          .poll(() => fixture.results)
          .toEqual([
            interactive
              ? { kind: "refused", reason: "challenge" }
              : expect.objectContaining({
                  kind: "parcel_page",
                  trackingNumber,
                  excerpt: expect.stringContaining("Delivered"),
                }),
          ]);
        await expect
          .poll(() =>
            page.evaluate(async () => {
              const { activity } = await chrome.storage.local.get("activity");
              return Array.isArray(activity)
                ? activity[0]?.retryOrigin
                : undefined;
            }),
          )
          .toBe(interactive ? "https://www.ups.com" : null);
        const key = "trackingOrigins:00000000-0000-4000-8000-000000000001";
        expect(
          await page.evaluate(
            async (k) => (await chrome.storage.local.get(k))[k],
            key,
          ),
        ).toEqual(["https://www.ups.com"]);
        await page.reload();
        const alert = page.locator("#tracking-pauses");
        if (interactive) {
          await expect(alert).toContainText("UPS tracking paused");
          await expect(alert).toContainText("verification");
          await expect(page.locator("#open-handoff button")).toBeVisible();
          await expect
            .poll(() =>
              page.evaluate(async () => {
                const { evidenceHandoff } =
                  await chrome.storage.session.get("evidenceHandoff");
                if (!Array.isArray(evidenceHandoff)) return false;
                const hours =
                  (evidenceHandoff[0]?.expires - Date.now()) / 3_600_000;
                return hours > 23 && hours <= 24;
              }),
            )
            .toBe(true);
          await expect(alert).toContainText("tracking page loads normally");
          await page.locator("#history-heading").click();
          await expect(page.locator("#history")).toContainText(
            "Verification frame visible",
          );
          await page.getByRole("button", { name: "Retry parcel" }).click();
          await expect(
            page.getByText(
              "Resume tracking at the top of Capture before retrying.",
            ),
          ).toBeVisible();
          await page.setViewportSize({ width: 345, height: 680 });
          await expect
            .poll(() => page.evaluate(() => chrome.action.getBadgeText({})))
            .toBe("!");
          await expect(alert).toBeInViewport();
          await expect(page.locator("#verification")).not.toHaveCSS(
            "display",
            "none",
          );
          // Keep the tab open but move past the expiry before clicking.
          await page.evaluate(() => {
            const now = Date.now();
            Date.now = () => now + 25 * 3_600_000;
          });
          await page.locator("#open-handoff button").click();
          await expect(page.locator("#access-handoff")).toBeHidden();
          await expect(alert).toContainText("tracking page");
          await page.goto(
            `chrome-extension://${fixture.harness.extensionId}/options.html?surface=sidepanel`,
          );
          await expect(alert).toBeVisible();
        } else await expect(alert).toBeHidden();
        await page.locator("#settings > summary").click();
        await page.locator("#tracking-sites summary").click();
        await expect(
          page.getByRole("checkbox", { name: "UPS", exact: true }),
        ).toBeChecked();
        await expect(
          page.getByRole("button", { name: "Resume ups.com" }),
        ).toHaveCount(interactive ? 1 : 0);
        if (interactive) {
          await expect(page.locator("#open-handoff button")).toBeVisible();
          // A pause on a different grant must not keep this toolbar alert alive.
          await page.evaluate(() =>
            chrome.storage.local.set({
              "trackingOrigins:other": ["https://www.ups.com"],
              "evidencePause:other:https://www.ups.com": true,
            }),
          );
          // A separate account can use the same verification host.
          await page.evaluate(async () => {
            const { evidenceHandoff } =
              await chrome.storage.session.get("evidenceHandoff");
            if (!Array.isArray(evidenceHandoff))
              throw new Error("Missing handoff");
            await chrome.storage.session.set({
              evidenceHandoff: [
                ...evidenceHandoff,
                { ...evidenceHandoff[0], scope: "another-account" },
              ],
            });
          });
          await alert.getByRole("button", { name: "Resume ups.com" }).click();
          await expect(alert).toBeHidden();
          await expect(page.locator("#open-handoff button")).toHaveCount(0);
          expect(
            await page.evaluate(
              async () =>
                (await chrome.storage.session.get("evidenceHandoff"))
                  .evidenceHandoff,
            ),
          ).toEqual([expect.objectContaining({ scope: "another-account" })]);
          await expect
            .poll(() => page.evaluate(() => chrome.action.getBadgeText({})))
            .toBe("");
          await expect(
            page.getByRole("checkbox", { name: "UPS", exact: true }),
          ).toBeChecked();
        }
      } finally {
        await fixture.harness.cleanup();
      }
    },
  );
}

test("Pi receives the visible parcel result without a carrier layout or surrounding account details", async () => {
  const trackingNumber = "9400000000000000000000";
  const fixture = await setup(
    trackingDestination("https://tools.usps.com", trackingNumber),
    `<iframe hidden src="/captcha"></iframe><nav>Another shipment</nav><main><section><div>Tracking Number: <b>${trackingNumber}</b><button>Copy</button><a href="#">Add to updates</a></div><aside><a href="#events">Moving through the network</a></aside></section><footer>Account settings</footer></main>`,
    { parcelReview: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([
        {
          kind: "parcel_page",
          trackingNumber,
          finalUrl: "https://tools.usps.com",
          excerpt: expect.stringContaining("Moving through the network"),
        },
      ]);
    expect(JSON.stringify(fixture.results)).not.toMatch(
      /Account settings|Another shipment/u,
    );
  } finally {
    await fixture.harness.cleanup();
  }
});

test("a second formatted parcel number stops the excerpt before transmission", async () => {
  const trackingNumber = "9400000000000000000000";
  const fixture = await setup(
    trackingDestination("https://tools.usps.com", trackingNumber),
    `<main><p>${trackingNumber}</p><section>1234 5678 9012 Delivered</section></main>`,
    { parcelReview: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "unavailable" }]);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("a committed parcel remains readable while an image is pending", async () => {
  test.setTimeout(45000);
  const trackingNumber = "9400000000000000000000";
  const fixture = await setup(
    trackingDestination("https://tools.usps.com", trackingNumber),
    `<article><p>${trackingNumber}</p><p>Moving through the network</p><img src="/pending.png"></article>`,
    { parcelReview: true },
  );
  try {
    let requested = false;
    await fixture.harness.context.route("**/pending.png", () => {
      requested = true;
    });
    await fixture.start();
    await expect
      .poll(() => fixture.results, { timeout: 25000 })
      .toEqual([
        expect.objectContaining({
          kind: "parcel_page",
          excerpt: expect.stringContaining("Moving through the network"),
        }),
      ]);
    expect(requested).toBe(true);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("tracking controls cannot pull in a private footer", async () => {
  const trackingNumber = "9400000000000000000000";
  const fixture = await setup(
    trackingDestination("https://tools.usps.com", trackingNumber),
    `<main><div>Tracking Number: <b>${trackingNumber}</b><button>Copy</button><a href="#">Add to updates</a></div><footer>Private account details</footer></main>`,
    { parcelReview: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "unavailable" }]);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("uses the signed-in order history without another visit or closing the member tab", async () => {
  const customerId = "A1SYNTHETIC1234";
  const target = await storeOrderTarget({
    identity: await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "config", customerId]),
    ),
    orderNumber: "123-1234567-1234567",
  });
  const fixture = await setup(
    target,
    `<script>window.__cfg = { customerId: "${customerId}" };</script><main><h1>Your Orders</h1><a href="/orders/details?orderId=${target.orderNumber}">Details</a></main>`,
    { automatic: true },
  );
  try {
    const page = await fixture.harness.context.newPage();
    await page.goto(STORE_HISTORY_URL);
    const visits = fixture.visits();
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([
        {
          kind: "missing_order",
          orderFound: true,
          accountIdentityDigest: target.accountIdentityDigest,
          finalUrl: browserEvidenceDestination(target)!.href,
          hasNextPage: false,
        },
      ]);
    expect(page.isClosed()).toBe(false);
    expect(page.url()).toBe(STORE_HISTORY_URL);
    expect(fixture.visits()).toBe(visits);
    for (const suffix of [
      "?page=2",
      "?ref_=nav&search=x",
      "#history",
      "?ref_=a&ref_=b",
    ])
      expect(
        browserEvidenceUrlMatches(target, STORE_HISTORY_URL + suffix),
      ).toBe(false);
  } finally {
    await fixture.harness.cleanup();
  }
});

for (const legacy of [false, true]) {
  test(`an order account mismatch stays paused after report loss · legacy ${legacy}`, async () => {
    const profile = await storeProfile();
    const digest = profile.accountIdentityDigest;
    const fixture = await setup(
      await storeOrderTarget({ identity: digest }),
      `${storeNav("another-buyer")}<main><h1>Purchase history</h1></main>`,
      { automatic: true, legacy, loseReport: true, enroll: false },
    );
    try {
      const grant = fixture.harness.mock.config.grant.id;
      const key = "orderHistoryProfiles:" + grant;
      const pause = "evidencePause:" + grant + ":" + digest;
      await fixture.harness.worker.evaluate(
        async (values) => chrome.storage.local.set(values),
        { [key]: [profile] },
      );
      await fixture.start();
      await expect
        .poll(() => fixture.results, { timeout: 15000 })
        .toEqual([{ kind: "refused", reason: "identity" }]);
      const report = fixture.requests.find((r) => r.action === "report");
      expect(report?.profilePaused).toBe(legacy ? undefined : true);
      await expect
        .poll(() =>
          fixture.harness.worker.evaluate(async () => {
            const { activity } = await chrome.storage.local.get("activity");
            return Array.isArray(activity) ? activity[0]?.detail : undefined;
          }),
        )
        .toContain("could not confirm this report");
      expect(
        await fixture.harness.worker.evaluate(
          async (keys) => chrome.storage.local.get(keys),
          [key, pause],
        ),
      ).toEqual({ [key]: [profile], [pause]: true });
    } finally {
      await fixture.harness.cleanup();
    }
  });
}

test("an automatic history challenge stops further checks on that profile", async () => {
  const customerId = "A1SYNTHETIC1234";
  const digest = await sha256Hex(
    JSON.stringify([STORE_ORIGIN, "config", customerId]),
  );
  const profile = await storeProfile(digest);
  const fixture = await setup(
    await storeOrderTarget({
      identity: digest,
      orderNumber: "123-1234567-1234567",
    }),
    "<title>Verify you are human</title>",
    { automatic: true, enroll: false },
  );
  try {
    const key = "orderHistoryProfiles:00000000-0000-4000-8000-000000000001";
    const page = await fixture.harness.context.newPage();
    await page.goto(
      `chrome-extension://${fixture.harness.extensionId}/options.html`,
    );
    await page.evaluate(
      async ({ key, profile }) =>
        chrome.storage.local.set({ [key]: [profile] }),
      { key, profile },
    );
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "challenge" }]);
    expect(fixture.requests.find((r) => r.action === "report")).toMatchObject({
      profilePaused: true,
    });
    await expect
      .poll(() =>
        page.evaluate(
          async (key) => (await chrome.storage.local.get(key))[key],
          key,
        ),
      )
      .toEqual([profile]);
    await page.reload();
    await page.locator("#settings > summary").click();
    await expect(page.locator("#order-history-controls")).toContainText(
      "Order checks paused",
    );
    const handoff = page.locator("#open-handoff button");
    await expect(handoff).toHaveText("Open store.example");
    const challenge = fixture.harness.context
      .pages()
      .find((p) => p.url().startsWith(STORE_ORIGIN + "/"));
    expect(challenge).toBeDefined();
    await handoff.click();
    await expect
      .poll(() => challenge?.evaluate(() => document.visibilityState))
      .toBe("visible");
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            (await chrome.storage.session.get("evidenceHandoff"))
              .evidenceHandoff,
        ),
      )
      .toEqual([]);
    await page.reload();
    await expect(page.locator("#open-handoff button")).toHaveCount(0);
    expect(fixture.visits()).toBe(1);
  } finally {
    await fixture.harness.cleanup();
  }
});

for (const ambiguous of [
  "",
  "multiple",
  "account",
  "late",
  "split",
  "unrelated",
]) {
  test(`parcel disclosure rechecks the visible identity (ambiguous controls: ${ambiguous})`, async () => {
    const split = ambiguous === "split" || ambiguous === "unrelated";
    const trackingNumber = "999000000001";
    const fixture = await setup(
      trackingDestination("https://www.fedex.com", trackingNumber),
      `<header>Search for ${trackingNumber}</header><main id="summary" ${ambiguous === "late" ? "hidden" : ""}>
    ${ambiguous === "late" ? '<script>setTimeout(()=>document.getElementById("summary").hidden=false,2400)</script>' : ""}${split ? "<section>" : ""}<button aria-label="Copy tracking number">Copy</button>${split ? "</section><section>" : ""}<progress value="1" max="3"></progress><p>Label created On the way Delivered</p>
    ${ambiguous === "unrelated" ? "</section><section>Account" : ""}${ambiguous === "account" ? "<aside>" : ""}<button onclick="document.querySelector('template').replaceWith(document.querySelector('template').content.cloneNode(true)); this.parentElement.hidden=true">View more details</button>
    ${ambiguous === "account" ? "</aside>" : ambiguous === "multiple" ? "<button>Show details</button>" : ""}</main>
    <template><article><div>Tracking ID: <b>${trackingNumber}</b><button>Copy</button><button>Share</button></div>
    <section>Travel history <p>On the way</p></section><section>Shipment facts <p>${trackingNumber}</p></section></article></template>`,
      { parcelReview: true },
    );
    try {
      await fixture.start();
      await expect
        .poll(() => fixture.results)
        .toEqual(
          ambiguous && ambiguous !== "late" && ambiguous !== "split"
            ? [{ kind: "refused", reason: "unavailable" }]
            : [
                expect.objectContaining({
                  kind: "parcel_page",
                  trackingNumber,
                  excerpt: expect.stringContaining("On the way"),
                }),
              ],
        );
    } finally {
      await fixture.harness.cleanup();
    }
  });
}

test("a repeated tracking number cannot widen a parcel result", async () => {
  const trackingNumber = "999000000001";
  const fixture = await setup(
    trackingDestination("https://www.fedex.com", trackingNumber),
    `<main><div><b>${trackingNumber}</b><p>On the way</p></div><section>Other shipment delivered to private address</section><p>${trackingNumber}</p></main>`,
    { parcelReview: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([
        expect.objectContaining({
          kind: "parcel_page",
          excerpt: trackingNumber + "\nOn the way",
        }),
      ]);
  } finally {
    await fixture.harness.cleanup();
  }
});

for (const layout of [desktopParcelDetails, dividedParcelDetails])
  test(
    "parcel disclosure binds the title and facts before sending history · " +
      layout.name,
    async () => {
      const trackingNumber = "999000000001";
      const fixture = await setup(
        trackingDestination("https://www.fedex.com", trackingNumber),
        parcelSummary(trackingNumber) +
          "<template>" +
          layout(trackingNumber) +
          "</template>",
        { parcelReview: true },
      );
      try {
        await fixture.start();
        await expect
          .poll(() => fixture.results)
          .toEqual([
            expect.objectContaining({
              kind: "parcel_page",
              trackingNumber,
              excerpt: expect.stringContaining("On the way"),
            }),
          ]);
        expect(JSON.stringify(fixture.results)).not.toMatch(/Private|Weight/);
      } finally {
        await fixture.harness.cleanup();
      }
    },
  );

test("a sibling sign-in redirect stays available for member verification only", async () => {
  const target = trackingDestination(
    "https://www.ups.com",
    "1Z0000000000000000",
  );
  const auth = "https://login.ups.com/login?session=synthetic-session";
  const fixture = await setup(
    target,
    `<script>location.replace(${JSON.stringify(auth)})</script>`,
  );
  const { harness } = fixture;
  try {
    await harness.serve(auth, "<main>Private challenge text</main>");
    const page = await connect(harness);
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "challenge" }]);
    await page.reload();
    const handoff = page.locator("#open-handoff button");
    await expect(handoff).toHaveText("Open login.ups.com");
    const saved = await page.evaluate(() =>
      chrome.storage.session.get("evidenceHandoff"),
    );
    expect(JSON.stringify([saved, harness.mock.calls])).not.toMatch(
      /synthetic-session|Private challenge text/,
    );
    const tab = () =>
      page.evaluate(async () => {
        const tabs = await chrome.tabs.query({
          url: "https://login.ups.com/*",
        });
        return tabs.map(({ active, url }) => ({ active, url }));
      });
    await expect.poll(tab).toEqual([{ active: false, url: auth }]);
    await page.locator("#settings > summary").click();
    await handoff.click();
    await expect.poll(tab).toEqual([{ active: true, url: auth }]);
    await expect
      .poll(() =>
        page.evaluate(
          async () =>
            (await chrome.storage.session.get("evidenceHandoff"))
              .evidenceHandoff,
        ),
      )
      .toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("human verification never grants Capture access or follows lookalikes", () => {
  const source = "https://www.store.example/purchases";
  const signin = "https://signin.store.example/login";
  expect(verificationDestination(source, signin, [])).toBe(true);
  expect(isDeniedUrl(signin)).toBe(true);
  expect(isDeniedUrl("https://www.store.example/checkpoint/continue")).toBe(
    true,
  );
  expect(
    verificationDestination(source, signin, ["signin.store.example"]),
  ).toBe(false);
  for (const url of [
    "https://signin.store.example.invalid/",
    "https://user@signin.store.example/",
    "http://signin.store.example/",
    "https://signin.store.example:444/",
    "https://other.store.example/signin",
  ])
    expect(verificationDestination(source, url, [])).toBe(false);
});

const nativeProbe = (
  harness: Awaited<ReturnType<typeof launch>>,
  command = "inspectChecks",
  payload?: unknown,
) =>
  harness.worker.evaluate(
    ([name, data]) =>
      (
        globalThis as unknown as {
          nativeCommand(command: string, payload?: unknown): Promise<unknown>;
        }
      ).nativeCommand(name, data),
    [command, payload] as const,
  );

const bridgeCallFromPage = (
  page: Awaited<
    ReturnType<Awaited<ReturnType<typeof launch>>["context"]["newPage"]>
  >,
  command: string,
  payload: Record<string, unknown> = {},
) =>
  page.evaluate(
    ({ cmd, data }) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const requestId = `req-${Date.now()}-${Math.random()}`;
        const onMessage = (event: MessageEvent) => {
          const msg = event.data as Record<string, unknown> | null;
          if (
            event.source === window &&
            msg?.["channel"] === "cubby-capture-bridge" &&
            msg?.["direction"] === "ext-to-web" &&
            msg?.["requestId"] === requestId
          ) {
            window.removeEventListener("message", onMessage);
            resolve(msg);
          }
        };
        window.addEventListener("message", onMessage);
        window.postMessage(
          {
            channel: "cubby-capture-bridge",
            direction: "web-to-ext",
            requestId,
            command: cmd,
            payload: data,
          },
          window.location.origin,
        );
      }),
    { cmd: command, data: payload },
  );

test("local activateUpdate rejects web bridge callers and defers reload on disk updates", async () => {
  const harness = await launch("consented", {
    updater: true,
    nativeProbe: true,
  });
  try {
    await connect(harness);
    await harness.worker.evaluate(async () => {
      await chrome.alarms.clear("cubby-tasks");
    });

    const cubbyPage = await harness.context.newPage();
    await cubbyPage.goto(harness.mock.origin + "/settings", {
      waitUntil: "domcontentloaded",
    });
    await expect(cubbyPage.locator("html")).toHaveAttribute(
      "data-cubby-capture-bridge-protocol",
      "2",
    );
    expect(await bridgeCallFromPage(cubbyPage, "activateUpdate")).toMatchObject(
      {
        ok: false,
        error: "Only the local native host can activate updates.",
      },
    );
    await cubbyPage.close();

    type ReloadProbe = typeof globalThis & {
      __reloadCount?: number;
      nativeCommand(command: string, payload?: unknown): Promise<unknown>;
    };
    await harness.worker.evaluate(() => {
      const scope = globalThis as ReloadProbe;
      scope.__reloadCount = 0;
      Object.defineProperty(chrome.runtime, "sendNativeMessage", {
        configurable: true,
        value: (
          _host: string,
          request: { cmd: string },
          done: (value: unknown) => void,
        ) => {
          if (request.cmd === "activate") {
            done({
              ok: true,
              status: "nothing_staged",
              installedVersion: "99.0.0.1",
            });
            return;
          }
          done({ ok: false });
        },
      });
      Object.defineProperty(chrome.runtime, "reload", {
        configurable: true,
        value: () => {
          scope.__reloadCount = (scope.__reloadCount ?? 0) + 1;
        },
      });
    });

    const outcome = await harness.worker.evaluate(async () => {
      const scope = globalThis as ReloadProbe;
      const reply = await scope.nativeCommand("activateUpdate");
      const duringReload = await scope.nativeCommand("enrollOrderHistory", {
        url: "https://store.example/orders",
      });
      return {
        reply,
        duringReload,
        reloadCountAtReply: scope.__reloadCount ?? 0,
      };
    });
    expect(outcome).toEqual({
      reply: { id: "local", ok: true, data: { reloading: true } },
      duringReload: {
        id: "local",
        ok: false,
        error: "Cubby Capture is reloading an update.",
      },
      reloadCountAtReply: 0,
    });
    await expect
      .poll(() =>
        harness.worker.evaluate(
          () => (globalThis as ReloadProbe).__reloadCount ?? 0,
        ),
      )
      .toBe(1);
  } finally {
    await harness.cleanup();
  }
});

test("local enrollOrderHistory enforces origin, permission, deny list, and account proof", async () => {
  const restricted = await launch("restricted", { nativeProbe: true });
  try {
    await connect(restricted);
    expect(
      await nativeProbe(restricted, "enrollOrderHistory", {
        url: STORE_HISTORY_URL,
      }),
    ).toEqual({
      id: "local",
      ok: false,
      error: "Grant site access in Chrome before enrolling order history.",
    });
  } finally {
    await restricted.cleanup();
  }

  const harness = await launch("consented", { nativeProbe: true });
  try {
    const baseList = await orderList(Object.keys(ORDERS));
    await harness.serve(STORE_HISTORY_URL, baseList);
    harness.mock.contexts.set(STORE_ORIGIN + "/", {
      vendorAccount: {
        shortcode: STORE_VENDOR_ACCOUNT,
        vendorName: "Example Store",
      },
    });
    await connect(harness);

    const cubbyPage = await harness.context.newPage();
    await cubbyPage.goto(harness.mock.origin + "/settings", {
      waitUntil: "domcontentloaded",
    });
    await expect(cubbyPage.locator("html")).toHaveAttribute(
      "data-cubby-capture-bridge-protocol",
      "2",
    );
    expect(
      await bridgeCallFromPage(cubbyPage, "enrollOrderHistory", {
        url: STORE_HISTORY_URL,
      }),
    ).toMatchObject({
      ok: false,
      error: "Only the local native host can enroll order history.",
    });
    await cubbyPage.close();

    harness.mock.setConfig((config) => {
      config.settings.deniedDomains = ["store.example"];
    });
    await fireAlarm(harness, "cubby-config");
    await expect
      .poll(() =>
        nativeProbe(harness, "enrollOrderHistory", { url: STORE_HISTORY_URL }),
      )
      .toEqual({
        id: "local",
        ok: false,
        error: "Cubby doesn’t read this address.",
      });
    harness.mock.setConfig((config) => {
      config.settings.deniedDomains = [];
    });
    await fireAlarm(harness, "cubby-config");
    await expect
      .poll(() =>
        harness.worker.evaluate(async () => {
          const { config } = await chrome.storage.local.get("config");
          return (
            config as { config?: { settings?: { deniedDomains?: string[] } } }
          )?.config?.settings?.deniedDomains;
        }),
      )
      .toEqual([]);

    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: STORE_HISTORY_URL,
      }),
    ).toEqual({
      id: "local",
      ok: false,
      error: "Automatic checks need a recognizable store account.",
    });
    expect(
      await harness.worker.evaluate(
        (url) => chrome.tabs.query({ url }),
        STORE_HISTORY_URL,
      ),
    ).toEqual([]);

    await harness.serve(
      STORE_HISTORY_URL,
      baseList.replace("<main>", `${storeNav()}<main>`),
    );
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: `${STORE_HISTORY_URL}#top`,
        vendorAccount: STORE_VENDOR_ACCOUNT,
      }),
    ).toEqual({
      id: "local",
      ok: true,
      data: {
        enrolled: true,
        origin: STORE_ORIGIN,
        historyUrl: STORE_HISTORY_URL,
        vendorAccount: STORE_VENDOR_ACCOUNT,
        action: "updated",
      },
    });
    expect(
      await harness.worker.evaluate(
        (url) => chrome.tabs.query({ url }),
        STORE_HISTORY_URL,
      ),
    ).toEqual([]);
    expect(await nativeProbe(harness, "inspectChecks")).toMatchObject({
      ok: true,
      data: {
        orders: [
          {
            origin: STORE_ORIGIN,
            enrollment: "history",
            status: "eligible",
          },
        ],
      },
    });
    expect(JSON.stringify(harness.mock.callsTo("context"))).not.toContain(
      "/orders",
    );
    expect(JSON.stringify(harness.mock.callsTo("context"))).not.toContain(
      Object.keys(ORDERS)[0]!,
    );
    // Unsafe / query URLs and wrong vendorAccount fail closed before opening a tab.
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: `${STORE_ORIGIN}/logout`,
      }),
    ).toEqual({
      id: "local",
      ok: false,
      error: "Order history URL is not allowed.",
    });
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: `${STORE_HISTORY_URL}?page=2`,
      }),
    ).toEqual({
      id: "local",
      ok: false,
      error: "Order history URL must not include a query or fragment.",
    });
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: STORE_HISTORY_URL,
        vendorAccount: "VACCT-9ZZZ",
      }),
    ).toEqual({
      id: "local",
      ok: false,
      error:
        "The Cubby account for this store does not match the requested vendorAccount.",
    });
    // Conflicting historyUrl for an already-enrolled vendorAccount fails closed.
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: `${STORE_ORIGIN}/purchases`,
        vendorAccount: STORE_VENDOR_ACCOUNT,
      }),
    ).toEqual({
      id: "local",
      ok: false,
      error:
        "This store account is already enrolled at a different order history URL.",
    });
    // Non-order-list page fails closed.
    const secondOrigin = "https://config-store.example";
    const secondHistoryUrl = `${secondOrigin}/orders`;
    const secondVendorAccount = "VACCT-3XYZ";
    await harness.serve(
      `${secondOrigin}/about`,
      `<!doctype html><html><head><script>window.__cfg = { customerId: "CUST98765432" };</script></head><body><main><h1>About</h1><p>Welcome</p></main></body></html>`,
    );
    harness.mock.contexts.set(`${secondOrigin}/`, {
      vendorAccount: {
        shortcode: secondVendorAccount,
        vendorName: "Config Proof Store",
      },
    });
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: `${secondOrigin}/about`,
      }),
    ).toEqual({
      id: "local",
      ok: false,
      error: "Page is not a recognizable order history.",
    });
    await harness.serve(
      secondHistoryUrl,
      baseList.replace(
        "<head>",
        `<head><script>window.__cfg = { customerId: "CUST98765432" };</script>`,
      ),
    );
    // Config-only customerId account proof enrolls cleanly.
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: secondHistoryUrl,
      }),
    ).toEqual({
      id: "local",
      ok: true,
      data: {
        enrolled: true,
        origin: secondOrigin,
        historyUrl: secondHistoryUrl,
        vendorAccount: secondVendorAccount,
        action: "updated",
      },
    });
    // Idempotent repeat on an active enrollment returns action: "enrolled".
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: STORE_HISTORY_URL,
        vendorAccount: STORE_VENDOR_ACCOUNT,
      }),
    ).toEqual({
      id: "local",
      ok: true,
      data: {
        enrolled: true,
        origin: STORE_ORIGIN,
        historyUrl: STORE_HISTORY_URL,
        vendorAccount: STORE_VENDOR_ACCOUNT,
        action: "enrolled",
      },
    });
    // Pausing an enrolled account and re-enrolling with a different store login fails closed.
    const grantId = harness.mock.config.grant.id;
    const digest = await storeIdentity();
    await harness.worker.evaluate(
      (key) => chrome.storage.local.set({ [key]: true }),
      `evidencePause:${grantId}:${digest}`,
    );
    await harness.serve(
      STORE_HISTORY_URL,
      baseList.replace("<main>", `${storeNav("other-buyer")}<main>`),
    );
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: STORE_HISTORY_URL,
        vendorAccount: STORE_VENDOR_ACCOUNT,
      }),
    ).toEqual({
      id: "local",
      ok: false,
      error: "Sign in to the original store account to resume.",
    });
    // Signing back into the original store account resumes the paused enrollment.
    await harness.serve(
      STORE_HISTORY_URL,
      baseList.replace("<main>", `${storeNav()}<main>`),
    );
    expect(
      await nativeProbe(harness, "enrollOrderHistory", {
        url: STORE_HISTORY_URL,
        vendorAccount: STORE_VENDOR_ACCOUNT,
      }),
    ).toEqual({
      id: "local",
      ok: true,
      data: {
        enrolled: true,
        origin: STORE_ORIGIN,
        historyUrl: STORE_HISTORY_URL,
        vendorAccount: STORE_VENDOR_ACCOUNT,
        action: "resumed",
      },
    });
    expect(await nativeProbe(harness, "inspectChecks")).toMatchObject({
      ok: true,
      data: {
        orders: expect.arrayContaining([
          {
            origin: STORE_ORIGIN,
            enrollment: "history",
            status: "eligible",
          },
          {
            origin: secondOrigin,
            enrollment: "history",
            status: "eligible",
          },
        ]),
      },
    });
  } finally {
    await harness.cleanup();
  }
});

test("interactive command wake leaves due parcel discovery to the alarm", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const page = await connect(harness);
    const polls = () => harness.mock.callsTo("commands/next");
    await expect.poll(() => polls().length).toBeGreaterThan(0);
    await page.close();
    await harness.worker.evaluate(
      (id) =>
        chrome.storage.local.set({
          [`trackingOrigins:${id}`]: ["https://tools.usps.com"],
        }),
      harness.mock.config.grant.id,
    );
    const before = polls().length;
    expect(await nativeProbe(harness, "wakeAgentCommands")).toMatchObject({
      ok: true,
      data: { polling: true },
    });
    await expect.poll(() => polls().length).toBeGreaterThanOrEqual(before + 2);
    expect(
      polls()
        .slice(before, before + 2)
        .map((call) => call.body),
    ).toEqual([{ skipImages: true }, { skipImages: true }]);
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => polls().at(-1)?.body)
      .toMatchObject({
        trackingOrigins: ["https://tools.usps.com"],
        evidence: { action: "claim" },
      });
  } finally {
    await harness.cleanup();
  }
});

test("a local wake restores missing alarms without resetting a healthy schedule", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    await connect(harness);
    await harness.worker.evaluate(async () => {
      await chrome.alarms.clear("cubby-tasks");
      await chrome.alarms.clear("cubby-config");
    });
    expect(await nativeProbe(harness)).toMatchObject({
      data: { alarms: { tasks: null, config: null } },
    });
    const alarms = () =>
      harness.worker.evaluate(() =>
        Promise.all([
          chrome.alarms.get("cubby-tasks"),
          chrome.alarms.get("cubby-config"),
        ]),
      );
    expect(await nativeProbe(harness, "wakeAgentCommands")).toMatchObject({
      ok: true,
    });
    await expect.poll(alarms).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "cubby-tasks", periodInMinutes: 1 }),
        expect.objectContaining({
          name: "cubby-config",
          periodInMinutes: 15,
        }),
      ]),
    );
    const scheduled = await alarms();
    expect(await nativeProbe(harness, "wakeAgentCommands")).toMatchObject({
      ok: true,
    });
    expect(await nativeProbe(harness)).toMatchObject({
      data: {
        alarms: { tasks: expect.any(Number), config: expect.any(Number) },
      },
    });
    expect(await alarms()).toEqual(expect.arrayContaining(scheduled));
  } finally {
    await harness.cleanup();
  }
});

test("the config alarm reconnects a disconnected local host once", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    await connect(harness);
    const connections = () =>
      harness.worker.evaluate(
        () =>
          (globalThis as typeof globalThis & { probeConnections: number })
            .probeConnections,
      );
    await expect.poll(connections).toBe(1);
    await harness.worker.evaluate(() => {
      (
        globalThis as typeof globalThis & { disconnectProbe: () => void }
      ).disconnectProbe();
    });
    await fireAlarm(harness, "cubby-config");
    await expect.poll(connections, { timeout: 3000 }).toBe(2);
    expect(await nativeProbe(harness)).toMatchObject({ ok: true });
  } finally {
    await harness.cleanup();
  }
});

test("local check diagnostics explain the current grant without leaking parcel details", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    await connect(harness);
    await harness.worker.evaluate(() =>
      chrome.storage.local.set({
        "orderHistoryProfiles:00000000-0000-4000-8000-000000000001": [
          {
            vendorAccount: "VACCT-SHP22",
            historyUrl: "https://shop.example/private-history",
            accountIdentityDigest: "b".repeat(64),
          },
        ],
        ["evidencePause:00000000-0000-4000-8000-000000000001:" +
        "b".repeat(64)]: true,
        "orderHistoryProfiles:other": [
          {
            vendorAccount: "VACCT-OTH22",
            historyUrl: "https://other.example/orders",
            accountIdentityDigest: "d".repeat(64),
          },
        ],
        "trackingOrigins:00000000-0000-4000-8000-000000000001": [
          "https://www.ups.com",
          "https://www.fedex.com",
        ],
        "evidencePause:00000000-0000-4000-8000-000000000001:https://www.ups.com": true,
        "evidencePause:other:https://www.fedex.com": true,
      }),
    );
    const result = await nativeProbe(harness);
    expect(result).toEqual({
      id: "local",
      ok: true,
      data: {
        alarms: { tasks: expect.any(Number), config: expect.any(Number) },
        browserPaused: false,
        quietHours: expect.any(Boolean),
        orders: [
          {
            origin: "https://shop.example",
            enrollment: "history",
            status: "verification_paused",
          },
        ],
        sites: expect.arrayContaining([
          { origin: "https://www.ups.com", status: "verification_paused" },
          { origin: "https://www.fedex.com", status: "eligible" },
        ]),
      },
    });
    await harness.worker.evaluate(() =>
      chrome.storage.local.set({
        "parcelChecksPaused:00000000-0000-4000-8000-000000000001": true,
      }),
    );
    expect(await nativeProbe(harness)).toMatchObject({
      data: {
        sites: expect.arrayContaining([
          { origin: "https://www.ups.com", status: "package_paused" },
        ]),
      },
    });
  } finally {
    await harness.cleanup();
  }
});

test("local check diagnostics distinguish missing site access from a denied site", async () => {
  const harness = await launch("restricted", { nativeProbe: true });
  try {
    harness.mock.setConfig((config) => {
      config.settings.deniedDomains = ["ups.com"];
    });
    await connect(harness);
    await harness.worker.evaluate(() =>
      chrome.storage.local.set({
        "trackingOrigins:00000000-0000-4000-8000-000000000001": [
          "https://www.ups.com",
          "https://www.fedex.com",
        ],
      }),
    );
    expect(await nativeProbe(harness)).toMatchObject({
      data: {
        sites: expect.arrayContaining([
          { origin: "https://www.ups.com", status: "denied" },
          { origin: "https://www.fedex.com", status: "permission_missing" },
        ]),
      },
    });
    await harness.worker.evaluate(async () => {
      const { connection } = await chrome.storage.local.get("connection");
      if (!connection || typeof connection !== "object")
        throw new Error("Missing synthetic connection");
      await chrome.storage.local.set({
        connection: { ...connection, signedOut: true },
      });
    });
    expect(await nativeProbe(harness)).toEqual({
      id: "local",
      ok: false,
      error: "No active browser connection.",
    });
  } finally {
    await harness.cleanup();
  }
});

test("scheduled poll drains multiple automatic parcels before recording lastTracking", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = DEFAULT_TRACKING_SITES;
    });
    const targets = [
      trackingDestination("https://tools.usps.com", "9400000000000000000000"),
      trackingDestination("https://www.ups.com", "1Z0000000000000000"),
    ];
    for (const target of targets) {
      const url = browserEvidenceDestination(target)!.href;
      await harness.context.route(
        (candidate) => candidate.href === url,
        (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<title>Tracking</title><main><p data-testid="tracking-number">${target.trackingNumber}</p><p data-testid="tracking-status">Delivered</p></main>`,
          }),
      );
    }

    const page = await connect(harness);
    await expect
      .poll(() => harness.mock.callsTo("commands/next").length)
      .toBeGreaterThan(0);

    const grantId = harness.mock.config.grant.id;
    const lastTrackingKey = `lastTracking:${grantId}`;
    const readLastTracking = () =>
      harness.worker.evaluate(
        async (key) => (await chrome.storage.local.get(key))[key],
        lastTrackingKey,
      );

    await page.locator("#tracking-sites summary").click();
    await page.getByRole("checkbox", { name: "USPS" }).check();
    await page.getByRole("checkbox", { name: "UPS", exact: true }).check();
    await expect
      .poll(() =>
        harness.worker.evaluate(
          async (key) => (await chrome.storage.local.get(key))[key],
          `trackingOrigins:${grantId}`,
        ),
      )
      .toEqual(
        expect.arrayContaining([
          "https://tools.usps.com",
          "https://www.ups.com",
        ]),
      );
    await page.close();
    expect(await readLastTracking()).toBeUndefined();

    const claims: BrowserEvidenceClaim[] = targets.map((target, index) => ({
      automatic: true as const,
      run: (index === 0
        ? "RUN-AAAA"
        : "RUN-BBBB") as BrowserEvidenceClaim["run"],
      lease: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 90_000).toISOString(),
      target,
    }));
    const claimRequests: Array<{
      pendingOnly: boolean;
      trackingOrigins: string[] | undefined;
      offered: string | null;
      lastTrackingBefore: unknown;
    }> = [];
    const reports: Array<{ run: string; trackingNumber: string }> = [];
    const lastTrackingAtReport: unknown[] = [];

    harness.mock.setEvidence(async (request) => {
      switch (request.action) {
        case "claim": {
          const lastTrackingBefore = await readLastTracking();
          const pendingOnly = request.pendingOnly === true;
          const nextOrigin =
            claims[0] && claims[0].target.kind === "carrier_tracking"
              ? browserEvidenceDestination(claims[0].target)?.origin
              : undefined;
          const next =
            !pendingOnly &&
            nextOrigin &&
            request.trackingOrigins?.includes(nextOrigin)
              ? claims.shift()!
              : null;
          claimRequests.push({
            pendingOnly,
            trackingOrigins: request.trackingOrigins,
            offered: next?.run ?? null,
            lastTrackingBefore,
          });
          return { action: "claim", version: 1, claim: next };
        }
        case "check":
          return { action: "check", version: 1, accepted: true };
        case "report": {
          if (request.result.kind === "parcel_page") {
            reports.push({
              run: request.run,
              trackingNumber: request.result.trackingNumber,
            });
          }
          lastTrackingAtReport.push(await readLastTracking());
          return {
            action: "report",
            version: 1,
            accepted: true,
            verifiedStatus: "delivered",
          };
        }
        default:
          throw new Error(`Unexpected evidence action: ${String(request)}`);
      }
    });

    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(readLastTracking).toEqual(expect.any(Number));
    const recordedAt = await readLastTracking();

    expect(reports).toEqual([
      { run: "RUN-AAAA", trackingNumber: targets[0]!.trackingNumber },
      { run: "RUN-BBBB", trackingNumber: targets[1]!.trackingNumber },
    ]);
    expect(lastTrackingAtReport).toEqual([undefined, undefined]);
    expect(claimRequests).toEqual(
      ["RUN-AAAA", "RUN-BBBB", null].map((offered) => ({
        pendingOnly: false,
        trackingOrigins: expect.arrayContaining([
          "https://tools.usps.com",
          "https://www.ups.com",
        ]),
        offered,
        lastTrackingBefore: undefined,
      })),
    );

    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => claimRequests.length).toBe(4);
    expect(claimRequests[3]).toEqual({
      pendingOnly: true,
      trackingOrigins: expect.arrayContaining([
        "https://tools.usps.com",
        "https://www.ups.com",
      ]),
      offered: null,
      lastTrackingBefore: recordedAt,
    });
    expect(await readLastTracking()).toBe(recordedAt);
  } finally {
    await harness.cleanup();
  }
});

test("scheduled poll skips lastTracking cooldown when server reports busy null claim", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = DEFAULT_TRACKING_SITES;
    });

    const page = await connect(harness);
    await expect
      .poll(() => harness.mock.callsTo("commands/next").length)
      .toBeGreaterThan(0);

    const grantId = harness.mock.config.grant.id;
    const lastTrackingKey = `lastTracking:${grantId}`;
    const readLastTracking = () =>
      harness.worker.evaluate(
        async (key) => (await chrome.storage.local.get(key))[key],
        lastTrackingKey,
      );

    await page.locator("#tracking-sites summary").click();
    await page.getByRole("checkbox", { name: "USPS" }).check();
    await expect
      .poll(() =>
        harness.worker.evaluate(
          async (key) => (await chrome.storage.local.get(key))[key],
          `trackingOrigins:${grantId}`,
        ),
      )
      .toEqual(expect.arrayContaining(["https://tools.usps.com"]));
    await page.close();
    expect(await readLastTracking()).toBeUndefined();

    let busy = true;
    const claimRequests: Array<{
      pendingOnly: boolean;
      trackingOrigins: string[] | undefined;
      busy: boolean;
    }> = [];
    harness.mock.setEvidence((request) => {
      if (request.action !== "claim")
        throw new Error(`Unexpected evidence action: ${String(request)}`);
      const isBusy = busy;
      claimRequests.push({
        pendingOnly: request.pendingOnly === true,
        trackingOrigins: request.trackingOrigins,
        busy: isBusy,
      });
      return {
        action: "claim",
        version: 1,
        claim: null,
        ...(isBusy && { busy: true as const }),
      };
    });

    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => claimRequests.length).toBe(1);
    expect(claimRequests[0]).toEqual({
      pendingOnly: false,
      trackingOrigins: ["https://tools.usps.com"],
      busy: true,
    });
    expect(await readLastTracking()).toBeUndefined();

    busy = false;
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => claimRequests.length).toBe(2);
    await expect.poll(readLastTracking).toEqual(expect.any(Number));
    const recordedAt = await readLastTracking();
    expect(claimRequests[1]).toEqual({
      pendingOnly: false,
      trackingOrigins: ["https://tools.usps.com"],
      busy: false,
    });

    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => claimRequests.length).toBe(3);
    expect(claimRequests[2]).toEqual({
      pendingOnly: true,
      trackingOrigins: ["https://tools.usps.com"],
      busy: false,
    });
    expect(await readLastTracking()).toBe(recordedAt);
  } finally {
    await harness.cleanup();
  }
});
