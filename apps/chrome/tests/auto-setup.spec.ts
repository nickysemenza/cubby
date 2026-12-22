import type { BrowserHistoryProfile } from "@cubby/schemas/browser-evidence";
import type { BrowserEvidenceClaim } from "@cubby/schemas/browser-repair";
import {
  knownIndexHash,
  knownOrderAccountSentinelKey,
  knownOrderIndexKey,
} from "@cubby/schemas/values/browser-domains";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { expect, test } from "@playwright/test";

import { readEvidenceDocument } from "../src/background-evidence.ts";

import {
  connect,
  fireAlarm,
  launch,
  quiet,
  visit,
  type Harness,
} from "./harness.ts";

const STORE_ORIGIN = "https://store.example";
const STORE_HISTORY_URL = `${STORE_ORIGIN}/orders`;
const SIBLING_ORIGIN = "https://other.store.example";
const SIBLING_HISTORY_URL = `${SIBLING_ORIGIN}/orders`;
const STORE_VACCT = "VACCT-SYN23" as BrowserHistoryProfile["vendorAccount"];
const STORE_NAME = "Synthetic Store";

const pathProofNav = (accountId = "customer-42") =>
  `<nav aria-label="My account" data-account-id="${accountId}"><a rel="me" href="/members/${accountId}">My profile</a></nav>`;

const configProofScript = (customerId = "CUST12345") =>
  `<script>window.__cfg = { customerId: "${customerId}" };</script>`;

function makeOrderList(orderIds: string[], headerHtml: string): string {
  const cards = orderIds
    .map(
      (id, idx) => `
<article class="order-card">
  <h2>Order #${id}</h2>
  <p>Delivered January ${10 + idx}, 2026 · $24.50</p>
  <a href="/orders/details?orderId=${encodeURIComponent(id)}">Order details</a>
</article>`,
    )
    .join("\n");
  return `<!doctype html><html><head><title>Your Orders</title></head><body>${headerHtml}<main><h1>Your Orders</h1>${cards}</main></body></html>`;
}

async function orderHashes(
  vendorAccount: string,
  orderIds: readonly string[],
): Promise<string[]> {
  const hashes: string[] = [];
  for (const id of orderIds) {
    const key = knownOrderIndexKey(vendorAccount, id);
    if (key) hashes.push(await knownIndexHash(key));
  }
  return hashes;
}

const getStored = (harness: Harness, key: string) =>
  harness.worker.evaluate(
    async (k) => (await chrome.storage.local.get(k))[k],
    key,
  );

const nativeCall = (
  harness: Harness,
  command: string,
  payload?: Record<string, unknown>,
) =>
  harness.worker.evaluate(
    ({ command, payload }) =>
      (
        globalThis as unknown as {
          nativeCommand: (
            cmd: string,
            data?: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        }
      ).nativeCommand(command, payload),
    { command, payload },
  );

test("canonicalAutoHistoryUrl and resolveTrackingOriginEnabled handle edge cases", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const result = await options.evaluate(async () => {
      const mod: typeof import("../src/order-history.ts") = await import(
        chrome.runtime.getURL("order-history.js")
      );
      return {
        plain: mod.canonicalAutoHistoryUrl("https://store.example/orders"),
        withSafeParams: mod.canonicalAutoHistoryUrl(
          "https://store.example/orders?ref_=nav&utm_source=menu#top",
        ),
        withFilter: mod.canonicalAutoHistoryUrl(
          "https://store.example/orders?filter=open",
        ),
        withFrom: mod.canonicalAutoHistoryUrl(
          "https://store.example/orders?from=2025",
        ),
        withSource: mod.canonicalAutoHistoryUrl(
          "https://store.example/orders?source=email",
        ),
        withShortS: mod.canonicalAutoHistoryUrl(
          "https://store.example/orders?s=1",
        ),
        withPagePath: mod.canonicalAutoHistoryUrl(
          "https://store.example/orders/page/2",
        ),
        withCreds: mod.canonicalAutoHistoryUrl(
          "https://user:pass@store.example/orders",
        ),
        httpOnly: mod.canonicalAutoHistoryUrl("http://store.example/orders"),
        truthTable: {
          offOverridesAll: mod.resolveTrackingOriginEnabled({
            origin: "https://carrier.example",
            choice: "off",
            hasLegacyList: true,
            inLegacyList: true,
            inAutomatic: true,
          }),
          offOverridesWithoutLegacy: mod.resolveTrackingOriginEnabled({
            origin: "https://carrier.example",
            choice: "off",
            hasLegacyList: false,
            inLegacyList: false,
            inAutomatic: true,
          }),
          onHonorsLegacyRemoval: mod.resolveTrackingOriginEnabled({
            origin: "https://carrier.example",
            choice: "on",
            hasLegacyList: true,
            inLegacyList: false,
            inAutomatic: true,
          }),
          onSurvivesGrantRotation: mod.resolveTrackingOriginEnabled({
            origin: "https://carrier.example",
            choice: "on",
            hasLegacyList: false,
            inLegacyList: false,
            inAutomatic: false,
          }),
          onWithLegacy: mod.resolveTrackingOriginEnabled({
            origin: "https://carrier.example",
            choice: "on",
            hasLegacyList: true,
            inLegacyList: true,
            inAutomatic: false,
          }),
          unsetUsesAutomatic: mod.resolveTrackingOriginEnabled({
            origin: "https://carrier.example",
            choice: undefined,
            hasLegacyList: false,
            inLegacyList: false,
            inAutomatic: true,
          }),
          unsetUsesLegacy: mod.resolveTrackingOriginEnabled({
            origin: "https://carrier.example",
            choice: undefined,
            hasLegacyList: true,
            inLegacyList: true,
            inAutomatic: false,
          }),
          unsetNeither: mod.resolveTrackingOriginEnabled({
            origin: "https://carrier.example",
            choice: undefined,
            hasLegacyList: false,
            inLegacyList: false,
            inAutomatic: false,
          }),
        },
      };
    });

    expect(result.plain).toBe("https://store.example/orders");
    expect(result.withSafeParams).toBe("https://store.example/orders");
    expect(result.withFilter).toBeNull();
    expect(result.withFrom).toBeNull();
    expect(result.withSource).toBeNull();
    expect(result.withShortS).toBeNull();
    expect(result.withPagePath).toBeNull();
    expect(result.withCreds).toBeNull();
    expect(result.httpOnly).toBeNull();
    expect(result.truthTable).toEqual({
      offOverridesAll: false,
      offOverridesWithoutLegacy: false,
      onHonorsLegacyRemoval: false,
      onSurvivesGrantRotation: true,
      onWithLegacy: true,
      unsetUsesAutomatic: true,
      unsetUsesLegacy: true,
      unsetNeither: false,
    });
  } finally {
    await harness.cleanup();
  }
});

