import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { expect, it } from "vite-plus/test";

import { ensureEntityMetadata } from "~/entity/metadata";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { DeviceInstalls } from "./installs";
import { DeviceNotifications } from "./notifications";

const deviceId = "DEV-AAA2";
const oldId = "DVI-AAZZ";
const at = "2026-12-20T08:00:00.000Z";
const alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const missing = {
  current: {
    assignment: null,
    controls: { kind: "readonly", reason: "computed" },
  },
  result: { kind: "missing" },
} as const;
function install(id: string, old = false) {
  return {
    id,
    deviceId,
    installationId: `synthetic-${id}`,
    bundle: "release",
    appVersion: "1.0",
    osVersion: null,
    lastSeenAt: at,
    automaticWork: true,
    remotePaused: old,
    pushRegistered: old,
    pushLastError: null,
    backgroundAlerts: old,
    createdAt: at,
    updatedAt: at,
    appleIntelligenceAvailable: false,
    actions: [],
    fields: {
      displayName: missing,
      deviceName: missing,
      updateRequired: missing,
      inactive: missing,
      dataQuality: missing,
      displayImages: missing,
    },
  };
}
const firstPage = Array.from({ length: 50 }, (_, i) =>
  install(
    `DVI-AB${alphabet[Math.floor(i / alphabet.length)]}${alphabet[i % alphabet.length]}`,
  ),
);
const props = { record: { id: deviceId } } as ComponentProps<
  typeof DeviceInstalls
>;

async function runInstallCoverage(
  failPageOnce: boolean,
  beforeControlsReady?: (controls: ReturnType<typeof within>) => Promise<void>,
) {
  const harness = createBrowserTestHarness();
  await ensureEntityMetadata(harness.queryClient, "deviceInstall");
  const pages: number[] = [];
  const tests: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entityMedia.displayImages") {
      return { ok: true, data: {} };
    }
    if (operation === "devicePush.test") {
      tests.push(input);
      return { ok: true, data: { accepted: true, error: null } };
    }
    if (operation !== "entity.list") throw new Error(operation);
    const {
      pagination: { pageIndex },
      fields,
    } = input as { pagination: { pageIndex: number }; fields?: string[] };
    if (fields) {
      return {
        ok: true,
        data: {
          items: [],
          selectedFields: fields,
          meta: { pageIndex, pageSize: 50, hasNextPage: false },
        },
      };
    }
    pages.push(pageIndex);
    if (failPageOnce && pageIndex === 1 && pages.length === 2) {
      throw new Error("Synthetic second page failure");
    }
    return {
      ok: true,
      data: {
        items: pageIndex === 0 ? firstPage : [install(oldId, true)],
        meta: {
          pageIndex,
          pageSize: 50,
          hasNextPage: pageIndex === 0,
          totalCount: 51,
        },
      },
    };
  });
  try {
    render(
      <>
        <section aria-label="Install controls">
          <DeviceInstalls {...props} />
        </section>
        <section aria-label="Notification controls">
          <DeviceNotifications {...props} />
        </section>
      </>,
      { wrapper: harness.wrapper },
    );
    const controls = within(
      screen.getByRole("region", { name: "Install controls" }),
    );
    if (beforeControlsReady) {
      await beforeControlsReady(controls);
    }
    expect(
      await controls.findByRole("button", { name: "Pause all" }),
    ).toBeVisible();
    expect(
      await controls.findByRole("button", { name: "Resume all" }),
    ).toBeVisible();
    // 51 installs trigger virtualized rendering in the shared table; sorting by
    // Paused descending brings the paused second-page install to the top.
    const pausedHeader = controls.getByRole("columnheader", {
      name: /^Paused/,
    });
    const sortByPaused = within(pausedHeader).getByRole("button", {
      name: "Sort by Remote paused",
    });
    fireEvent.click(sortByPaused);
    if (pausedHeader.getAttribute("aria-sort") !== "descending") {
      fireEvent.click(sortByPaused);
    }
    expect(
      await controls.findByRole("switch", { name: `Resume ${oldId}` }),
    ).toBeVisible();
    const notifications = within(
      screen.getByRole("region", { name: "Notification controls" }),
    );
    fireEvent.click(
      await notifications.findByRole("button", { name: "Send test" }),
    );
    expect(
      await notifications.findByText(
        "Accepted by APNs. Check the device for delivery.",
      ),
    ).toBeVisible();
    expect(tests).toEqual([{ deviceInstallId: oldId }]);
    return pages;
  } finally {
    restore();
    harness.dispose();
  }
}

it("loads both slots completely and targets the older registration", async () => {
  const pages = await runInstallCoverage(false);
  expect(pages).toEqual([0, 1]);
});

it("recovers from a second-page failure and still targets the older registration", async () => {
  const pages = await runInstallCoverage(true, async (controls) => {
    expect(
      await controls.findByText("Synthetic second page failure"),
    ).toBeVisible();
    expect(controls.queryByRole("button", { name: "Pause all" })).toBeNull();
    fireEvent.click(controls.getByRole("button", { name: "Retry" }));
  });
  expect(pages).toEqual([0, 1, 1]);
});
