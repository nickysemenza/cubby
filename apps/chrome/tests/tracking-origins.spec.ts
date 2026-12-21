import type { BrowserEvidenceClaim } from "@cubby/schemas/browser-repair";
import { expect, test } from "@playwright/test";

import { connect, fireAlarm, launch } from "./harness.ts";

for (const scenario of [
  {
    name: "all three legacy slugs",
    legacy: ["ups", "usps", "fedex"],
    expected: [
      "https://www.ups.com",
      "https://tools.usps.com",
      "https://www.fedex.com",
    ],
    paused: false,
  },
  {
    name: "subset with unknown slug ignored",
    legacy: ["ups", "unknown-carrier"],
    expected: ["https://www.ups.com"],
    paused: false,
  },
  {
    name: "empty array",
    legacy: [],
    expected: [],
    paused: false,
  },
  {
    name: "paused package checks",
    legacy: ["fedex"],
    expected: ["https://www.fedex.com"],
    paused: true,
  },
]) {
  test(`migrates parcelReview once to exact trackingOrigins (${scenario.name})`, async () => {
    const harness = await launch("consented");
    try {
      const options = await connect(harness);
      const grantId = harness.mock.config.grant.id;
      const legacyKey = `parcelReview:${grantId}`;
      const originsKey = `trackingOrigins:${grantId}`;
      const pausedKey = `parcelChecksPaused:${grantId}`;
      await options.evaluate(
        async ({ legacyKey, pausedKey, legacy, paused }) => {
          await chrome.storage.local.set({
            [legacyKey]: legacy,
            ...(paused ? { [pausedKey]: true } : {}),
          });
        },
        {
          legacyKey,
          pausedKey,
          legacy: scenario.legacy,
          paused: scenario.paused,
        },
      );

      const result = await options.evaluate(
        async ({ grantId, legacyKey, originsKey }) => {
          const state: typeof import("../src/state.ts") = await import(
            chrome.runtime.getURL("state.js")
          );
          const first = (await state.trackingOriginsSnapshot(grantId)).enabled;
          const afterFirst = await chrome.storage.local.get([
            legacyKey,
            originsKey,
          ]);
          const effective = await state.effectiveTrackingOrigins(grantId);
          const second = (await state.trackingOriginsSnapshot(grantId)).enabled;
          const afterSecond = await chrome.storage.local.get([
            legacyKey,
            originsKey,
          ]);
          return { first, effective, second, afterFirst, afterSecond };
        },
        { grantId, legacyKey, originsKey },
      );

      expect(result.first).toEqual(scenario.expected);
      expect(result.second).toEqual(scenario.expected);
      expect(result.effective).toEqual(
        scenario.paused ? [] : scenario.expected,
      );
      expect(result.afterFirst).toEqual({
        [legacyKey]: null,
        [originsKey]: scenario.expected,
      });
      expect(result.afterSecond).toEqual({
        [legacyKey]: null,
        [originsKey]: scenario.expected,
      });
    } finally {
      await harness.cleanup();
    }
  });
}

test("rollback re-selection replaces legacy origins without resurrecting revoked carriers", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const grantId = harness.mock.config.grant.id;
    const legacyKey = `parcelReview:${grantId}`;
    const originsKey = `trackingOrigins:${grantId}`;
    await options.evaluate(
      async ({ legacyKey, originsKey }) => {
        await chrome.storage.local.set({
          [originsKey]: [
            "https://www.ups.com",
            "https://custom.carrier.example",
          ],
          [legacyKey]: ["fedex"],
        });
      },
      { legacyKey, originsKey },
    );
    const result = await options.evaluate(
      async ({ grantId, legacyKey, originsKey }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        const migrated = (await state.trackingOriginsSnapshot(grantId)).enabled;
        const stored = await chrome.storage.local.get([legacyKey, originsKey]);
        return { migrated, stored };
      },
      { grantId, legacyKey, originsKey },
    );
    expect(result.migrated).toEqual([
      "https://custom.carrier.example",
      "https://www.fedex.com",
    ]);
    expect(result.stored).toEqual({
      [legacyKey]: null,
      [originsKey]: ["https://custom.carrier.example", "https://www.fedex.com"],
    });
  } finally {
    await harness.cleanup();
  }
});

test("ungranted tracking destination origin is refused locally before navigation", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = [
        { origin: "https://carrier-a.example", label: "Carrier A" },
      ];
    });
    let visited = 0;
    await harness.context.route(
      (url) => url.origin === "https://carrier-b.example",
      (route) => {
        visited += 1;
        return route.fulfill({
          contentType: "text/html",
          body: "<main>x</main>",
        });
      },
    );
    const claim: BrowserEvidenceClaim = {
      automatic: true,
      run: "RUN-AAAA" as BrowserEvidenceClaim["run"],
      lease: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 90_000).toISOString(),
      target: {
        kind: "carrier_tracking",
        destinationUrl: "https://carrier-b.example/track?id=999000000001",
        trackingNumber: "999000000001",
      },
    };
    const reports: unknown[] = [];
    let sent = false;
    harness.mock.setEvidence(
      (request) => {
        if (request.action === "claim") {
          const next = sent ? null : claim;
          sent = true;
          return { action: "claim", version: 1, claim: next };
        }
        if (request.action === "report") {
          reports.push(request.result);
          return { action: "report", version: 1, accepted: true };
        }
        return { action: "check", version: 1, accepted: true };
      },
      false,
      true,
    );

    const options = await connect(harness);
    const grantId = harness.mock.config.grant.id;
    await options.evaluate(
      (id) =>
        chrome.storage.local.set({
          [`trackingOrigins:${id}`]: ["https://carrier-a.example"],
        }),
      grantId,
    );
    await options.close();

    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => sent).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(visited).toBe(0);
    expect(reports).toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("commands/next sends trackingOrigins as an outer field without legacy carrier or profile fields", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
      config.trackingSites = [
        { origin: "https://carrier.example", label: "Example Carrier" },
      ];
    });
    harness.mock.setEvidence(() => ({
      action: "claim",
      version: 1,
      claim: null,
    }));

    const options = await connect(harness);
    const grantId = harness.mock.config.grant.id;
    await options.evaluate(
      (id) =>
        chrome.storage.local.set({
          [`trackingOrigins:${id}`]: ["https://carrier.example"],
        }),
      grantId,
    );
    await options.close();

    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() =>
        harness.mock
          .callsTo("commands/next")
          .some((call) =>
            Boolean(
              call.body &&
              typeof call.body === "object" &&
              "trackingOrigins" in call.body,
            ),
          ),
      )
      .toBe(true);
    const poll = harness.mock
      .callsTo("commands/next")
      .find(
        (call) =>
          call.body &&
          typeof call.body === "object" &&
          "trackingOrigins" in call.body,
      )?.body as Record<string, unknown>;
    expect(poll.trackingOrigins).toEqual(["https://carrier.example"]);
    expect(poll.receiptCharges).toBeUndefined();
    const evidence = (poll.evidence ?? poll.pendingEvidence) as Record<
      string,
      unknown
    >;
    expect(evidence).toEqual({ version: 1, action: "claim" });
    expect(evidence.carriers).toBeUndefined();
    expect(evidence.amazonProfile).toBeUndefined();
    expect(evidence.ebayProfile).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});