test("revoked order history and carrier choices never come back across revisits, grant rotation, sibling hosts, or rollback", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    const orderIds = ["701001", "701002"];
    const hashes = await orderHashes(STORE_VACCT, orderIds);
    const carrierOrigin = "https://track.carrier.example";
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.trackingSites = [{ origin: carrierOrigin, label: "SynCarrier" }];
      config.automaticSetup = { trackingOrigins: [carrierOrigin] };
    });
    harness.mock.contexts.set(`${STORE_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });
    harness.mock.contexts.set(`${SIBLING_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });

    await harness.serve(
      new RegExp(`^${STORE_ORIGIN.replaceAll(".", "\\.")}/orders`),
      makeOrderList(orderIds, pathProofNav()),
    );
    await harness.serve(
      new RegExp(`^${SIBLING_ORIGIN.replaceAll(".", "\\.")}/orders`),
      makeOrderList(orderIds, pathProofNav()),
    );

    const options = await connect(harness);
    const grant1 = harness.mock.config.grant.id;
    const profilesKey1 = `orderHistoryProfiles:${grant1}`;
    const digest = await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "/members/customer-42"]),
    );

    // 1. Visiting with safe query params auto-enrolls cleanly.
    const tab1 = await visit(harness, `${STORE_HISTORY_URL}?ref_=nav`);
    await expect
      .poll(() => getStored(harness, profilesKey1))
      .toEqual([
        {
          vendorAccount: STORE_VACCT,
          historyUrl: STORE_HISTORY_URL,
          accountIdentityDigest: digest,
        },
      ]);
    await tab1.close();

    // 2. Stop checking in Settings persists browser-wide opt-out.
    await options.locator("#order-history-profiles").waitFor();
    await options
      .locator("#order-history-profiles")
      .getByRole("button", { name: "Stop checking" })
      .click();
    await expect.poll(() => getStored(harness, profilesKey1)).toEqual([]);
    expect(await getStored(harness, `historyOff:${STORE_ORIGIN}`)).toBe(true);
    expect(await getStored(harness, `historyOff:${STORE_VACCT}`)).toBe(true);

    // Turn carrier off too; verify summary says "On for 1 site" first.
    const tracking = options.locator("#tracking-sites");
    await expect(tracking).toContainText("On for 1 site");
    await tracking.locator("summary").click();
    const box = tracking.getByRole("checkbox", { name: "SynCarrier" });
    await expect(box).toBeChecked();
    await box.uncheck();
    await expect
      .poll(() => getStored(harness, `trackingChoice:${carrierOrigin}`))
      .toBe("off");

    // 3. Revisit store -> stays off with zero extra context calls.
    const contextCountBefore = harness.mock.callsTo("context").length;
    const tab2 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, profilesKey1)).toEqual([]);
    expect(harness.mock.callsTo("context").length).toBe(contextCountBefore);
    await tab2.close();

    // 4. Native-host enrollOrderHistory refuses while historyOff is set.
    const nativeRes = await nativeCall(harness, "enrollOrderHistory", {
      url: STORE_HISTORY_URL,
    });
    expect(nativeRes).toEqual({
      id: "local",
      ok: false,
      error:
        "Automatic checks are turned off for this store in Capture settings.",
    });

    // 5. Rotate/re-enable browser (new grantId) -> both history and carrier stay off.
    const grant2 = "00000000-0000-4000-8000-000000000099";
    harness.mock.setConfig((config) => {
      config.grant = { id: grant2, deviceLabel: "Test Chrome" };
    });
    await options.evaluate(async () => {
      const state: typeof import("../src/state.ts") = await import(
        chrome.runtime.getURL("state.js")
      );
      await state.rotateBrowserInstallation();
    });
    await options.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: "sync-config" });
    });
    await expect
      .poll(
        async () =>
          (
            (await getStored(harness, "config")) as {
              config?: { grant?: { id?: string } };
            }
          )?.config?.grant?.id,
      )
      .toBe(grant2);

    const tab3 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(
      await getStored(harness, `orderHistoryProfiles:${grant2}`),
    ).toBeUndefined();
    await tab3.close();

    // 6. Sibling host with same VACCT stays off too.
    const tab4 = await visit(harness, SIBLING_HISTORY_URL);
    await quiet();
    expect(
      await getStored(harness, `orderHistoryProfiles:${grant2}`),
    ).toBeUndefined();
    await tab4.close();

    // 7. Carrier stays off after reload and grant rotation.
    const effectiveAfterRotate = await options.evaluate(
      async ({ grantId, origin }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        return state.effectiveTrackingOrigins(grantId, [origin]);
      },
      { grantId: grant2, origin: carrierOrigin },
    );
    expect(effectiveAfterRotate).toEqual([]);

    // 8. Rollback simulation: trackingChoice="on" while missing from trackingOrigins:<grant> stays off.
    const rollbackCheck = await options.evaluate(
      async ({ grantId, origin }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await chrome.storage.local.set({
          [`trackingChoice:${origin}`]: "on",
          [`trackingOrigins:${grantId}`]: [],
        });
        return state.effectiveTrackingOrigins(grantId, [origin]);
      },
      { grantId: grant2, origin: carrierOrigin },
    );
    expect(rollbackCheck).toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("config-only proof enforces >=2 known orders and guards page-1 miss reports", async () => {
  const harness = await launch("consented");
  try {
    const knownIds = ["801001", "801002"];
    const sentinelKey = knownOrderAccountSentinelKey(STORE_VACCT)!;
    const hashes = [
      ...(await orderHashes(STORE_VACCT, knownIds)),
      await knownIndexHash(sentinelKey),
    ];
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    harness.mock.contexts.set(`${STORE_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });
    const options = await connect(harness);
    const grantId = harness.mock.config.grant.id;
    const profilesKey = `orderHistoryProfiles:${grantId}`;

    // Only 1 matching order with config-only proof -> refuses auto-enroll.
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(["801001", "999999"], configProofScript("CUST12345")),
    );
    const tab1 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, profilesKey)).toBeUndefined();
    await tab1.close();

    // Unknown orders with config-only proof -> refuses auto-enroll.
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(["999998", "999999"], configProofScript("CUST12345")),
    );
    await harness.worker.evaluate(() =>
      chrome.storage.session.remove("autoEnrollFailed"),
    );
    const tab2 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, profilesKey)).toBeUndefined();
    await tab2.close();

    // Two accounts (context returns null) -> refuses auto-enroll.
    harness.mock.contexts.set(`${STORE_ORIGIN}/`, { vendorAccount: null });
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(knownIds, configProofScript("CUST12345")),
    );
    await harness.worker.evaluate(() =>
      chrome.storage.session.remove("autoEnrollFailed"),
    );
    const tab3 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, profilesKey)).toBeUndefined();
    await tab3.close();

    // Config-only with >=2 matching orders (>=50% overlap) -> succeeds.
    harness.mock.contexts.set(`${STORE_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });
    await harness.worker.evaluate(() =>
      chrome.storage.session.remove("autoEnrollFailed"),
    );
    const configDigest = await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "config", "CUST12345"]),
    );
    const tab4 = await visit(harness, STORE_HISTORY_URL);
    await expect
      .poll(() => getStored(harness, profilesKey))
      .toEqual([
        {
          vendorAccount: STORE_VACCT,
          historyUrl: STORE_HISTORY_URL,
          accountIdentityDigest: configDigest,
        },
      ]);
    await tab4.close();

    // Account switch before verification -> refuses with identity.
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(knownIds, configProofScript("OTHER9876")),
    );
    const switchedTab = await visit(harness, STORE_HISTORY_URL);
    const switchedResult = await switchedTab.evaluate(
      `(${readEvidenceDocument.toString()})(${JSON.stringify(STORE_HISTORY_URL)},${JSON.stringify({ kind: "enroll_order", accountIdentityDigest: configDigest })},false,"",null,null,true)`,
    );
    await switchedTab.close();
    expect(switchedResult).toEqual({ kind: "refused", reason: "identity" });

    // Config-only page-1 miss guard: visible orders have zero overlap -> refused unavailable.
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(["999991", "999992"], configProofScript("CUST12345")),
    );
    const claim: BrowserEvidenceClaim = {
      automatic: true,
      run: "RUN-MSS2" as BrowserEvidenceClaim["run"],
      lease: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 90_000).toISOString(),
      target: {
        kind: "missing_order",
        vendorAccount: STORE_VACCT,
        orderNumber: "801001",
        accountIdentityDigest: configDigest,
        history: {
          origin: STORE_ORIGIN,
          key: await sha256Hex(STORE_HISTORY_URL),
        },
        page: 1,
      },
    };
    const reports: unknown[] = [];
    let claimed = false;
    harness.mock.setEvidence(
      (request) => {
        if (request.action === "claim") {
          const next = claimed ? null : claim;
          claimed = true;
          return { action: "claim", version: 1, claim: next };
        }
        if (request.action === "report") {
          reports.push(request.result);
          return { action: "report", version: 1, accepted: true };
        }
        return { action: "check", version: 1, accepted: true };
      },
      false,
      false,
    );
    await options.close();
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => reports.length).toBe(1);
    expect(reports[0]).toEqual({ kind: "refused", reason: "unavailable" });
  } finally {
    await harness.cleanup();
  }
});

