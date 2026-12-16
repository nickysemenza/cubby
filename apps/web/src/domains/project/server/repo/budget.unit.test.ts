import type { ProjectId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  assignProjectBudgets,
  budgetRootIds,
  budgetIndicators,
  isCoveredByAncestorEstimate,
  type ProjectBudgetRow,
  projectBudgetBalance,
  projectEstimateCoverage,
} from "~/domains/project/server/repo/budget";

// SAFETY: synthetic opaque ids; the fold only compares them.
const pid = (id: string) => id as ProjectId;

type Row = ProjectBudgetRow & { done: boolean };
const row = (
  id: string,
  parent: string | null,
  costEstimate: number | null,
  fields: Partial<Omit<Row, "id">> = {},
): Row => ({
  id: pid(id),
  parentProjectId: parent === null ? null : pid(parent),
  costEstimate,
  costEstimateUpper: null,
  estimateMode: "included",
  done: false,
  ...fields,
});

const treeOf = (rows: Row[]) => {
  const childrenByParent = new Map<ProjectId, ProjectId[]>();
  for (const { id, parentProjectId } of rows)
    if (parentProjectId)
      childrenByParent.set(parentProjectId, [
        ...(childrenByParent.get(parentProjectId) ?? []),
        id,
      ]);
  return { rowsById: new Map(rows.map((r) => [r.id, r])), childrenByParent };
};

describe("project budgets", () => {
  it("includes a sub-project in its parent estimate unless it is marked extra", () => {
    const included = treeOf([
      row("parent", null, 1000),
      row("c", "parent", 200),
    ]);
    expect(projectEstimateCoverage(included, pid("parent"))).toEqual({
      estimate: 1000,
      estimateUpper: null,
      projectsCovered: 2,
      projectsInScope: 2,
    });
    const extra = treeOf([
      row("parent", null, 1000),
      row("c", "parent", 200, { estimateMode: "extra" }),
    ]);
    expect(projectEstimateCoverage(extra, pid("parent")).estimate).toBe(1200);
    // The sub-project's own page still shows its own budget.
    expect(projectEstimateCoverage(extra, pid("c")).estimate).toBe(200);
  });

  it("adds an extra budget through an unestimated middle project", () => {
    const tree = treeOf([
      row("parent", null, 1000),
      row("middle", "parent", null),
      row("c", "middle", 200, { estimateMode: "extra" }),
      row("portion", "c", 50),
    ]);
    expect(projectEstimateCoverage(tree, pid("parent"))).toMatchObject({
      estimate: 1200,
      projectsCovered: 4,
    });
  });

  it("reports an extra sub-project with no estimate as uncovered", () => {
    const tree = treeOf([
      row("parent", null, 1000),
      row("c", "parent", null, { estimateMode: "extra" }),
    ]);
    const coverage = projectEstimateCoverage(tree, pid("parent"));
    expect(coverage).toMatchObject({
      estimate: 1000,
      projectsCovered: 1,
      projectsInScope: 2,
    });
    expect(projectBudgetBalance(coverage, 100, 0)).toBeNull();
  });

  it("sums upper estimates, falling back to the estimate where none is set", () => {
    const tree = treeOf([
      row("parent", null, 1000.1, { costEstimateUpper: 1500.2 }),
      row("c", "parent", 200.2, { estimateMode: "extra" }),
      row("portion", "parent", 10, { costEstimateUpper: 9999 }),
    ]);
    expect(projectEstimateCoverage(tree, pid("parent"))).toMatchObject({
      estimate: 1200.3,
      estimateUpper: 1700.4,
    });
  });

  it("gives every project to one envelope and never hides work under an excluded parent", () => {
    const tree = treeOf([
      row("finished", null, 1000, { done: true }),
      row("live", "finished", 200),
      row("liveUnestimated", "finished", null),
      row("budget", null, 500),
      row("donePortion", "budget", 100, { done: true }),
      row("deep", "donePortion", 50),
      row("doneExtra", "budget", 300, { done: true, estimateMode: "extra" }),
      row("underExtra", "doneExtra", 40),
    ]);
    const { envelopes, coveredIds } = assignProjectBudgets(
      tree,
      budgetRootIds(tree.rowsById),
      (r) => !r.done,
    );
    expect(envelopes.map(({ id, memberIds }) => [id, memberIds])).toEqual([
      ["live", ["live"]],
      ["budget", ["budget", "donePortion", "deep"]],
      ["underExtra", ["underExtra"]],
    ]);
    expect(coveredIds.has(pid("liveUnestimated"))).toBe(false);
    const members = envelopes.flatMap((envelope) => envelope.memberIds);
    expect(new Set(members).size).toBe(members.length);
  });

  it("keeps whole cents and withholds a balance while spend is unpriced", () => {
    const tree = treeOf([row("parent", null, 0.3)]);
    const coverage = projectEstimateCoverage(tree, pid("parent"));
    expect(projectBudgetBalance(coverage, 0.1, 0)).toBe(0.2);
    expect(projectBudgetBalance(coverage, 0.1, 1)).toBeNull();
  });

  it("stops ancestor coverage at an extra sub-project and survives a cycle", () => {
    const { rowsById } = treeOf([
      row("parent", null, 1000),
      row("included", "parent", 10),
      row("extra", "parent", 20, { estimateMode: "extra" }),
      row("a", "b", null),
      row("b", "a", null),
    ]);
    expect(isCoveredByAncestorEstimate(rowsById, pid("included"))).toBe(true);
    expect(isCoveredByAncestorEstimate(rowsById, pid("extra"))).toBe(false);
    expect(isCoveredByAncestorEstimate(rowsById, pid("a"))).toBe(false);
  });
});

it("nets refunds before judging a budget and withholds uncertain overruns", () => {
  const row = {
    actual: 120,
    committed: 0,
    credits: 30,
    estimate: 100,
    estimateUpper: null,
    budgetBalance: 10,
  };
  expect(budgetIndicators(row)).toEqual({
    projected: 90,
    remaining: 10,
    percentUsed: 90,
    overBudget: false,
  });
  expect(
    budgetIndicators({ ...row, credits: 0, budgetBalance: null }),
  ).toMatchObject({ remaining: null, percentUsed: null, overBudget: false });
  expect(
    budgetIndicators({
      ...row,
      credits: 0,
      estimateUpper: 125,
      budgetBalance: -20,
    }),
  ).toMatchObject({ percentUsed: null, overBudget: false });
});
