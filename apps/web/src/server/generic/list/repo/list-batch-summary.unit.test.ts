import { expect, it } from "vite-plus/test";

import { listBatchSummary } from "./list-batch-summary";

const summary = (value: string, states: Record<string, number>) =>
  listBatchSummary("run", "purpose", {
    parentId: null,
    value,
    count: Object.values(states).reduce((sum, count) => sum + count, 0),
    phases: {},
    states,
    latestActivity: null,
  });

it("words a batch by its kind and its members' states, most urgent first", () => {
  expect(
    summary("mail_import", { completed: 12, failed: 1, running: 3 }),
  ).toEqual({
    title: "16 Email imports",
    states: "1 failed, 3 running, 12 completed",
    leadState: "failed",
    failedCount: 1,
  });
});

it("counts a state the roster does not name as finished", () => {
  expect(
    summary("synthetic_kind", { a_new_state: 1, running: 1, paused: 0 }),
  ).toEqual({
    title: "2 Runs",
    states: "1 running, 1 a_new_state",
    leadState: "running",
    failedCount: 0,
  });
});