test("config-only page-1 miss reports orderFound false when knownIndex lacks account sentinel", async () => {
  const harness = await launch("consented");
  try {
    const productHash = await knownIndexHash(
      "https://store.example/products/synthetic-item",
    );
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes: [productHash] };
      config.automaticSetup = { trackingOrigins: [] };
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
    });
    const options = await connect(harness);
    const grantId = harness.mock.config.grant.id;
    const configDigest = await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "config", "CUST12345"]),
    );
    await harness.worker.evaluate(
      async ({ grantId, profile }) => {
        await chrome.storage.local.set({
          [`orderHistoryProfiles:${grantId}`]: [profile],
        });
      },
      {
        grantId,
        profile: {
          vendorAccount: STORE_VACCT,
          historyUrl: STORE_HISTORY_URL,
          accountIdentityDigest: configDigest,
        },
      },
    );
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(["999991", "999992"], configProofScript("CUST12345")),
    );
    const claim: BrowserEvidenceClaim = {
      automatic: true,
      run: "RUN-MSS3" as BrowserEvidenceClaim["run"],
      lease: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 90_000).toISOString(),
      target: {
        kind: "missing_order",
        vendorAccount: STORE_VACCT,
        orderNumber: "801001",
        accountIdentityDigest: configDigest,
        history: {
          origin: STORE_ORIGIN,
          key: await sha256Hex(STORE_HISTORY_URL),
        },
        page: 1,
      },
    };
    const reports: unknown[] = [];
    let claimed = false;
    harness.mock.setEvidence(
      (request) => {
        if (request.action === "claim") {
          const next = claimed ? null : claim;
          claimed = true;
          return { action: "claim", version: 1, claim: next };
        }
        if (request.action === "report") {
          reports.push(request.result);
          return { action: "report", version: 1, accepted: true };
        }
        return { action: "check", version: 1, accepted: true };
      },
      false,
      false,
    );
    await options.close();
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => reports.length).toBe(1);
    expect(reports[0]).toMatchObject({
      kind: "missing_order",
      finalUrl: `${STORE_ORIGIN}/`,
      accountIdentityDigest: configDigest,
      orderFound: false,
    });
  } finally {
    await harness.cleanup();
  }
});

