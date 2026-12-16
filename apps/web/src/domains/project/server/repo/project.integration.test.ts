import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { projectEstimateCoverage } from "~/domains/project/server/repo/budget";
import {
  readProjectById,
  updateProject,
} from "~/domains/project/server/repo/crud";
import { projectScaffold } from "~/domains/project/server/repo/lookup";
import { projectPortfolioAnalytics } from "~/domains/project/server/repo/portfolio-analytics";
import { projectBudgetReport } from "~/domains/project/server/repo/report-project";
import { loadProjectSubtreeRollups } from "~/domains/project/server/repo/subtree";
import { updateTask } from "~/domains/task/server/repo/crud";
import { drainStoredDerived } from "~/server/testing/background-queue";

describe("project repository", () => {
  const ctx = withTestDb();

  it("rolls up spend (including future expenses) and task counts", async () => {
    const { output: project, entityId: projectEntityId } =
      await createRepoEntity(ctx, "project", { name: "test project rollup" });

    await createRepoEntity(ctx, "expense", {
      date: "2024-01-15",
      trade: "other",
      costType: "materials",
      name: "test expense made",
      projectId: project.id,
      cost: 100,
      future: false,
    });
    await createRepoEntity(ctx, "expense", {
      date: "2024-01-15",
      trade: "other",
      costType: "materials",
      name: "test expense future",
      projectId: project.id,
      cost: 50,
      future: true,
    });

    const { output: doneTask } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "test task done",
      projectId: project.id,
      status: "not_started",
    });
    await updateTask(ctx.db, doneTask.id, { status: "done" }, ctx.actor);
    await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "test task two",
      projectId: project.id,
    });
    await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "test task three",
      projectId: project.id,
    });

    // Missing background work must not masquerade as an empty Project.
    const missing = await readProjectById(ctx.db, projectEntityId);
    expect(missing.rollup).toBeNull();
    expect(missing.spent).toBeNull();
    expect(missing.taskProgress).toBeNull();
    expect(missing.dateWindow).toBeNull();
    await drainStoredDerived(ctx.db);
    const result = await readProjectById(ctx.db, projectEntityId);
    expect(result.rollup).toEqual({
      spent: 150,
      actualSpent: 100,
      committedSpent: 50,
      credits: 0,
      expenseCount: 2,
      taskCount: 3,
      doneTaskCount: 1,
      subtree: {
        spent: 150,
        actualSpent: 100,
        committedSpent: 50,
        credits: 0,
        expenseCount: 2,
        taskCount: 3,
        doneTaskCount: 1,
        projectCount: 0,
        costEstimate: null,
      },
    });
    const listed = await projectScaffold.read(ctx.db, {
      filters: {},
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 500 },
    });
    expect(listed.data.find((row) => row.id === project.id)?.rollup).toEqual(
      result.rollup,
    );
  });
});

describe("project repository — sub-projects (parentProjectId)", () => {
  const ctx = withTestDb();

  it("counts an inclusive budget once and discloses branches without an estimate", async () => {
    const overview = await createRepoEntity(ctx, "project", {
      name: "Synthetic overview",
    });
    const budget = await createRepoEntity(ctx, "project", {
      name: "Synthetic budget",
      parentProjectId: overview.output.id,
      costEstimate: 500.01,
    });
    await createRepoEntity(ctx, "project", {
      name: "Synthetic portion",
      parentProjectId: budget.output.id,
      costEstimate: 100.25,
    });
    const tree = await loadProjectSubtreeRollups(ctx.db);
    expect(tree.subtreeRollups.get(budget.entityId)?.costEstimate).toBe(500.01);
    expect(projectEstimateCoverage(tree, overview.entityId)).toEqual({
      estimate: 500.01,
      estimateUpper: null,
      projectsCovered: 2,
      projectsInScope: 3,
    });

    const report = await projectBudgetReport(
      {
        code: budget.output.id,
        id: budget.entityId,
        tree,
        projectIds: [budget.entityId],
      },
      {
        actual: 50,
        credits: 10.02,
        committed: 0,
        net: 39.98,
        count: 3,
        actualCount: 3,
        plannedCount: 0,
        unpricedCount: 1,
      },
    );
    expect(report).toContainEqual(
      expect.objectContaining({
        kind: "stats",
        figures: expect.arrayContaining([
          expect.objectContaining({ label: "Actual", value: 50 }),
          expect.objectContaining({ label: "Credits", value: -10.02 }),
          expect.objectContaining({ label: "Remaining", value: null }),
        ]),
      }),
    );
    expect(report).toContainEqual(
      expect.objectContaining({
        kind: "note",
        text: expect.stringContaining("1 expense has no recorded cost"),
      }),
    );
  });

  it("adds an extra sub-project, carries the upper estimate and refuses an inverted range", async () => {
    const parent = await createRepoEntity(ctx, "project", {
      name: "Synthetic parent",
      costEstimate: 1000,
      costEstimateUpper: 1300,
    });
    const child = await createRepoEntity(ctx, "project", {
      name: "Synthetic child",
      parentProjectId: parent.output.id,
      costEstimate: 200,
    });
    for (const projectId of [parent.output.id, child.output.id])
      await createRepoEntity(ctx, "expense", {
        date: "2026-01-15",
        trade: "other",
        costType: "materials",
        name: "synthetic share",
        projectId,
        cost: 50.1,
      });
    const parentRow = async () =>
      (await projectPortfolioAnalytics(ctx.db, {})).costVsEstimate.find(
        (row) => row.projectId === parent.output.id,
      );
    expect(await parentRow()).toMatchObject({
      estimate: 1000,
      estimateUpper: 1300,
      budgetBalance: 899.8,
    });

    await updateProject(
      ctx.db,
      child.output.id,
      { estimateMode: "extra" },
      ctx.actor,
    );
    expect(await parentRow()).toMatchObject({
      estimate: 1200,
      estimateUpper: 1500,
      budgetBalance: 1099.8,
      unpricedExpenseCount: 0,
    });

    await expect(
      updateProject(
        ctx.db,
        parent.output.id,
        { costEstimateUpper: 999 },
        ctx.actor,
      ),
    ).rejects.toThrow(/at least the cost estimate/u);
    // A client that predates the range can still move the estimate.
    const { output: raised } = await updateProject(
      ctx.db,
      parent.output.id,
      { costEstimate: 1400 },
      ctx.actor,
    );
    expect(raised).toMatchObject({
      costEstimate: 1400,
      costEstimateUpper: null,
    });
  });

  it("rejects a cycle (A -> B -> C; making A a child of C) with PROJECT_CYCLE", async () => {
    const { output: a, entityId: aEntityId } = await createRepoEntity(
      ctx,
      "project",
      { name: "cycle a" },
    );
    const { output: b } = await createRepoEntity(ctx, "project", {
      name: "cycle b",
      parentProjectId: a.id,
    });
    const { output: c } = await createRepoEntity(ctx, "project", {
      name: "cycle c",
      parentProjectId: b.id,
    });

    await expect(
      updateProject(ctx.db, a.id, { parentProjectId: c.id }, ctx.actor),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const aAfter = await readProjectById(ctx.db, aEntityId);
    expect(aAfter.parentProjectId).toBeNull();
  });
});
