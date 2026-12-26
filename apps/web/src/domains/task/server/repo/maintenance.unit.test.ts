import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { resolveMaintenanceScope } from "~/domains/task/maintenance-scope";
import {
  resolveCreatedCompletedOn,
  resolveUpdatedCompletedOn,
} from "~/domains/task/server/repo/crud";
import { maintenanceHistory } from "~/domains/task/server/repo/maintenance";

describe("maintenance scope and membership", () => {
  it("preserves legacy name-based default until live membership coverage is confirmed", () => {
    expect(resolveMaintenanceScope({})).toEqual({
      mode: "name-search",
      projectSearch: "maintenance",
      taskFilters: { maintenanceProjectSearch: "maintenance" },
    });
  });

  it("uses explicit projectId selection without injecting name-based matching so renamed projects keep history", () => {
    const projectId = testShortcode("project", "renamed-upkeep");
    expect(resolveMaintenanceScope({ projectId: [projectId] })).toEqual({
      mode: "explicit-projects",
      explicitProjectIds: [projectId],
      taskFilters: { projectId: [projectId] },
    });
  });
});

describe("task completion date and reopening", () => {
  it("uses explicit completion dates on create and auto-stamps today only when omitted", () => {
    expect(resolveCreatedCompletedOn("done", "2026-03-10", "2026-04-01")).toBe(
      "2026-03-10",
    );
    expect(resolveCreatedCompletedOn("done", null, "2026-04-01")).toBeNull();
    expect(resolveCreatedCompletedOn("done", undefined, "2026-04-01")).toBe(
      "2026-04-01",
    );
    expect(
      resolveCreatedCompletedOn("not_started", undefined, "2026-04-01"),
    ).toBeUndefined();
  });

  it("never retains a stale earlier date when completing a reopened task", () => {
    // Reopening without clearing preserves the prior completion date on the task row.
    expect(
      resolveUpdatedCompletedOn(
        "not_started",
        undefined,
        { status: "done", completedOn: "2026-01-15" },
        "2026-04-20",
      ),
    ).toBeUndefined();

    // Re-completing without an explicit date stamps today, not the stale January date.
    expect(
      resolveUpdatedCompletedOn(
        "done",
        undefined,
        { status: "not_started", completedOn: "2026-01-15" },
        "2026-04-20",
      ),
    ).toBe("2026-04-20");

    // Passing a selected date stores that exact date.
    expect(
      resolveUpdatedCompletedOn(
        "done",
        "2026-04-18",
        { status: "not_started", completedOn: "2026-01-15" },
        "2026-04-20",
      ),
    ).toBe("2026-04-18");

    // Passing null explicitly records an undated completion or clears on reopen.
    expect(
      resolveUpdatedCompletedOn(
        "done",
        null,
        { status: "not_started", completedOn: "2026-01-15" },
        "2026-04-20",
      ),
    ).toBeNull();
    expect(
      resolveUpdatedCompletedOn(
        "not_started",
        null,
        { status: "done", completedOn: "2026-01-15" },
        "2026-04-20",
      ),
    ).toBeNull();
  });
});

describe("maintenanceHistory cadence calculation", () => {
  it("counts only done tasks with explicit completedOn dates, includes chores with no product, excludes reopened tasks, and tracks undated completions separately", () => {
    const product = testShortcode("product", "filter");
    const groups = maintenanceHistory([
      // Recurring chore with no product: two separate done entries -> 90-day interval.
      {
        id: testShortcode("task", "gutters-1"),
        name: "Clean gutters",
        status: "done",
        completedOn: "2026-01-01",
        subjectProductId: null,
        subjectProductName: null,
      },
      {
        id: testShortcode("task", "gutters-2"),
        name: "Clean gutters",
        status: "done",
        completedOn: "2026-04-01",
        subjectProductId: null,
        subjectProductName: null,
      },
      // Reopened task with a prior completedOn must not count as a completed occurrence.
      {
        id: testShortcode("task", "gutters-reopened"),
        name: "Clean gutters",
        status: "not_started",
        completedOn: "2026-02-15",
        subjectProductId: null,
        subjectProductName: null,
      },
      // Undated done completion is tracked separately and excluded from cadence.
      {
        id: testShortcode("task", "gutters-undated"),
        name: "Clean gutters",
        status: "done",
        completedOn: null,
        subjectProductId: null,
        subjectProductName: null,
      },
      // Product-linked chore stays distinct from non-product chores.
      {
        id: testShortcode("task", "filter-1"),
        name: "Replace HVAC filter",
        status: "done",
        completedOn: "2026-03-01",
        subjectProductId: product,
        subjectProductName: "Example filter",
      },
    ]);

    expect(groups).toEqual([
      {
        name: "Clean gutters",
        subjectProductId: null,
        subjectProductName: null,
        taskIds: [
          testShortcode("task", "gutters-1"),
          testShortcode("task", "gutters-2"),
          testShortcode("task", "gutters-undated"),
        ],
        completedDates: ["2026-01-01", "2026-04-01"],
        undatedCompletions: 1,
        medianIntervalDays: 90,
      },
      {
        name: "Replace HVAC filter",
        subjectProductId: product,
        subjectProductName: "Example filter",
        taskIds: [testShortcode("task", "filter-1")],
        completedDates: ["2026-03-01"],
        undatedCompletions: 0,
        medianIntervalDays: null,
      },
    ]);
  });
});
