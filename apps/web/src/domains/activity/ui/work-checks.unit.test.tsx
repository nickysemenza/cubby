import type { WorkCauseQueueOutput } from "@cubby/schemas/work-queue";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkChecks } from "./work-checks";

type Cause = WorkCauseQueueOutput["causes"][number];
const cause: Cause = {
  key: "synthetic///evidence_wait",
  source: "synthetic",
  reconciler: null,
  gapKind: null,
  workClass: "evidence_wait",
  count: 1,
  label: "Order receipt check",
  types: [],
  actions: [],
};

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  harness?.dispose();
});

function renderCheck(group: Cause, items: WorkCauseQueueOutput["items"]) {
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation !== "workQueue.causes")
      throw new Error(`Unexpected operation ${operation}`);
    const detail = input && typeof input === "object" && "cause" in input;
    return {
      ok: true,
      data: {
        coverage: {},
        reasons: [],
        causes: detail ? [] : [group],
        items: detail ? items : [],
        nextCursor: null,
      },
    };
  });
  render(<WorkChecks />, { wrapper: harness.wrapper });
  fireEvent.click(screen.getByRole("button", { name: /show open checks/i }));
}

it.each([
  ["evidence_wait", "Waiting"],
  ["agent_work", "Unresolved"],
] as const)(
  "shows a %s row using its work classification",
  async (workClass, label) => {
    renderCheck({ ...cause, key: `synthetic///${workClass}`, workClass }, [
      {
        key: "synthetic:receipt",
        id: null,
        entity: null,
        name: "Receipt check",
        reason: "Verify the order receipt.",
        family: "research",
        executor: workClass === "evidence_wait" ? "external" : "agent",
        reasonKeys: ["synthetic"],
        owners: [],
        shared: true,
        gaps: [],
        dataQuality: null,
        amount: null,
        date: null,
        link: { kind: "record" },
        actions: [],
        displayImages: [],
      },
    ]);

    fireEvent.click(
      await screen.findByRole("button", { name: /receipt check/i }),
    );
    expect(await screen.findByText(label)).toBeVisible();
    expect(screen.getByText("Verify the order receipt.")).toBeVisible();
  },
);

it("shows incomplete coverage when a group with an unknown count returns no rows", async () => {
  renderCheck(
    { ...cause, count: null, partialReason: "incomplete_sources" },
    [],
  );

  fireEvent.click(
    await screen.findByRole("button", {
      name: /receipt check count unavailable/i,
    }),
  );
  expect(
    await screen.findByText("Some records could not be checked."),
  ).toBeVisible();
  expect(
    screen.queryByText("No open records returned for this check."),
  ).toBeNull();
});
