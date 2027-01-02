import { testShortcode } from "@cubby/schemas/testing";
import { workLedgerRow } from "@cubby/schemas/work-ledger";
import { WORK_PRIORITY_BOOST_REASON } from "@cubby/schemas/work-priority";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkPriorityControls } from "./work-ledger-controls";

const id = testShortcode("product", "work-priority-controls");
const check = "product_image";
const row = workLedgerRow.parse({
  key: `${id}:${check}`,
  entity: "product",
  id,
  name: "Synthetic lamp",
  family: "research",
  executor: "agent",
  reason: "The catalogue has no verified image.",
  reasonKeys: [check],
  owners: [],
  shared: true,
  gaps: [],
  dataQuality: {
    status: "needs_data",
    score: 80,
    passed: 4,
    missing: 1,
    exempt: 1,
    gaps: [],
  },
  amount: null,
  date: null,
  link: { kind: "record" },
  actions: [],
  displayImages: [],
  check,
  priority: null,
  rankReason: "Open quality check",
  resource: "Agent",
  scoreAfter: null,
});

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
});

it("moves up and undoes in one click each, with the returned revision", async () => {
  harness = createBrowserTestHarness();
  const priority = {
    mode: "boost",
    reason: WORK_PRIORITY_BOOST_REASON,
    revision: "new-revision",
  };
  const dispatch = vi
    .fn<Parameters<typeof overrideOperationDispatch>[0]>()
    .mockResolvedValueOnce({ ok: true, data: { priority } })
    .mockResolvedValueOnce({ ok: true, data: { priority: null } });
  restore = overrideOperationDispatch(dispatch);
  const onRetain = vi.fn();
  const onPriorityChange = vi.fn();
  render(
    <WorkPriorityControls
      row={row}
      allowNew
      onRetain={onRetain}
      onPriorityChange={onPriorityChange}
    />,
    { wrapper: harness.wrapper },
  );

  const moveUp = screen.getByRole("button", { name: "Move up" });
  moveUp.focus();
  fireEvent.click(moveUp);
  const undo = await screen.findByRole("button", { name: "Undo move up" });
  expect(undo).toHaveFocus();
  expect(screen.queryByRole("textbox", { name: "Reason" })).toBeNull();
  expect(onPriorityChange).toHaveBeenNthCalledWith(
    1,
    { id, check },
    { priority },
  );

  await waitFor(() =>
    expect(undo).not.toHaveAttribute("aria-disabled", "true"),
  );
  fireEvent.click(undo);
  await screen.findByRole("button", { name: "Move up" });
  expect(onRetain).toHaveBeenCalledTimes(2);
  expect(
    dispatch.mock.calls.map(([operation, input]) => [operation, input]),
  ).toEqual([
    ["workQueue.priority", { id, check, intent: "boost", revision: null }],
    [
      "workQueue.priority",
      { id, check, intent: "undo", revision: priority.revision },
    ],
  ]);
  expect(onPriorityChange).toHaveBeenNthCalledWith(
    2,
    { id, check },
    { priority: null },
  );
});

it("renders a historical reason restored by Undo", async () => {
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async () => ({
    ok: true,
    data: {
      priority: {
        mode: "boost",
        reason: "Need a cover photo",
        revision: "restored",
      },
    },
  }));
  render(
    <WorkPriorityControls
      row={{
        ...row,
        priority: {
          mode: "boost",
          reason: "Newest reason",
          revision: "latest",
        },
      }}
      allowNew={false}
      onRetain={() => {}}
    />,
    { wrapper: harness.wrapper },
  );
  expect(screen.getByText("Newest reason")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Undo move up" }));
  expect(await screen.findByText("Need a cover photo")).toBeVisible();
});