test("auto-resume respects automatic pauses, 24h throttle, manual pauses, legacy pauses, and digest mismatches", async () => {
  const harness = await launch("consented");
  try {
    const orderIds = ["601001", "601002"];
    const hashes = await orderHashes(STORE_VACCT, orderIds);
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
    });
    harness.mock.contexts.set(`${STORE_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(orderIds, pathProofNav("customer-42")),
    );

    const options = await connect(harness);
    const grantId = harness.mock.config.grant.id;
    const digest = await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "/members/customer-42"]),
    );
    const profile = {
      vendorAccount: STORE_VACCT,
      historyUrl: STORE_HISTORY_URL,
      accountIdentityDigest: digest,
    };
    const pauseKey = `evidencePause:${grantId}:${digest}`;
    const autoKey = `evidencePauseAuto:${grantId}:${digest}`;

    await harness.worker.evaluate(
      async ({ grantId, profile, pauseKey, autoKey }) => {
        await chrome.storage.local.set({
          [`orderHistoryProfiles:${grantId}`]: [profile],
          [pauseKey]: true,
          [autoKey]: { reason: "challenge", pausedAt: Date.now() },
        });
      },
      { grantId, profile, pauseKey, autoKey },
    );

    // 1. Automatic pause auto-resumes on visit with ZERO context network calls.
    const callsBefore = harness.mock.callsTo("context").length;
    const tab1 = await visit(harness, STORE_HISTORY_URL);
    await expect.poll(() => getStored(harness, pauseKey)).toBe(false);
    expect(await getStored(harness, autoKey)).toBeUndefined();
    expect(harness.mock.callsTo("context").length).toBe(callsBefore);
    await tab1.close();

    // 2. Second automatic pause within 24h stays paused (throttled).
    await harness.worker.evaluate(
      async ({ pauseKey, autoKey }) => {
        await chrome.storage.local.set({
          [pauseKey]: true,
          [autoKey]: { reason: "challenge", pausedAt: Date.now() },
        });
      },
      { pauseKey, autoKey },
    );
    const tab2 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, pauseKey)).toBe(true);
    await tab2.close();

    // 3. Clearing throttle allows testing wrong digest -> does NOT auto-resume.
    await harness.worker.evaluate(
      async ({ grantId, digest }) => {
        await chrome.storage.local.remove(
          `evidenceAutoResumeAt:${grantId}:${digest}`,
        );
      },
      { grantId, digest },
    );
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(orderIds, pathProofNav("different-99")),
    );
    const tab3 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, pauseKey)).toBe(true);
    await tab3.close();

    // 4. Legacy pause (no evidencePauseAuto) does NOT auto-resume even with matching digest.
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(orderIds, pathProofNav("customer-42")),
    );
    await harness.worker.evaluate(async (k) => {
      await chrome.storage.local.remove(k);
    }, autoKey);
    const tab4 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, pauseKey)).toBe(true);
    await tab4.close();

    // 5. Manual pause clears evidencePauseAuto and does NOT auto-resume.
    await options.evaluate(
      async ({ grantId, profile, autoKey }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await chrome.storage.local.set({
          [autoKey]: { reason: "challenge", pausedAt: Date.now() },
        });
        await state.updateOrderHistoryProfile(grantId, profile, "pause");
      },
      { grantId, profile, autoKey },
    );
    expect(await getStored(harness, autoKey)).toBeUndefined();
    const tab5 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, pauseKey)).toBe(true);
    await tab5.close();
  } finally {
    await harness.cleanup();
  }
});

test("auto-enroll context call sends only the origin and stays quiet for filtered, paginated, or already-enrolled visits", async () => {
  const harness = await launch("consented");
  try {
    const orderIds = ["501001", "501002"];
    const hashes = await orderHashes(STORE_VACCT, orderIds);
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
    });
    harness.mock.contexts.set(`${STORE_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });
    await harness.serve(
      new RegExp(`^${STORE_ORIGIN.replaceAll(".", "\\.")}/orders`),
      makeOrderList(orderIds, pathProofNav()),
    );

    await connect(harness);
    const grantId = harness.mock.config.grant.id;
    const profilesKey = `orderHistoryProfiles:${grantId}`;

    // Filtered query and paginated path send zero context calls.
    const filtered = await visit(harness, `${STORE_HISTORY_URL}?filter=open`);
    await quiet();
    await filtered.close();
    const paginated = await visit(harness, `${STORE_HISTORY_URL}/page/2`);
    await quiet();
    await paginated.close();
    expect(harness.mock.callsTo("context")).toEqual([]);
    expect(await getStored(harness, profilesKey)).toBeUndefined();

    // Clean visit enrolls and sends EXACTLY { url: "https://store.example/" }.
    const clean = await visit(harness, STORE_HISTORY_URL);
    await expect
      .poll(async () => Array.isArray(await getStored(harness, profilesKey)))
      .toBe(true);
    await clean.close();
    expect(harness.mock.callsTo("context").map((c) => c.body)).toEqual([
      { url: `${STORE_ORIGIN}/` },
    ]);

    // Revisiting while enrolled sends zero additional context calls.
    const again = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    await again.close();
    expect(harness.mock.callsTo("context").length).toBe(1);
  } finally {
    await harness.cleanup();
  }
});

