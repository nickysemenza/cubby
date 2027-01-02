import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, like } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateTask } from "~/domains/task/server/repo/crud";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityIdentity,
  expense,
  productCategory,
  project as projectTable,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { listAuditLog } from "~/server/generic/audit-log/operations/audit-log.server";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { drainStoredDerived } from "~/server/testing/background-queue";

import { projectEstimateCoverage } from "./budget";
import { readProjectById, updateProject } from "./crud";
import { projectDashboardSummary } from "./dashboard-summary";
import { projectScaffold } from "./lookup";
import { projectPortfolioAnalytics } from "./portfolio-analytics";
import { projectBudgetReport } from "./report-project";
import { loadProjectDateWindows, loadProjectSubtreeRollups } from "./subtree";
import { listProductProjectUses } from "./tools";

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

  it("matches whole-tree rollups to the cent when scoped, including refunds, splits, deleted records and future expenses", async () => {
    const parent = await createRepoEntity(ctx, "project", {
      name: "Synthetic scoped parent",
    });
    const child = await createRepoEntity(ctx, "project", {
      name: "Synthetic scoped child",
      parentProjectId: parent.output.id,
    });
    const deletedChild = await createRepoEntity(ctx, "project", {
      name: "Synthetic deleted child",
      parentProjectId: parent.output.id,
    });
    const other = await createRepoEntity(ctx, "project", {
      name: "Synthetic other project",
    });
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic split vendor",
    });
    const splitPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-03-10",
    });

    // Split purchase across child (70%) and other (30%) with a $10.01 shared shipping adjustment.
    await createRepoEntity(ctx, "expense", {
      purchaseId: splitPurchase.output.id,
      projectId: child.output.id,
      date: "2026-03-10",
      trade: "other",
      costType: "materials",
      lineKind: "principal",
      name: "Synthetic split item child",
      cost: 70,
      future: false,
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: splitPurchase.output.id,
      projectId: other.output.id,
      date: "2026-03-10",
      trade: "other",
      costType: "materials",
      lineKind: "principal",
      name: "Synthetic split item other",
      cost: 30,
      future: false,
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: splitPurchase.output.id,
      date: "2026-03-10",
      trade: "other",
      costType: "materials",
      lineKind: "shipping",
      name: "Synthetic shared shipping",
      cost: 10.01,
      future: false,
    });

    // Refund (negative actual), future expense, unpriced expense, and a soft-deleted expense.
    await createRepoEntity(ctx, "expense", {
      projectId: parent.output.id,
      date: "2026-03-12",
      trade: "other",
      costType: "materials",
      name: "Synthetic refund line",
      cost: -15.25,
      future: false,
    });
    await createRepoEntity(ctx, "expense", {
      projectId: parent.output.id,
      date: "2026-06-01",
      trade: "other",
      costType: "materials",
      name: "Synthetic future line",
      cost: 42.5,
      future: true,
    });
    const unpriced = await createRepoEntity(ctx, "expense", {
      projectId: child.output.id,
      date: "2026-03-15",
      trade: "other",
      costType: "materials",
      name: "Synthetic unpriced line",
      cost: 1,
      future: false,
    });
    await getDb(ctx.db)
      .update(expense)
      .set({ cost: null })
      .where(eq(expense.id, unpriced.entityId));

    const deletedExpense = await createRepoEntity(ctx, "expense", {
      projectId: parent.output.id,
      date: "2026-01-01",
      trade: "other",
      costType: "materials",
      name: "Synthetic deleted line",
      cost: 999.99,
      future: false,
    });
    await createRepoEntity(ctx, "expense", {
      projectId: deletedChild.output.id,
      date: "2026-02-01",
      trade: "other",
      costType: "materials",
      name: "Synthetic expense on deleted child",
      cost: 500,
      future: false,
    });
    const deletedAt = new Date();
    await getDb(ctx.db)
      .update(expense)
      .set({ deletedAt, cost: moneyToMinor(999.99) })
      .where(eq(expense.id, deletedExpense.entityId));
    await getDb(ctx.db)
      .update(entityIdentity)
      .set({ deletedAt })
      .where(eq(entityIdentity.id, deletedExpense.entityId));
    await getDb(ctx.db)
      .update(projectTable)
      .set({ deletedAt })
      .where(eq(projectTable.id, deletedChild.entityId));
    await getDb(ctx.db)
      .update(entityIdentity)
      .set({ deletedAt })
      .where(eq(entityIdentity.id, deletedChild.entityId));

    // Check parity both before draining ExpenseShare (live fallback) and after draining (stored shares).
    for (const stage of ["live", "stored"] as const) {
      if (stage === "stored") await drainStoredDerived(ctx.db);

      const whole = await loadProjectSubtreeRollups(ctx.db);
      const scoped = await loadProjectSubtreeRollups(ctx.db, [parent.entityId]);

      for (const id of [parent.entityId, child.entityId]) {
        expect(scoped.ownRollups.get(id)).toEqual(whole.ownRollups.get(id));
        expect(scoped.subtreeRollups.get(id)).toEqual(
          whole.subtreeRollups.get(id),
        );
        expect(scoped.dateWindows.get(id)).toEqual(whole.dateWindows.get(id));
        expect(scoped.ownContentDates.get(id)).toEqual(
          whole.ownContentDates.get(id),
        );
        expect(scoped.unpricedExpenseIds.get(id)).toEqual(
          whole.unpricedExpenseIds.get(id),
        );
      }

      const wholeDates = await loadProjectDateWindows(ctx.db);
      const scopedDates = await loadProjectDateWindows(ctx.db, undefined, [
        parent.entityId,
      ]);
      expect(scopedDates.dateWindows.get(parent.entityId)).toEqual(
        wholeDates.dateWindows.get(parent.entityId),
      );
      expect(scopedDates.dateWindows.get(child.entityId)).toEqual(
        wholeDates.dateWindows.get(child.entityId),
      );

      // Verify exact cent arithmetic: child gets 70.00 + 7.01 = 77.01 actual;
      // parent gets -15.25 credit + 42.50 committed = +27.25 net; subtree = 104.26.
      expect(scoped.ownRollups.get(child.entityId)).toMatchObject({
        actualSpent: 77.01,
        committedSpent: 0,
        credits: 0,
        spent: 77.01,
      });
      expect(scoped.subtreeRollups.get(parent.entityId)).toMatchObject({
        actualSpent: 77.01,
        committedSpent: 42.5,
        credits: 15.25,
        spent: 104.26,
      });
    }
  });
});

