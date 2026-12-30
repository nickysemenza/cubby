import type { CalendarTimelineOut } from "@cubby/schemas/calendar";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { calendarSchedulePackedRows } from "./calendar-schedule";

describe("calendarSchedulePackedRows", () => {
  it("groups projects and beds by stable IDs without collapsing same-name or unassigned groups", () => {
    const projectA = testShortcode("project", "proj-a");
    const projectB = testShortcode("project", "proj-b");
    const literalNoProject = testShortcode("project", "proj-literal-none");
    const bedA = testShortcode("location", "bed-a");
    const bedB = testShortcode("location", "bed-b");
    const literalNoBed = testShortcode("location", "bed-literal-none");

    const data: CalendarTimelineOut = {
      tasks: [
        {
          id: testShortcode("task", "t1"),
          name: "First remodel task",
          due: { start: "2026-06-05", end: null },
          status: "done",
          projectId: projectA,
          projectName: "Kitchen",
        },
        {
          id: testShortcode("task", "t2"),
          name: "Second remodel task",
          due: { start: "2026-06-02", end: null },
          status: "in_progress",
          projectId: projectB,
          projectName: "Kitchen",
        },
        {
          id: testShortcode("task", "t3"),
          name: "Task in literal No project",
          due: { start: "2026-06-12", end: null },
          status: "not_started",
          projectId: literalNoProject,
          projectName: "No project",
        },
        {
          id: testShortcode("task", "t4"),
          name: "Unassigned task",
          due: { start: "2026-06-14", end: null },
          status: "not_started",
          projectId: null,
          projectName: null,
        },
        {
          id: testShortcode("task", "t5"),
          name: "Undated task",
          due: null,
          status: "not_started",
          projectId: projectA,
          projectName: "Kitchen",
        },
      ],
      plantings: [
        {
          id: testShortcode("planting", "p1"),
          displayName: "Synthetic basil",
          finished: false,
          locationId: bedA,
          locationName: "South Bed",
          plannedWindow: null,
          season: { start: "2026-06-01", end: null },
          plannedTransplantOn: null,
          transplantedOn: null,
        },
        {
          id: testShortcode("planting", "p2"),
          displayName: "Synthetic thyme",
          finished: false,
          locationId: bedB,
          locationName: "South Bed",
          plannedWindow: null,
          season: { start: "2026-06-03", end: null },
          plannedTransplantOn: null,
          transplantedOn: null,
        },
        {
          id: testShortcode("planting", "p3"),
          displayName: "Synthetic sage",
          finished: false,
          locationId: literalNoBed,
          locationName: "No bed",
          plannedWindow: null,
          season: { start: "2026-06-04", end: null },
          plannedTransplantOn: null,
          transplantedOn: null,
        },
        {
          id: testShortcode("planting", "p4"),
          displayName: "Synthetic mint",
          finished: false,
          locationId: null,
          locationName: null,
          plannedWindow: null,
          season: { start: "2026-06-06", end: null },
          plannedTransplantOn: null,
          transplantedOn: null,
        },
        {
          id: testShortcode("planting", "p5"),
          displayName: "Undated planting",
          finished: false,
          locationId: null,
          locationName: null,
          plannedWindow: "Spring",
          season: null,
          plannedTransplantOn: null,
          transplantedOn: null,
        },
      ],
    };

    const rows = calendarSchedulePackedRows(data, "2026-06-30", "2026-06-10");
    const groups = rows
      .filter((row) => row.group)
      .map(({ id, name, meta }) => ({ id, name, meta }));

    const expectedKitchenOrder = [projectA, projectB].sort((a, b) =>
      a.localeCompare(b),
    );
    const expectedBedOrder = [bedA, bedB].sort((a, b) => a.localeCompare(b));

    expect(groups).toEqual([
      {
        id: `group:project:${expectedKitchenOrder[0]}`,
        name: "Kitchen",
        meta:
          expectedKitchenOrder[0] === projectA
            ? "1 of 1 done"
            : "0 of 1 done · 1 overdue",
      },
      {
        id: `group:project:${expectedKitchenOrder[1]}`,
        name: "Kitchen",
        meta:
          expectedKitchenOrder[1] === projectA
            ? "1 of 1 done"
            : "0 of 1 done · 1 overdue",
      },
      {
        id: `group:project:${literalNoProject}`,
        name: "No project",
        meta: "0 of 1 done",
      },
      {
        id: "group:project:unassigned",
        name: "No project",
        meta: "0 of 1 done",
      },
      {
        id: `group:bed:${literalNoBed}`,
        name: "No bed",
        meta: "1 planting",
      },
      {
        id: "group:bed:unassigned",
        name: "No bed",
        meta: "1 planting",
      },
      {
        id: `group:bed:${expectedBedOrder[0]}`,
        name: "South Bed",
        meta: "1 planting",
      },
      {
        id: `group:bed:${expectedBedOrder[1]}`,
        name: "South Bed",
        meta: "1 planting",
      },
      {
        id: "group:undated",
        name: "No date",
        meta: "2 records",
      },
    ]);

    // Every group header ID is unique even when display labels match.
    expect(new Set(groups.map((group) => group.id)).size).toBe(groups.length);
  });
});