test("auto-enroll syncs an older config before its context call", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    const orderIds = ["501001", "501002"];
    const hashes = await orderHashes(STORE_VACCT, orderIds);
    mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
    });
    mock.contexts.set(`${STORE_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(orderIds, pathProofNav()),
    );
    await connect(harness);

    // Five minutes old: fresh enough to read the page, not to send from it.
    mock.setConfig((config) => {
      config.settings.deniedDomains = ["store.example"];
      config.effectiveDeniedDomains = ["store.example"];
    });
    await harness.worker.evaluate(async () => {
      const { config } = await chrome.storage.local.get("config");
      await chrome.storage.local.set({
        config: {
          ...(config as Record<string, unknown>),
          syncedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        },
      });
    });
    const before = mock.callsTo("config").length;
    await visit(harness, STORE_HISTORY_URL);
    await expect
      .poll(() => mock.callsTo("config").length)
      .toBeGreaterThan(before);
    await quiet();
    expect(mock.callsTo("context")).toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("tracking host safety blocks denied and unpermitted sites and caps effective origins at 20", async () => {
  const harness = await launch("restricted");
  try {
    const deniedOrigin = "https://blocked.example";
    const autoOrigins = Array.from(
      { length: 12 },
      (_, idx) => `https://auto-${idx + 1}.carrier.example`,
    );
    const legacyOrigins = Array.from(
      { length: 12 },
      (_, idx) => `https://legacy-${idx + 1}.carrier.example`,
    );
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = [
        { origin: deniedOrigin, label: "Blocked" },
        ...autoOrigins.map((origin, idx) => ({
          origin,
          label: `Auto ${idx + 1}`,
        })),
      ];
      config.automaticSetup = {
        trackingOrigins: [deniedOrigin, ...autoOrigins],
      };
    });
    harness.mock.setEvidence(() => ({
      action: "claim",
      version: 1,
      claim: null,
    }));

    const options = await connect(harness);
    const grantId = harness.mock.config.grant.id;

    // Restricted build: Settings hides Allow / blocked alerts for non-userChosen automatic sites.
    const tracking = options.locator("#tracking-sites");
    await expect(tracking.getByRole("button", { name: /^Allow / })).toHaveCount(
      0,
    );
    await expect(
      tracking.getByRole("button", { name: /blocked$/ }),
    ).toHaveCount(0);

    // >20 candidate origins are capped at 20 after filtering opt-outs.
    const capped = await options.evaluate(
      async ({ grantId, legacyOrigins, autoOrigins, deniedOrigin }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await chrome.storage.local.set({
          [`trackingOrigins:${grantId}`]: legacyOrigins,
          [`trackingChoicesMigrated:${grantId}`]: true,
          [`trackingChoice:${legacyOrigins[0]}`]: "off",
        });
        return state.effectiveTrackingOrigins(grantId, [
          deniedOrigin,
          ...autoOrigins,
        ]);
      },
      { grantId, legacyOrigins, autoOrigins, deniedOrigin },
    );
    expect(capped.length).toBe(20);
    expect(capped).not.toContain(legacyOrigins[0]);

    // Denied/unpermitted sites are never visited on commands/next poll.
    let visitedDenied = 0;
    await harness.context.route(
      (url) => url.origin === deniedOrigin,
      (route) => {
        visitedDenied += 1;
        return route.fulfill({ contentType: "text/html", body: "<main/>" });
      },
    );
    await fireAlarm(harness, "cubby-tasks");
    await quiet();
    expect(visitedDenied).toBe(0);
  } finally {
    await harness.cleanup();
  }
});

