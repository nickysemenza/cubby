/**
 * The one budget rule every Project reader shares (detail, portfolio,
 * attention and the cash-flow plan).
 *
 * An entered estimate covers its subtree, so an included sub-project's
 * estimate describes a portion of it. A sub-project marked `extra` sits
 * outside its parent's budget and is added to it. Each project belongs to at
 * most one envelope, so its spend and commitments are drawn down once.
 *
 * Pure and in whole cents; callers convert at the wire.
 */
import type { ProjectId } from "@cubby/schemas/identifiers";
import {
  MAX_PROJECT_TREE_DEPTH,
  type ProjectEstimateMode,
} from "@cubby/schemas/project-fields";
import { cents, dollars } from "@cubby/schemas/values/money";

export type ProjectBudgetRow = {
  id: ProjectId;
  parentProjectId: ProjectId | null;
  costEstimate: number | null;
  costEstimateUpper: number | null;
  estimateMode: ProjectEstimateMode;
};

export type ProjectBudgetTree<Row extends ProjectBudgetRow> = {
  rowsById: ReadonlyMap<ProjectId, Row>;
  childrenByParent: ReadonlyMap<ProjectId, ProjectId[]>;
};

type ProjectBudgetEnvelope = {
  id: ProjectId;
  estimateCents: number;
  /** Null when this project has no upper estimate. */
  upperCents: number | null;
  /** Every project whose spend draws this envelope down, its owner included. */
  memberIds: ProjectId[];
};

type BudgetAssignment = {
  envelopes: ProjectBudgetEnvelope[];
  /** Projects walked, in order. */
  projectIds: ProjectId[];
  /** Projects inside an envelope. */
  coveredIds: ReadonlySet<ProjectId>;
};

/**
 * Walk `rootIds` top-down, giving each project to the nearest budget that
 * includes it. A root has no parent budget in scope, whatever its mode.
 *
 * `isEligible` drops projects from a forward plan. An ineligible project's
 * own estimate opens no envelope and hides nothing beneath it, while one
 * already inside an eligible parent's budget still draws that budget down.
 */
export function assignProjectBudgets<Row extends ProjectBudgetRow>(
  tree: ProjectBudgetTree<Row>,
  rootIds: Iterable<ProjectId>,
  isEligible: (row: Row) => boolean = () => true,
): BudgetAssignment {
  const envelopes: ProjectBudgetEnvelope[] = [];
  const projectIds: ProjectId[] = [];
  const coveredIds = new Set<ProjectId>();
  const seen = new Set<ProjectId>();
  const visit = (
    id: ProjectId,
    inherited: ProjectBudgetEnvelope | null,
    depth: number,
  ) => {
    const row = tree.rowsById.get(id);
    if (!row || seen.has(id)) return;
    seen.add(id);
    projectIds.push(id);
    let envelope = row.estimateMode === "extra" ? null : inherited;
    if (envelope) envelope.memberIds.push(id);
    else if (row.costEstimate !== null && isEligible(row)) {
      envelope = {
        id,
        estimateCents: cents(row.costEstimate),
        upperCents:
          row.costEstimateUpper === null ? null : cents(row.costEstimateUpper),
        memberIds: [id],
      };
      envelopes.push(envelope);
    }
    if (envelope) coveredIds.add(id);
    if (depth < MAX_PROJECT_TREE_DEPTH)
      for (const childId of tree.childrenByParent.get(id) ?? [])
        visit(childId, envelope, depth + 1);
  };
  for (const id of rootIds) visit(id, null, 0);
  return { envelopes, projectIds, coveredIds };
}

/** Projects with no live parent: the starting points for a whole-tree walk. */
export const budgetRootIds = (
  rowsById: ReadonlyMap<ProjectId, ProjectBudgetRow>,
): ProjectId[] =>
  [...rowsById.values()].flatMap((row) =>
    row.parentProjectId === null || !rowsById.has(row.parentProjectId)
      ? [row.id]
      : [],
  );

export type ProjectEstimateCoverage = {
  estimate: number | null;
  /** Null unless a counted project has an upper estimate. */
  estimateUpper: number | null;
  projectsCovered: number;
  projectsInScope: number;
};

/** The subtree's budget: its inclusive estimate plus any extra sub-projects. */
export function projectEstimateCoverage(
  tree: ProjectBudgetTree<ProjectBudgetRow>,
  id: ProjectId,
): ProjectEstimateCoverage {
  const { envelopes, projectIds, coveredIds } = assignProjectBudgets(tree, [
    id,
  ]);
  const hasUpper = envelopes.some((envelope) => envelope.upperCents !== null);
  return {
    estimate: envelopes.length
      ? dollars(envelopes.reduce((sum, row) => sum + row.estimateCents, 0))
      : null,
    estimateUpper: hasUpper
      ? dollars(
          envelopes.reduce(
            (sum, row) => sum + (row.upperCents ?? row.estimateCents),
            0,
          ),
        )
      : null,
    projectsCovered: coveredIds.size,
    projectsInScope: projectIds.length,
  };
}

/**
 * Estimate less net spend (planned rows and credits included). Unknown when a
 * project in scope has no budget or an expense has no recorded cost.
 */
export const projectBudgetBalance = (
  coverage: Omit<ProjectEstimateCoverage, "estimateUpper">,
  net: number,
  unpricedExpenseCount: number,
): number | null =>
  coverage.estimate === null ||
  unpricedExpenseCount > 0 ||
  coverage.projectsCovered < coverage.projectsInScope
    ? null
    : dollars(cents(coverage.estimate) - cents(net));

/** Whether an ancestor's estimate already includes this project's budget. */
export function isCoveredByAncestorEstimate(
  rowsById: ReadonlyMap<ProjectId, ProjectBudgetRow>,
  id: ProjectId,
): boolean {
  const seen = new Set<ProjectId>();
  let row = rowsById.get(id);
  while (row && row.estimateMode === "included" && row.parentProjectId) {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    row = rowsById.get(row.parentProjectId);
    if (row && row.costEstimate !== null) return true;
  }
  return false;
}

/** The percentage needs a single budget. A definite overrun must clear its upper end. */
export function budgetIndicators(row: {
  actual: number;
  committed: number;
  credits: number;
  estimate: number | null;
  estimateUpper: number | null;
  budgetBalance: number | null;
}) {
  const projected = dollars(
    cents(row.actual) + cents(row.committed) - cents(row.credits),
  );
  const estimate = row.estimate;
  return {
    projected,
    remaining: row.budgetBalance,
    percentUsed:
      row.budgetBalance === null ||
      estimate === null ||
      estimate <= 0 ||
      (row.estimateUpper != null && row.estimateUpper > estimate)
        ? null
        : Math.round((projected / estimate) * 100),
    overBudget:
      row.budgetBalance !== null &&
      estimate !== null &&
      projected > (row.estimateUpper ?? estimate),
  };
}
