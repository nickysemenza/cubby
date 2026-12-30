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

  it("shows skeletons while analytics and contribution load, then QueryError with retry on failure", async () => {
    const record = mock(projectDetail, {
      seed: 1,
      overrides: { id: PROJECT_ID, name: "Synthetic shed" },
    });
    let releaseAnalytics!: () => void;
    let releaseContribution!: () => void;
    const analyticsGate = new Promise<void>((resolve) => {
      releaseAnalytics = resolve;
    });
    const contributionGate = new Promise<void>((resolve) => {
      releaseContribution = resolve;
    });
    const attempts: Record<string, number> = {};

    restore = overrideOperationDispatch(async (operation, input) => {
      const key =
        operation === "entityReport.get"
          ? (input as { slot: string }).slot
          : operation;
      attempts[key] = (attempts[key] ?? 0) + 1;
      if (operation === "entityReport.get") {
        return fail("Budget query failed");
      }
      if (operation === "expense.analytics") {
        await analyticsGate;
        return fail("Analytics query failed");
      }
      if (operation === "householdContribution.project") {
        await contributionGate;
        return fail("Contribution query failed");
      }
      return fail("Unexpected operation");
    });

    render(<ProjectAnalyticsSlot record={record} place={sectionPlace()} />, {
      wrapper: harness.wrapper,
    });

    expect(
      await screen.findByText("Couldn't load project budget."),
    ).toBeVisible();
    expect(screen.getByLabelText("Loading expense timeline")).toBeVisible();
    expect(
      screen.getByLabelText("Loading household contributions"),
    ).toBeVisible();

    releaseAnalytics();
    releaseContribution();

    expect(
      await screen.findByText("Couldn't load expense timeline."),
    ).toBeVisible();
    expect(
      await screen.findByText("Couldn't load household contributions."),
    ).toBeVisible();

    const beforeBudget = attempts["project.budget"] ?? 0;
    const beforeSchedule = attempts["project.schedule"];
    fireEvent.click(retryFor("project budget"));
    await waitFor(() =>
      expect(attempts["project.budget"]).toBe(beforeBudget + 1),
    );
    expect(attempts["project.schedule"]).toBe(beforeSchedule);
  });

  it("shows QueryError with retry when reports, paid vendors or funding fail in ProjectReportSlot", async () => {
    const record = mock(projectDetail, {
      seed: 2,
      overrides: { id: PROJECT_ID, name: "Synthetic greenhouse", notes: null },
    });

    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "project.projectReport") {
        return { ok: true, data: EMPTY_REPORT } as never;
      }
      if (operation === "image.projectSummaries") {
        return { ok: true, data: {} } as never;
      }
      if (operation === "entityReport.get") {
        return fail("Budget report failed");
      }
      if (operation === "expense.analytics") {
        return fail("Paid spend failed");
      }
      if (operation === "householdContribution.project") {
        return fail("Funding failed");
      }
      return fail("Unexpected operation");
    });

    render(<ProjectReportSlot record={record} place={sectionPlace()} />, {
      wrapper: harness.wrapper,
    });

    for (const title of [
      "project budget",
      "project schedule",
      "vendor spend",
      "household funding",
    ]) {
      await screen.findByText(`Couldn't load ${title}.`);
      expect(retryFor(title)).toBeVisible();
    }
  });

  it("reports failed photo summaries and retries that read", async () => {
    let photoAttempts = 0;
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "project.projectReport") {
        return { ok: true, data: EMPTY_REPORT } as never;
      }
      if (operation === "image.projectSummaries") {
        photoAttempts += 1;
        return photoAttempts === 1
          ? fail("Synthetic photo service unavailable")
          : ({ ok: true, data: {} } as never);
      }
      return fail("Not under test");
    });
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
    const failure = await screen.findByText("Couldn't load project photos.");
    fireEvent.click(retryFor("project photos"));
    await waitFor(() => expect(photoAttempts).toBe(2));
    await waitFor(() => expect(failure).not.toBeInTheDocument());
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