test("manual order-history pause persists across grant rotation", async () => {
  const harness = await launch("consented");
  try {
    const orderIds = ["401001", "401002"];
    const hashes = await orderHashes(STORE_VACCT, orderIds);
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
    });
    harness.mock.contexts.set(`${STORE_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(orderIds, pathProofNav("customer-42")),
    );

    const options = await connect(harness);
    const grant1 = harness.mock.config.grant.id;
    const digest = await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "/members/customer-42"]),
    );
    const profile = {
      vendorAccount: STORE_VACCT,
      historyUrl: STORE_HISTORY_URL,
      accountIdentityDigest: digest,
    };

    await options.evaluate(
      async ({ grantId, profile }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await chrome.storage.local.set({
          [`orderHistoryProfiles:${grantId}`]: [profile],
        });
        await state.updateOrderHistoryProfile(grantId, profile, "pause");
      },
      { grantId: grant1, profile },
    );
    expect(await getStored(harness, `historyPaused:${STORE_VACCT}`)).toBe(true);

    const grant2 = "00000000-0000-4000-8000-000000000101";
    harness.mock.setConfig((config) => {
      config.grant = { id: grant2, deviceLabel: "Test Chrome" };
    });
    await options.evaluate(async () => {
      const state: typeof import("../src/state.ts") = await import(
        chrome.runtime.getURL("state.js")
      );
      await state.rotateBrowserInstallation();
      await chrome.runtime.sendMessage({ type: "sync-config" });
    });
    await expect
      .poll(
        async () =>
          (
            (await getStored(harness, "config")) as {
              config?: { grant?: { id?: string } };
            }
          )?.config?.grant?.id,
      )
      .toBe(grant2);

    const tab = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(
      await getStored(harness, `orderHistoryProfiles:${grant2}`),
    ).toBeUndefined();
    await tab.close();

    // Legacy .140-style pause (only evidencePause:<grant>:<digest>, no historyPaused key)
    // is lazily migrated and also survives grant rotation.
    const grant3 = "00000000-0000-4000-8000-000000000102";
    await options.evaluate(
      async ({ grant1, grant2, profile, digest }) => {
        await chrome.storage.local.remove([
          `orderHistoryProfiles:${grant1}`,
          `evidencePause:${grant1}:${digest}`,
          `historyPaused:${profile.vendorAccount}`,
          "legacyHistoryPauseMigrated",
        ]);
        await chrome.storage.session.remove("autoEnrollFailed");
        await chrome.storage.local.set({
          [`orderHistoryProfiles:${grant2}`]: [profile],
          [`evidencePause:${grant2}:${digest}`]: true,
        });
      },
      { grant1, grant2, profile, digest },
    );
    harness.mock.setConfig((config) => {
      config.grant = { id: grant3, deviceLabel: "Test Chrome" };
    });
    await options.evaluate(async () => {
      const state: typeof import("../src/state.ts") = await import(
        chrome.runtime.getURL("state.js")
      );
      await state.rotateBrowserInstallation();
      await chrome.runtime.sendMessage({ type: "sync-config" });
    });
    await expect
      .poll(
        async () =>
          (
            (await getStored(harness, "config")) as {
              config?: { grant?: { id?: string } };
            }
          )?.config?.grant?.id,
      )
      .toBe(grant3);

    const tab2 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(
      await getStored(harness, `orderHistoryProfiles:${grant3}`),
    ).toBeUndefined();
    expect(await getStored(harness, `historyPaused:${STORE_VACCT}`)).toBe(true);
    await tab2.close();
  } finally {
    await harness.cleanup();
  }
});

test("legacy tracking list migration keeps unchecked carriers off, adds new carriers on, and preserves pauses and explicit opt-ins across rotation", async () => {
  const harness = await launch("consented");
  try {
    const fedex = "https://www.fedex.com";
    const ups = "https://www.ups.com";
    const usps = "https://tools.usps.com";
    const dhl = "https://www.dhl.com";
    const options = await connect(harness);
    const grant1 = harness.mock.config.grant.id;

    // 1. Upgrade from .140: trackingOrigins had [fedex, ups], automaticSetup adds usps.
    //    USPS stays OFF; a brand-new 4th carrier (dhl) added later defaults ON.
    const upgradeResult = await options.evaluate(
      async ({ grantId, fedex, ups, usps, dhl }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await chrome.storage.local.set({
          [`trackingOrigins:${grantId}`]: [fedex, ups],
        });
        const initial = await state.effectiveTrackingOrigins(grantId, [
          fedex,
          ups,
          usps,
        ]);
        const withNewCarrier = await state.effectiveTrackingOrigins(grantId, [
          fedex,
          ups,
          usps,
          dhl,
        ]);
        const stored = await chrome.storage.local.get([
          `trackingChoicesMigrated:${grantId}`,
          `trackingChoice:${usps}`,
        ]);
        return { initial, withNewCarrier, stored };
      },
      { grantId: grant1, fedex, ups, usps, dhl },
    );
    expect(upgradeResult.initial).toEqual([fedex, ups]);
    expect(upgradeResult.withNewCarrier).toEqual([fedex, ups, dhl]);
    expect(upgradeResult.stored[`trackingChoicesMigrated:${grant1}`]).toBe(
      true,
    );
    expect(upgradeResult.stored[`trackingChoice:${usps}`]).toBe("off");

    // 2. Carrier explicitly turned OFF then ON in g1 survives grant rotation to g2.
    await options.evaluate(
      async ({ grantId, usps }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await state.setTrackingOriginChoice(grantId, usps, false, [usps]);
        await state.setTrackingOriginChoice(grantId, usps, true, [usps]);
      },
      { grantId: grant1, usps },
    );
    expect(await getStored(harness, `trackingChoice:${usps}`)).toBe("on");

    const grant2 = "00000000-0000-4000-8000-000000000102";
    harness.mock.setConfig((config) => {
      config.grant = { id: grant2, deviceLabel: "Test Chrome" };
    });
    await options.evaluate(async () => {
      const state: typeof import("../src/state.ts") = await import(
        chrome.runtime.getURL("state.js")
      );
      await state.rotateBrowserInstallation();
      await chrome.runtime.sendMessage({ type: "sync-config" });
    });
    await expect
      .poll(
        async () =>
          (
            (await getStored(harness, "config")) as {
              config?: { grant?: { id?: string } };
            }
          )?.config?.grant?.id,
      )
      .toBe(grant2);

    const afterOptInRotate = await options.evaluate(
      async ({ grantId, usps }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        return {
          withoutAuto: await state.effectiveTrackingOrigins(grantId, []),
          withAuto: await state.effectiveTrackingOrigins(grantId, [usps]),
        };
      },
      { grantId: grant2, usps },
    );
    expect(afterOptInRotate.withoutAuto).toContain(usps);
    expect(afterOptInRotate.withAuto).toContain(usps);

    // 3. Existing parcelChecksPaused:<g2> (without packagesPaused) persists across rotation to g3.
    const pausedMigrated = await options.evaluate(
      async ({ grantId, fedex }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await chrome.storage.local.remove("packagesPaused");
        await chrome.storage.local.set({
          [`parcelChecksPaused:${grantId}`]: true,
        });
        return {
          effective: await state.effectiveTrackingOrigins(grantId, [fedex]),
          globalPaused: (await chrome.storage.local.get("packagesPaused"))[
            "packagesPaused"
          ],
        };
      },
      { grantId: grant2, fedex },
    );
    expect(pausedMigrated).toEqual({ effective: [], globalPaused: true });

    const grant3 = "00000000-0000-4000-8000-000000000103";
    harness.mock.setConfig((config) => {
      config.grant = { id: grant3, deviceLabel: "Test Chrome" };
    });
    await options.evaluate(async () => {
      const state: typeof import("../src/state.ts") = await import(
        chrome.runtime.getURL("state.js")
      );
      await state.rotateBrowserInstallation();
      await chrome.runtime.sendMessage({ type: "sync-config" });
    });
    await expect
      .poll(
        async () =>
          (
            (await getStored(harness, "config")) as {
              config?: { grant?: { id?: string } };
            }
          )?.config?.grant?.id,
      )
      .toBe(grant3);
    const afterPauseRotate = await options.evaluate(
      async ({ grantId, fedex }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        return state.effectiveTrackingOrigins(grantId, [fedex]);
      },
      { grantId: grant3, fedex },
    );
    expect(afterPauseRotate).toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("auto-resume syncs an older config before clearing the pause", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    const orderIds = ["601001", "601002"];
    const hashes = await orderHashes(STORE_VACCT, orderIds);
    mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
    });
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(orderIds, pathProofNav("customer-42")),
    );
    await connect(harness);
    const grantId = mock.config.grant.id;
    const digest = await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "/members/customer-42"]),
    );
    const pauseKey = `evidencePause:${grantId}:${digest}`;

    // Five minutes old: fresh enough to read the page, not to resume from it.
    mock.setConfig((config) => {
      config.settings.deniedDomains = ["store.example"];
      config.effectiveDeniedDomains = ["store.example"];
    });
    await harness.worker.evaluate(
      async ({ grantId, digest, pauseKey, profile }) => {
        const { config } = await chrome.storage.local.get("config");
        await chrome.storage.local.set({
          config: {
            ...(config as Record<string, unknown>),
            syncedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
          },
          [`orderHistoryProfiles:${grantId}`]: [profile],
          [pauseKey]: true,
          [`evidencePauseAuto:${grantId}:${digest}`]: {
            reason: "challenge",
            pausedAt: Date.now(),
          },
        });
      },
      {
        grantId,
        digest,
        pauseKey,
        profile: {
          vendorAccount: STORE_VACCT,
          historyUrl: STORE_HISTORY_URL,
          accountIdentityDigest: digest,
        },
      },
    );
    const before = mock.callsTo("config").length;
    await visit(harness, STORE_HISTORY_URL);
    await expect
      .poll(() => mock.callsTo("config").length)
      .toBeGreaterThan(before);
    await quiet();
    expect(await getStored(harness, pauseKey)).toBe(true);
  } finally {
    await harness.cleanup();
  }
});

test("config-only auto-resume requires known-order overlap", async () => {
  const harness = await launch("consented");
  try {
    const knownIds = ["301001", "301002"];
    const hashes = await orderHashes(STORE_VACCT, knownIds);
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
    });
    await connect(harness);
    const grantId = harness.mock.config.grant.id;
    const digest = await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "config", "CUST12345"]),
    );
    const pauseKey = `evidencePause:${grantId}:${digest}`;
    const autoKey = `evidencePauseAuto:${grantId}:${digest}`;
    await harness.worker.evaluate(
      async ({ grantId, profile, pauseKey, autoKey }) => {
        await chrome.storage.local.set({
          [`orderHistoryProfiles:${grantId}`]: [profile],
          [pauseKey]: true,
          [autoKey]: { reason: "challenge", pausedAt: Date.now() },
        });
      },
      {
        grantId,
        profile: {
          vendorAccount: STORE_VACCT,
          historyUrl: STORE_HISTORY_URL,
          accountIdentityDigest: digest,
        },
        pauseKey,
        autoKey,
      },
    );

    // Unknown orders -> stays paused.
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(["999991", "999992"], configProofScript("CUST12345")),
    );
    const tab1 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, pauseKey)).toBe(true);
    await tab1.close();

    // >=2 matching orders -> auto-resumes.
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(knownIds, configProofScript("CUST12345")),
    );
    const tab2 = await visit(harness, STORE_HISTORY_URL);
    await expect.poll(() => getStored(harness, pauseKey)).toBe(false);
    await tab2.close();
  } finally {
    await harness.cleanup();
  }
});

test("revoking account B does not block already-enrolled account A from auto-resuming", async () => {
  const harness = await launch("consented");
  try {
    const accountA = "VACCT-SYN23" as BrowserHistoryProfile["vendorAccount"];
    const accountB = "VACCT-SYN24" as BrowserHistoryProfile["vendorAccount"];
    const orderIds = ["201001", "201002"];
    const hashes = await orderHashes(accountA, orderIds);
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
    });
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(orderIds, pathProofNav("acct-a")),
    );
    await connect(harness);
    const grantId = harness.mock.config.grant.id;
    const digestA = await sha256Hex(
      JSON.stringify([STORE_ORIGIN, "/members/acct-a"]),
    );
    const pauseKeyA = `evidencePause:${grantId}:${digestA}`;
    const autoKeyA = `evidencePauseAuto:${grantId}:${digestA}`;

    await harness.worker.evaluate(
      async ({ grantId, profileA, pauseKeyA, autoKeyA, origin, accountB }) => {
        await chrome.storage.local.set({
          [`orderHistoryProfiles:${grantId}`]: [profileA],
          [pauseKeyA]: true,
          [autoKeyA]: { reason: "challenge", pausedAt: Date.now() },
          [`historyOff:${origin}`]: true,
          [`historyOff:${accountB}`]: true,
        });
      },
      {
        grantId,
        profileA: {
          vendorAccount: accountA,
          historyUrl: STORE_HISTORY_URL,
          accountIdentityDigest: digestA,
        },
        pauseKeyA,
        autoKeyA,
        origin: STORE_ORIGIN,
        accountB,
      },
    );

    const tab = await visit(harness, STORE_HISTORY_URL);
    await expect.poll(() => getStored(harness, pauseKeyA)).toBe(false);
    await tab.close();
  } finally {
    await harness.cleanup();
  }
});

test("transient context 500 error does not block auto-enroll retry on next visit", async () => {
  const harness = await launch("consented");
  try {
    const orderIds = ["101001", "101002"];
    const hashes = await orderHashes(STORE_VACCT, orderIds);
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes };
      config.automaticSetup = { trackingOrigins: [] };
    });
    harness.mock.contexts.set(`${STORE_ORIGIN}/`, {
      vendorAccount: { shortcode: STORE_VACCT, vendorName: STORE_NAME },
    });
    await harness.serve(
      STORE_HISTORY_URL,
      makeOrderList(orderIds, pathProofNav("customer-42")),
    );
    await connect(harness);
    const grantId = harness.mock.config.grant.id;
    const profilesKey = `orderHistoryProfiles:${grantId}`;

    await harness.worker.evaluate(() => {
      const g = globalThis as unknown as {
        __origFetch?: typeof fetch;
        __failContextOnce?: boolean;
      };
      g.__origFetch = globalThis.fetch.bind(globalThis);
      g.__failContextOnce = true;
      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (g.__failContextOnce && url.endsWith("/api/capture/context")) {
          g.__failContextOnce = false;
          return new Response(JSON.stringify({ error: "temporary" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return g.__origFetch!(input, init);
      };
    });

    const tab1 = await visit(harness, STORE_HISTORY_URL);
    await quiet();
    expect(await getStored(harness, profilesKey)).toBeUndefined();
    const failedCache = await harness.worker.evaluate(
      async () =>
        (await chrome.storage.session.get("autoEnrollFailed"))[
          "autoEnrollFailed"
        ],
    );
    expect(failedCache).toBeUndefined();
    await tab1.close();

    // Next visit retries immediately and succeeds.
    const tab2 = await visit(harness, STORE_HISTORY_URL);
    await expect
      .poll(async () => Array.isArray(await getStored(harness, profilesKey)))
      .toBe(true);
    await tab2.close();
  } finally {
    await harness.cleanup();
  }
});
