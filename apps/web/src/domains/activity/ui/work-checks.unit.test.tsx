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

function renderCheck(
  group: Cause | Cause[],
  items: WorkCauseQueueOutput["items"],
  detailPartial = false,
) {
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation !== "workQueue.causes")
      throw new Error(`Unexpected operation ${operation}`);
    const detail = input && typeof input === "object" && "cause" in input;
    return {
      ok: true,
      data: {
        coverage: {},
        ...(detail && detailPartial
          ? { partialReason: "incomplete_sources" as const }
          : {}),
        causes: detail ? [] : Array.isArray(group) ? group : [group],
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
  ["member_hold", "Needs you"],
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
        executor:
          workClass === "evidence_wait"
            ? "external"
            : workClass === "member_hold"
              ? "human"
              : "agent",
        reasonKeys: ["synthetic"],
        owners: [],
        shared: true,
        gaps: [],
        dataQuality: null,
        assessments: [
          {
            check: "order_id",
            state: "confirmed_absent",
            reason: "not_issued",
            recordedAt: "2026-01-01T00:00:00.000Z",
          },
          { check: "purchase_date", state: "passed" },
          { check: "purchase_itemization", state: "not_applicable" },
          { check: "purchase_display_image", state: "unknown" },
        ],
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
    fireEvent.click(screen.getByText("Check details"));
    for (const text of [
      "Confirmed absent",
      "Found",
      "Not applicable",
      "Unknown",
      "Never issued",
    ])
      expect(screen.getByText(text)).toBeVisible();
  },
);

it("warns when coverage becomes incomplete after the summary loads", async () => {
  renderCheck(cause, [], true);
  fireEvent.click(
    await screen.findByRole("button", { name: /receipt check/i }),
  );
  expect(
    await screen.findByText("Some records could not be checked."),
  ).toBeVisible();
  expect(
    screen.queryByText("No open records returned for this check."),
  ).toBeNull();
});

it("shows incomplete coverage when a group with an unknown count returns no rows", async () => {
  renderCheck(
    { ...cause, count: null, partialReason: "incomplete_sources" },
    [],
  );

  fireEvent.click(
    await screen.findByRole("button", {
      name: /receipt check waiting · count unavailable/i,
    }),
  );
  expect(
    await screen.findByText("Some records could not be checked."),
  ).toBeVisible();
  expect(
    screen.queryByText("No open records returned for this check."),
  ).toBeNull();
});

it("follows empty summary pages and preserves earlier coverage warnings", async () => {
  harness = createBrowserTestHarness();
  const calls: unknown[] = [];
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation !== "workQueue.causes")
      throw new Error("Unexpected operation");
    const next =
      input && typeof input === "object" && "cursor" in input && input.cursor;
    calls.push(next);
    return {
      ok: true,
      data: {
        coverage: {},
        items: [],
        causes: next ? [cause] : [],
        nextCursor: next ? null : "next-source",
        ...(!next && { partialReason: "incomplete_sources" as const }),
      },
    };
  });
  render(<WorkChecks />, { wrapper: harness.wrapper });
  fireEvent.click(screen.getByRole("button", { name: /show open checks/i }));
  expect(await screen.findByText(cause.label)).toBeTruthy();
  expect(screen.getByText(/some checks are unavailable/i)).toBeTruthy();
  expect(screen.queryByText(/no open checks/i)).toBeNull();
  expect(calls).toHaveLength(2);
});

it("restarts a summary when the source cursor expires", async () => {
  harness = createBrowserTestHarness();
  let first = 0;
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation !== "workQueue.causes")
      throw new Error("Unexpected operation");
    if (input && typeof input === "object" && "cursor" in input && input.cursor)
      throw new Error("Invalid Work summary cursor");
    first++;
    return {
      ok: true,
      data: {
        coverage: {},
        items: [],
        causes: first === 1 ? [] : [cause],
        nextCursor: first === 1 ? "expired" : null,
      },
    };
  });
  render(<WorkChecks />, { wrapper: harness.wrapper });
  fireEvent.click(screen.getByRole("button", { name: /show open checks/i }));
  fireEvent.click(await screen.findByRole("button", { name: /try again/i }));
  expect(await screen.findByText(cause.label)).toBeVisible();
  expect(first).toBe(2);
});

it("distinguishes same-name groups with identical counts before opening them", async () => {
  renderCheck(
    [
      cause,
      { ...cause, key: "synthetic///agent_work", workClass: "agent_work" },
      { ...cause, key: "synthetic///member_hold", workClass: "member_hold" },
    ],
    [],
  );
  for (const status of ["Waiting", "Unresolved", "Needs you"]) {
    expect(
      await screen.findByRole("button", {
        name: new RegExp("Order receipt check.*" + status + ".*1", "i"),
      }),
    ).toBeVisible();
  }
});
