import { expect, test } from "@playwright/test";

import { connect, fireAlarm, launch, type Harness } from "./harness.ts";

const getStored = (harness: Harness, key: string) =>
  harness.worker.evaluate(
    async (k) => (await chrome.storage.local.get(k))[k],
    key,
  );

test("a carrier the member turned off never comes back across grant rotation", async () => {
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

    const effectiveAfterRotate = await options.evaluate(async (origin) => {
      const state: typeof import("../src/state.ts") = await import(
        chrome.runtime.getURL("state.js")
      );
      return state.effectiveTrackingOrigins([origin]);
    }, carrierOrigin);
    expect(effectiveAfterRotate).toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("starting up removes saved order-history addresses and keeps what the member turned off", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const digest = "a".repeat(64);
    const kept = {
      "historyOff:https://store.example": true,
      "historyPaused:VAC-MEMB": true,
      "evidencePause:grant:https://track.carrier.example": true,
      "trackingChoice:https://track.carrier.example": "off",
      packagesPaused: true,
    };
    const gone = {
      "orderHistoryProfiles:grant": [
        {
          vendorAccount: "VAC-MEMB",
          accountIdentityDigest: digest,
          historyUrl: "https://store.example/private/orders",
        },
      ],
      observedPages: { fingerprint: 1 },
      [`evidencePause:grant:${digest}`]: true,
      [`evidencePauseAuto:grant:${digest}`]: {
        reason: "challenge",
        pausedAt: 1,
      },
      legacyHistoryPauseMigrated: true,
      "trackingOrigins:grant": ["https://track.carrier.example"],
      "trackingChoicesMigrated:grant": true,
      "parcelChecksPaused:grant": true,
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
        ]);
      },
      { kept, gone },
    );
    expect(left).toEqual(kept);
  } finally {
    await harness.cleanup();
  }
});

test("tracking host safety blocks denied and unpermitted sites and caps effective origins at 20", async () => {
  const harness = await launch("restricted");
  try {
    const deniedOrigin = "https://login.blocked.example";
    const autoOrigins = Array.from(
      { length: 12 },
      (_, idx) => `https://auto-${idx + 1}.carrier.example`,
    );
    const chosenOrigins = Array.from(
      { length: 12 },
      (_, idx) => `https://chosen-${idx + 1}.carrier.example`,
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
    harness.mock.doorbell.setRejectStatus(400);
    const evidencePolls: Array<{
      action: string;
      trackingOrigins?: string[];
    }> = [];
    harness.mock.setEvidence((request) => {
      evidencePolls.push({
        action: request.action,
        ...(request.action === "claim" && request.trackingOrigins
          ? { trackingOrigins: request.trackingOrigins }
          : {}),
      });
      return {
        action: "claim",
        version: 1,
        claim: null,
      };
    });

    const options = await connect(harness);
    // Restricted build: Settings hides Allow / blocked alerts for non-userChosen automatic sites.
    const tracking = options.locator("#tracking-sites");
    await expect(tracking.getByRole("button", { name: /^Allow / })).toHaveCount(
      0,
    );
    await expect(
      tracking.getByRole("button", { name: /blocked$/ }),
    ).toHaveCount(0);

    // >20 candidate origins are capped at 20 after filtering opt-outs on automatic sites.
    const capped = await options.evaluate(
      async ({ chosenOrigins, autoOrigins, deniedOrigin }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await chrome.storage.local.set({
          [`trackingChoice:${autoOrigins[0]}`]: "off",
          ...Object.fromEntries(
            chosenOrigins.map((origin) => [`trackingChoice:${origin}`, "on"]),
          ),
        });
        return state.effectiveTrackingOrigins([deniedOrigin, ...autoOrigins]);
      },
      { chosenOrigins, autoOrigins, deniedOrigin },
    );
    const sortedChosen = [...chosenOrigins].toSorted();
    expect(capped).toEqual([
      deniedOrigin,
      ...autoOrigins.slice(1),
      ...sortedChosen.slice(0, 8),
    ]);
    expect(capped.length).toBe(20);
    expect(capped).not.toContain(autoOrigins[0]);
    expect(capped).not.toContain(sortedChosen[8]);

    // Denied and unpermitted origins are omitted from observed commands/next evidence polls.
    const pollsBefore = evidencePolls.length;
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => evidencePolls.length).toBeGreaterThan(pollsBefore);
    const observed = evidencePolls.slice(pollsBefore);
    expect(observed.length).toBeGreaterThan(0);
    for (const poll of observed) {
      expect(poll.action).toBe("claim");
      expect(poll.trackingOrigins ?? []).not.toContain(deniedOrigin);
      for (const origin of autoOrigins)
        expect(poll.trackingOrigins ?? []).not.toContain(origin);
    }
  } finally {
    await harness.cleanup();
  }
});

test("a carrier turned back on and a package pause outlive the connection", async () => {
  const harness = await launch("consented");
  try {
    const origin = "https://track.carrier.example";
    const options = await connect(harness);
    const kept = await options.evaluate(
      async ({ grantId, origin }) => {
        const state: typeof import("../src/state.ts") = await import(
          chrome.runtime.getURL("state.js")
        );
        await state.setTrackingOriginChoice(origin, false);
        await state.setTrackingOriginChoice(origin, true);
        await state.rotateBrowserInstallation();
        const chosen = await state.effectiveTrackingOrigins([]);
        await state.setParcelChecksPaused(grantId, true);
        await state.rotateBrowserInstallation();
        return [chosen, await state.effectiveTrackingOrigins([origin])];
      },
      { grantId: harness.mock.config.grant.id, origin },
    );
    expect(kept).toEqual([[origin], []]);
  } finally {
    await harness.cleanup();
  }
});
