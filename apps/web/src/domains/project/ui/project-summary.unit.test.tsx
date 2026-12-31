import { projectReportOut } from "@cubby/schemas/project-report";
import { testShortcode } from "@cubby/schemas/testing";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { sectionPlace } from "~/entity/entity-detail/section-place.fixtures";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { ProjectAnalyticsSlot, ProjectReportSlot } from "./project-summary";

installFeatures();
await ensureAllEntityWebPlugins();

const projectDetail = getEntityDetailOutputSchema("project");
const PROJECT_ID = testShortcode("project", "analytics-errors");

const fail = (message: string) => ({
  ok: false as const,
  error: { code: "INTERNAL_ERROR" as const, message },
});

function retryFor(title: string) {
  const status = screen
    .getByText(`Couldn't load ${title}.`)
    .closest<HTMLElement>('[role="status"]')!;
  return within(status).getByRole("button", { name: "Retry" });
}

const EMPTY_REPORT = mock(projectReportOut, {
  seed: 1,
  overrides: {
    months: [],
    monthly: [],
    trades: [],
    outline: null,
    estimate: null,
    unreadable: [],
    comparison: null,
  },
});

describe("ProjectAnalyticsSlot and ProjectReportSlot failure and loading states", () => {
  let harness: ReturnType<typeof createEditorBrowserTestHarness>;
  let restore: (() => void) | null = null;

  beforeEach(() => {
    harness = createEditorBrowserTestHarness();
  });

  afterEach(() => {
    restore?.();
    restore = null;
    harness.dispose();
  });

  it("moves focus to the chapter selected in report contents", async () => {
    restore = overrideOperationDispatch(async (operation) =>
      operation === "project.projectReport"
        ? ({ ok: true, data: EMPTY_REPORT } as never)
        : fail("Not under test"),
    );
    render(
      <ProjectReportSlot
        record={mock(projectDetail, {
          seed: 2,
          overrides: { id: PROJECT_ID, name: "Synthetic greenhouse" },
        })}
        place={sectionPlace()}
      />,
      { wrapper: harness.wrapper },
    );
    const contents = await screen.findByLabelText("Report contents");
    const chapter = screen.getByRole("region", {
      name: "Add phases and an estimate",
    });
    const button = within(contents).getByText("Add phases and an estimate");
    button.focus();
    fireEvent.click(button);
    expect(chapter).toHaveFocus();
  });

  it("keeps a loaded budget when only the schedule fails", async () => {
    const reads: string[] = [];
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "expense.analytics") {
        const totals = {
          actual: 125,
          committed: 0,
          credits: 0,
          net: 125,
          count: 1,
        };
        return {
          ok: true,
          data: {
            summary: {
              ...totals,
              actualCount: 1,
              plannedCount: 0,
              unpricedCount: 0,
            },
            byCostType: [{ ...totals, costType: "materials" }],
            byTrade: [],
            tradeCostMatrix: [],
            monthly: [],
            cumulative: [],
            byProject: [],
            byVendor: [],
          },
        } as never;
      }
      if (operation !== "entityReport.get") return fail("Not under test");
      const { slot } = input as { slot: string };
      reads.push(slot);
      if (slot === "project.schedule") return fail("Schedule query failed");
      return {
        ok: true,
        data: { blocks: [{ kind: "note", text: "Synthetic budget note" }] },
      } as never;
    });
    render(
      <ProjectAnalyticsSlot
        record={mock(projectDetail, {
          seed: 1,
          overrides: { id: PROJECT_ID, name: "Synthetic shed" },
        })}
        place={sectionPlace()}
      />,
      { wrapper: harness.wrapper },
    );
    await screen.findByText("Couldn't load project schedule.");
    const breakdown = within(
      screen.getByRole("region", { name: "Budget breakdown" }),
    );
    expect(breakdown.getByText("By cost type")).toBeVisible();
    expect(breakdown.queryByText("By phase")).toBeNull();
    expect(await breakdown.findAllByText("Materials")).not.toHaveLength(0);
    expect(screen.getByText("Synthetic budget note")).toBeVisible();
    expect(screen.queryByText("Couldn't load project budget.")).toBeNull();

    const before = reads.length;
    fireEvent.click(retryFor("project schedule"));
    await waitFor(() =>
      expect(reads.slice(before)).toEqual(["project.schedule"]),
    );
  });
});