describe("project repository — ordinary writes", () => {
  const ctx = withTestDb();
  const history = async (id: string) =>
    (
      await listAuditLog(ctx.db, {
        entityKind: "project",
        entityId: id,
        action: "update",
        limit: 10,
      })
    ).entries.map(({ changes }) => changes);

  it("reads blocker history recorded as internal ids and as shortcodes alike", async () => {
    const project = await createRepoEntity(ctx, "project", {
      name: "Synthetic blocked",
    });
    const first = await createRepoEntity(ctx, "project", {
      name: "Synthetic blocker one",
    });
    const second = await createRepoEntity(ctx, "project", {
      name: "Synthetic blocker two",
    });
    // The writer this replaced recorded internal ids.
    await logAuditEntry(ctx.db, ctx.actor, {
      entityKind: "project",
      entityId: project.entityId,
      action: "update",
      changes: {
        blockedByIds: { from: [second.entityId], to: [first.entityId] },
      },
    });
    const block = (blockedByIds: (typeof first.output.id)[]) =>
      updateProject(ctx.db, project.output.id, { blockedByIds }, ctx.actor);
    await block([first.output.id]);
    // The same set again is not a change.
    await block([first.output.id]);

    expect(await history(project.output.id)).toEqual([
      { blockedByIds: { from: [], to: [first.output.id] } },
      { blockedByIds: { from: [second.output.id], to: [first.output.id] } },
    ]);
  });

  it("keeps both of two blocker edits made at once in history", async () => {
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic contested",
    });
    const { output: first } = await createRepoEntity(ctx, "project", {
      name: "Synthetic contested blocker one",
    });
    const { output: second } = await createRepoEntity(ctx, "project", {
      name: "Synthetic contested blocker two",
    });
    const block = (
      db: Parameters<typeof updateProject>[0],
      id: typeof first.id,
    ) => updateProject(db, project.id, { blockedByIds: [id] }, ctx.actor);
    await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          await block(tx, first.id);
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () => block(ctx.db, second.id),
    });

    expect(await history(project.id)).toEqual([
      { blockedByIds: { from: [first.id], to: [second.id] } },
      { blockedByIds: { from: [], to: [first.id] } },
    ]);
  });

  it("records dates and the Drive folder in history, and an emoji only as a decision", async () => {
    const { output, entityId } = await createRepoEntity(ctx, "project", {
      name: "Synthetic edits",
    });
    const url = "https://drive.google.com/drive/folders/synthetic-folder";
    const { output: saved } = await updateProject(
      ctx.db,
      output.id,
      {
        dates: { start: "2026-03-01", end: null },
        googleDriveFolderUrl: url,
        emoji: "🪚",
      },
      ctx.actor,
    );
    expect(saved).toMatchObject({ googleDriveFolderUrl: url, emoji: "🪚" });
    expect(await history(output.id)).toEqual([
      {
        dates: { from: null, to: { start: "2026-03-01", end: null } },
        googleDriveFolderUrl: { from: null, to: url },
      },
    ]);
    expect(
      await getDb(ctx.db)
        .select({ value: decision.value })
        .from(decision)
        .where(
          and(
            like(decision.subject, `%${entityId}`),
            eq(decision.slot, "emoji"),
          ),
        ),
    ).toEqual([{ value: "🪚" }]);
  });

  it("keeps inherited settings when a project leaves its parent", async () => {
    const member = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
    });
    const guest = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic guest",
      kind: "guest",
    });
    const parent = await createRepoEntity(ctx, "project", {
      name: "Synthetic house",
      assigneeId: member.output.id,
      locations: ["Synthetic site"],
      defaultTrade: "electrical",
    });
    const child = await createRepoEntity(ctx, "project", {
      name: "Synthetic room",
      parentProjectId: parent.output.id,
    });
    const inherited = {
      assigneeId: member.output.id,
      locations: ["Synthetic site"],
      defaultTrade: "electrical",
    };
    expect(child.output).toMatchObject({
      ...inherited,
      fieldResolutions: {
        assigneeId: { mode: "inherit" },
        locations: { mode: "inherit" },
        defaultTrade: { mode: "inherit" },
      },
    });
    const { output: detached } = await updateProject(
      ctx.db,
      child.output.id,
      { parentProjectId: null },
      ctx.actor,
    );
    expect(detached).toMatchObject({
      ...inherited,
      parentProjectId: null,
      fieldResolutions: {
        assigneeId: { mode: "explicit" },
        locations: { mode: "explicit" },
        defaultTrade: { mode: "explicit" },
      },
    });

    const { output: reset } = await updateProject(
      ctx.db,
      child.output.id,
      { assigneeMode: "inherit", locationsMode: "inherit" },
      ctx.actor,
    );
    expect(reset).toMatchObject({ assigneeId: null, locations: [] });
    await expect(
      updateProject(
        ctx.db,
        child.output.id,
        { assigneeId: guest.output.id },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
  });

  it("counts undated expenses in dashboardSummary.hiddenByDate when a date filter is active", async () => {
    const proj = await createRepoEntity(ctx, "project", {
      name: "Synthetic Undated Expense Project",
    });
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic unpriced undated expense",
      projectId: proj.output.id,
      date: null,
      cost: null,
      trade: "other",
      costType: "materials",
    });
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic dated expense",
      projectId: proj.output.id,
      date: "2026-06-01",
      cost: 25,
      trade: "other",
      costType: "materials",
    });

    const unfiltered = await projectDashboardSummary(ctx.db, {});
    expect(unfiltered.hiddenByDate.expenses).toBe(0);

    const filtered = await projectDashboardSummary(ctx.db, {
      dateFrom: "2026-01-01",
      dateTo: "2026-12-31",
    });
    expect(filtered.hiddenByDate.expenses).toBeGreaterThanOrEqual(1);
  });

  it("reports canEdit: false in listProductProjectUses for non-project-resource category features", async () => {
    const findOrCreateFeatureCategory = async (
      feature: "food" | "tools",
      name: string,
    ) => {
      const [existing] = await getDb(ctx.db)
        .select({ id: productCategory.id })
        .from(productCategory)
        .where(
          and(
            eq(productCategory.feature, feature),
            notDeleted(productCategory),
          ),
        )
        .limit(1);
      if (existing) return existing.id;
      return (
        await insertWithShortcode(ctx.db, "productCategory", { name, feature })
      ).id;
    };
    const foodCategoryId = await findOrCreateFeatureCategory(
      "food",
      "Synthetic Pantry Food",
    );
    const toolsCategoryId = await findOrCreateFeatureCategory(
      "tools",
      "Synthetic Hand Tools",
    );
    const foodProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Oats",
      categoryId: foodCategoryId,
    });
    const toolProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Wrench",
      categoryId: toolsCategoryId,
    });

    const foodUses = await listProductProjectUses(ctx.db, foodProduct.id);
    expect(foodUses.category).toBe("food");
    expect(foodUses.canEdit).toBe(false);

    const toolUses = await listProductProjectUses(ctx.db, toolProduct.id);
    expect(toolUses.category).toBe("tools");
    expect(toolUses.canEdit).toBe(true);
  });
});
