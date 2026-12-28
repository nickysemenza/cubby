import { projectReportOut } from "@cubby/schemas/project-report";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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

    restore = overrideOperationDispatch(async (operation) => {
      attempts[operation] = (attempts[operation] ?? 0) + 1;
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

    const retries = screen.getAllByRole("button", { name: "Retry" });
    expect(retries.length).toBeGreaterThanOrEqual(3);
    const beforeReports = attempts["entityReport.get"] ?? 0;
    fireEvent.click(retries[0]!);
    await waitFor(() =>
      expect(attempts["entityReport.get"]).toBeGreaterThan(beforeReports),
    );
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

    // Two reads failed, so each says what it left out and retries itself.
    expect(
      await screen.findByText("Couldn't load project budget."),
    ).toBeVisible();
    expect(screen.getByText("Couldn't load project schedule.")).toBeVisible();
    expect(
      await screen.findByText("Couldn't load vendor spend."),
    ).toBeVisible();
    expect(
      await screen.findByText("Couldn't load household funding."),
    ).toBeVisible();
    expect(
      screen.getAllByRole("button", { name: "Retry" }).length,
    ).toBeGreaterThanOrEqual(3);
  });

  it("keeps a loaded budget when only the schedule fails", async () => {
    const reads: string[] = [];
    restore = overrideOperationDispatch(async (operation, input) => {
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
    const failure = await screen.findByText("Couldn't load project schedule.");
    expect(screen.getByText("Synthetic budget note")).toBeVisible();
    expect(screen.queryByText("Couldn't load project budget.")).toBeNull();

    const before = reads.length;
    const retry = screen
      .getAllByRole("button", { name: "Retry" })
      .find(
        (button) =>
          failure.compareDocumentPosition(button) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      );
    fireEvent.click(retry!);
    await waitFor(() =>
      expect(reads.slice(before)).toEqual(["project.schedule"]),
    );
  });
});
