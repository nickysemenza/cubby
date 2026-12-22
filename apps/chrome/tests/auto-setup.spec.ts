import { expect, test } from "@playwright/test";

import { connect, fireAlarm, launch, quiet, type Harness } from "./harness.ts";

const getStored = (harness: Harness, key: string) =>
  harness.worker.evaluate(
    async (k) => (await chrome.storage.local.get(k))[k],
    key,
  );

test("resolveTrackingOriginEnabled handles edge cases", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const result = await options.evaluate(async () => {
      const mod: typeof import("../src/order-history.ts") = await import(
        chrome.runtime.getURL("order-history.js")
      );
      return {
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

test("a carrier the member turned off never comes back across grant rotation or rollback", async () => {
  const harness = await launch("consented");
  try {
    const carrierOrigin = "https://track.carrier.example";
    harness.mock.setConfig((config) => {
      config.trackingSites = [{ origin: carrierOrigin, label: "SynCarrier" }];
      config.automaticSetup = { trackingOrigins: [carrierOrigin] };
    });
    const options = await connect(harness);
    const tracking = options.locator("#tracking-sites");
    await expect(tracking).toContainText("On for 1 site");
    await tracking.locator("summary").click();
    const box = tracking.getByRole("checkbox", { name: "SynCarrier" });
    await expect(box).toBeChecked();
    await box.uncheck();
    await expect
      .poll(() => getStored(harness, `trackingChoice:${carrierOrigin}`))
      .toBe("off");

    // Rotate the browser (new grantId): the carrier stays off.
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

    // Rollback simulation: trackingChoice="on" while missing from trackingOrigins:<grant> stays off.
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

for (const migrated of [false, true]) {
  test(`starting up removes saved order-history addresses and keeps what the member turned off · ${migrated ? "pauses moved" : "older pauses"}`, async () => {
    const harness = await launch("consented");
    try {
      const options = await connect(harness);
      const [byMember, automatic] = ["a".repeat(64), "b".repeat(64)];
      const kept = {
        "historyOff:https://store.example": true,
        "evidencePause:grant:https://track.carrier.example": true,
      };
      const gone = {
        "orderHistoryProfiles:grant": [
          {
            vendorAccount: "VAC-MEMB",
            accountIdentityDigest: byMember,
            historyUrl: "https://store.example/private/orders",
          },
          {
            vendorAccount: "VAC-AUTO",
            accountIdentityDigest: automatic,
            historyUrl: "https://other.example/private/orders",
          },
        ],
        observedPages: { fingerprint: 1 },
        [`evidencePause:grant:${byMember}`]: true,
        [`evidencePause:grant:${automatic}`]: true,
        [`evidencePauseAuto:grant:${automatic}`]: {
          reason: "challenge",
          pausedAt: 1,
        },
        ...(migrated && { legacyHistoryPauseMigrated: true }),
      };
      const left = await options.evaluate(
        async ({ kept, gone }) => {
          const state: typeof import("../src/state.ts") = await import(
            chrome.runtime.getURL("state.js")
          );
          await chrome.storage.local.set({ ...gone, ...kept });
          await state.prepareStorage();
          return chrome.storage.local.get([
            ...Object.keys(gone),
            ...Object.keys(kept),
            "historyPaused:VAC-MEMB",
            "historyPaused:VAC-AUTO",
          ]);
        },
        { kept, gone },
      );
      // Once moved, an old pause without its new key was resumed since.
      expect(left).toEqual({
        ...kept,
        ...(!migrated && { "historyPaused:VAC-MEMB": true }),
      });
    } finally {
      await harness.cleanup();
    }
  });
}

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
