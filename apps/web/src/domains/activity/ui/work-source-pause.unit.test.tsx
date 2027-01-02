import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkSourcePause } from "./work-source-pause";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
});

it("refreshes a stale Shop review and waits for the member to apply the new revision", async () => {
  harness = createBrowserTestHarness();
  const writes: OperationWireValue[] = [];
  const firstRevision = "a".repeat(64);
  const freshRevision = "b".repeat(64);
  let revision = firstRevision;
  let paused = false;
  const reason = "Check scheduled scans";
  const review = () => ({
    revision,
    paused,
    pauseReason: paused ? reason : null,
    connection: "connected",
    scans: [
      {
        id: null,
        label:
          revision === firstRevision
            ? "Next scheduled scan"
            : "Newly admitted package scan",
        status: "Scheduled",
        retryAt: "2027-02-01T12:00:00.000Z",
      },
    ],
    records: [],
    recordCount: 0,
    effects: ["Pause new scheduled scans."],
    resumeEffects: ["Resume at the next scheduled sweep."],
  });
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "shop.sourcePauseReview")
      return { ok: true, data: review() };
    if (operation !== "shop.setSourcePause")
      throw new Error(`Unexpected operation ${operation}`);
    writes.push(input);
    if (writes.length === 1) {
      revision = freshRevision;
      throw new Error(
        "The Shop source changed. Refresh the review and try again.",
      );
    }
    paused = true;
    return { ok: true, data: review() };
  });
  render(<WorkSourcePause source="Shop" />, { wrapper: harness.wrapper });
  fireEvent.click(await screen.findByRole("button", { name: "Review pause" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Reason" }), {
    target: { value: reason },
  });
  const apply = screen.getByRole("button", { name: "Confirm pause" });
  await waitFor(() => expect(apply).toBeEnabled());
  fireEvent.click(apply);
  expect(await screen.findByText("Newly admitted package scan")).toBeVisible();
  expect(writes).toEqual([
    { intent: "pause", reason, revision: firstRevision },
  ]);
  await waitFor(() => expect(apply).toBeEnabled());
  fireEvent.click(apply);
  expect(
    await screen.findByRole("button", { name: "Review resume" }),
  ).toBeVisible();
  expect(writes).toEqual([
    { intent: "pause", reason, revision: firstRevision },
    { intent: "pause", reason, revision: freshRevision },
  ]);
});
