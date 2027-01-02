import { projectFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/project";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import { COST_TYPE_LABELS } from "@cubby/schemas/expense-fields";
import { projectContributionInput } from "@cubby/schemas/household-contribution";
import { contributionGapLabels } from "@cubby/schemas/household-contribution-labels";
import {
  type ProjectShortcode,
  type ProjectId,
} from "@cubby/schemas/identifiers";
import { LEDGER_PARTY_KIND_LABELS } from "@cubby/schemas/ledger-party-fields";
import {
  type ExpenseAnalyticsOut,
  type ExpenseProjectAggregate,
} from "@cubby/schemas/project";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { cents, dollars } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { rawTaskListItemOut } from "@cubby/schemas/work-raw-read";

import { projectContribution } from "~/domains/household-contribution/server/repo/reports";
import {
  projectBudgetBalance,
  projectEstimateCoverage,
} from "~/domains/project/server/repo/budget";
import { readProjectById } from "~/domains/project/server/repo/crud";
import { projectScaffold } from "~/domains/project/server/repo/lookup";
import {
  collectDescendantIds,
  type ProjectTree,
} from "~/domains/project/server/repo/subtree";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
import { formatCurrency } from "~/lib/number-format";
import { buildDetailScheduleRows } from "~/lib/project-schedule";
import type { Database } from "~/server/db";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { listAll } from "~/server/generic/list/repo/list-all";

const projectOut = projectFieldEnvelopeSchemas.output;

export interface ProjectReportContext {
  code: ProjectShortcode;
  id: ProjectId;
  tree: ProjectTree;
  projectIds: ProjectId[];
}

/** `n expense(s) have no recorded cost`: unknown spend is counted, never read as $0. */
const unpricedNote = (count: number): ReportBlock => ({
  kind: "note",
  text: `${countLabel(count, "expense")} ${count === 1 ? "has" : "have"} no recorded cost and ${count === 1 ? "is" : "are"} not in these figures.`,
});

/**
 * One row per direct child, each rolled up over its own subtree. `byProject`
 * groups spend by the expense's own project, so a child sums its descendants.
 */
export const formatOptionalMoney = (value: number | null) =>
  value == null ? "—" : formatCurrency(value, 2, { fixedCents: true });

function subProjectBudgetTable(
  { id, tree }: ProjectReportContext,
  byProject: readonly ExpenseProjectAggregate[],
  hasUnpricedExpense: (id: ProjectId) => boolean,
): Extract<ReportBlock, { kind: "table" }> | null {
  const children = tree.childrenByParent.get(id) ?? [];
  if (children.length === 0) return null;
  const spendByShortcode = new Map(
    byProject.map((row) => [String(row.projectId), row]),
  );
  const byName = [...children].sort((a, b) =>
    (tree.nameById.get(a) ?? "").localeCompare(tree.nameById.get(b) ?? ""),
  );
  const rows = byName.flatMap((childId) => {
    const child = tree.rowsById.get(childId);
    if (!child) return [];
    const split = { actual: 0, committed: 0, net: 0 };
    const subtree = [
      childId,
      ...collectDescendantIds(tree.childrenByParent, childId),
    ];
    for (const projectId of subtree) {
      const shortcode = tree.shortcodeById.get(projectId);
      const row = shortcode ? spendByShortcode.get(shortcode) : undefined;
      if (!row) continue;
      split.actual += cents(row.actual);
      split.committed += cents(row.committed);
      split.net += cents(row.net);
    }
    const scope = projectEstimateCoverage(tree, childId);
    const remaining = projectBudgetBalance(
      scope,
      dollars(split.net),
      Number(subtree.some(hasUnpricedExpense)),
    );
    return [
      {
        id: child.shortcode,
        cells: [
          child.name,
          formatOptionalMoney(scope.estimate),
          formatOptionalMoney(dollars(split.actual)),
          formatOptionalMoney(dollars(split.committed)),
          formatOptionalMoney(remaining),
          child.estimateMode === "extra" ? "Extra to parent" : "Included",
        ],
        ref: { entity: "project" as const, id: child.shortcode },
      },
    ];
  });
  return {
    kind: "table",
    title: "Sub-projects",
    columns: [
      "Sub-project",
      "Estimate",
      "Actual",
      "Committed",
      "Remaining",
      "Parent estimate",
    ],
    rows,
  };
}

/**
 * Estimate against actual, committed and credited spend over the subtree.
 * `byProject` (when the project has sub-projects) appends a per-child rollup.
 */
export function projectBudgetReport(
  context: ProjectReportContext,
  spend: ExpenseAnalyticsOut["summary"],
  byProject?: readonly ExpenseProjectAggregate[],
  rateEstimatedSpend = 0,
  unpricedProjectIds?: ReadonlySet<ProjectId>,
): ReportBlock[] {
  const { id, tree } = context;
  const coverage = projectEstimateCoverage(tree, id);
  const { estimate, estimateUpper, projectsCovered, projectsInScope } =
    coverage;
  const priced = spend.count - spend.unpricedCount;
  if (estimate == null && priced === 0)
    return [
      spend.unpricedCount > 0
        ? unpricedNote(spend.unpricedCount)
        : {
            kind: "note",
            text: "No estimate or spend yet — set a cost estimate or log the first expense.",
          },
    ];
  const remaining = projectBudgetBalance(
    coverage,
    spend.net,
    spend.unpricedCount,
  );
  const figures: Extract<ReportBlock, { kind: "stats" }>["figures"] = [
    {
      label: "Actual",
      value: spend.actual,
      format: "money",
      tone: "positive",
      icon: "money",
    },
    { label: "Estimate", value: estimate, format: "money", icon: "target" },
  ];
  if (estimateUpper !== null)
    figures.push({
      label: "Upper estimate",
      icon: "trend",
      value: estimateUpper,
      format: "money",
      tone: "muted",
    });
  const series: Extract<ReportBlock, { kind: "chart" }>["series"] = [
    { label: "Actual", value: spend.actual, tone: "positive" },
  ];
  if (spend.committed > 0) {
    figures.push({
      label: "Committed",
      icon: "pending",
      value: spend.committed,
      format: "money",
      tone: "warning",
    });
    series.push({
      label: "Committed",
      value: spend.committed,
      tone: "warning",
    });
  }
  if (spend.credits > 0)
    figures.push({
      label: "Credits",
      icon: "refund",
      value: -spend.credits,
      format: "money",
      tone: "muted",
    });
  figures.push({
    label: "Remaining",
    icon: "wallet",
    value: remaining,
    format: "money",
    tone: remaining != null && remaining < 0 ? "destructive" : undefined,
  });
  const chart: Extract<ReportBlock, { kind: "chart" }> = {
    kind: "chart",
    mark: "stack",
    format: "money",
    series,
    caption: `${formatCurrency(spend.actual)} spent of ${estimate != null ? formatCurrency(estimate) : "no estimate"}${spend.committed > 0 ? `, ${formatCurrency(spend.committed)} committed` : ""}`,
  };
  if (estimate != null && estimate > 0) chart.marker = estimate;
  const blocks: ReportBlock[] = [{ kind: "stats", figures }, chart];
  if (spend.unpricedCount > 0) blocks.push(unpricedNote(spend.unpricedCount));
  if (rateEstimatedSpend !== 0)
    blocks.push({
      kind: "note",
      text: `${formatCurrency(rateEstimatedSpend)} of this spend uses an estimated exchange rate and may change when the charge settles.`,
    });
  // With no estimate anywhere, the figures already say so.
  if (
    projectsCovered > 0 &&
    (projectsInScope > 1 || projectsCovered < projectsInScope)
  ) {
    blocks.push({
      kind: "note",
      text: `Estimate covers ${projectsCovered} of ${projectsInScope} projects in this subtree. A parent estimate includes its sub-projects, except any marked extra.`,
    });
  }
  const subProjects =
    byProject &&
    subProjectBudgetTable(
      context,
      byProject,
      (projectId) =>
        unpricedProjectIds?.has(projectId) ?? spend.unpricedCount > 0,
    );
  if (subProjects) blocks.push(subProjects);
  return blocks;
}

const TOP = 10;

/** Expense analytics scoped to the project and its sub-project subtree. */
export function projectAnalyticsReport(
  analytics: ExpenseAnalyticsOut,
): ReportBlock[] {
  const { summary } = analytics;
  if (summary.count === 0)
    return [{ kind: "note", text: "No expenses recorded for this project." }];
  if (summary.count === summary.unpricedCount)
    return [unpricedNote(summary.unpricedCount)];
  const byNet = <Row extends { net: number }>(rows: Row[]) =>
    [...rows].sort((a, b) => b.net - a.net).slice(0, TOP);
  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      figures: [
        { label: "Net", value: summary.net, format: "money", icon: "money" },
        {
          label: "Actual",
          icon: "expense",
          value: summary.actual,
          format: "money",
          tone: "positive",
        },
        {
          label: "Committed",
          icon: "pending",
          value: summary.committed,
          format: "money",
          tone: "warning",
        },
        {
          label: "Credits",
          icon: "refund",
          value: -summary.credits,
          format: "money",
          tone: "muted",
        },
        {
          label: "Expenses",
          value: summary.count,
          format: "count",
          icon: "expense",
        },
      ],
    },
    {
      kind: "chart",
      title: "Cumulative spend",
      mark: "line",
      format: "money",
      series: analytics.cumulative.map((point) => ({
        label: point.month,
        value: point.cumulativeNet,
      })),
    },
    {
      kind: "chart",
      title: "By month",
      mark: "bar",
      format: "money",
      series: analytics.monthly.map((row) => ({
        label: row.month,
        value: row.net,
      })),
    },
    {
      kind: "chart",
      title: "By cost type",
      mark: "bar",
      format: "money",
      series: byNet(analytics.byCostType).map((row) => ({
        label: COST_TYPE_LABELS[row.costType],
        value: row.net,
      })),
    },
    {
      kind: "chart",
      title: "By project",
      mark: "bar",
      format: "money",
      series: byNet(analytics.byProject).map((row) => ({
        label: row.projectName,
        value: row.net,
        ref: { entity: "project" as const, id: row.projectId },
      })),
    },
    {
      kind: "chart",
      title: "By vendor",
      mark: "bar",
      format: "money",
      series: byNet(analytics.byVendor).map((row) => ({
        label: row.vendorName,
        value: row.net,
      })),
    },
  ];
  if (summary.unpricedCount > 0)
    blocks.push(unpricedNote(summary.unpricedCount));
  return blocks;
}

/** Whole-group cost, who consumed and funded it, and the attribution gaps. */
export async function projectContributionReport(
  db: Database,
  context: ProjectReportContext,
): Promise<ReportBlock[]> {
  const data = await projectContribution(
    db,
    projectContributionInput.parse({
      projectId: context.code,
      includeSubprojects: true,
    }),
    { projectIds: context.projectIds },
  );
  const figure = (
    label: string,
    value: number,
    icon: CrossPlatformIconName,
  ) => ({
    label,
    value,
    format: "money" as const,
    icon,
  });
  // A party row opens the party; its kind is a neutral chip, not a warning badge.
  const partyRow = (
    party: (typeof data.parties)[number]["party"],
    amount: number,
  ) => ({
    entity: "ledgerParty",
    id: party.id,
    title: party.name,
    trailing: formatCurrency(amount),
    badges: [{ label: LEDGER_PARTY_KIND_LABELS[party.kind] }],
  });
  return [
    {
      kind: "note",
      text: "Spend stays whole-group here. Initial funding is historical; later reimbursements remain in the household ledger rather than changing this project.",
    },
    {
      kind: "stats",
      figures: [
        figure("Whole-group cost", data.wholeGroupCost, "money"),
        figure("Actual", data.actualSpend, "expense"),
        figure("Committed", data.committedSpend, "pending"),
        // A negative adjustment on every client; `0 -` keeps no credit at 0, not -0.
        figure("Credits", 0 - data.creditsReceived, "refund"),
        figure(
          "Household initial exposure",
          data.householdInitialExposure,
          "household",
        ),
        figure(
          "Unattributed consumption",
          data.unattributedConsumption,
          "unknown",
        ),
        figure(
          "Unattributed funding",
          data.unattributedInitialFunding,
          "unknown",
        ),
      ],
    },
    {
      kind: "records",
      title: "Beneficiaries",
      rows: data.parties.map(({ party, consumed }) =>
        partyRow(party, consumed),
      ),
      empty:
        "No beneficiaries attributed. Record who consumed the project’s spend to compare contributions fairly.",
    },
    {
      kind: "records",
      title: "Original funders",
      rows: data.funders.map(({ party, initiallyFunded }) =>
        partyRow(party, initiallyFunded),
      ),
      empty:
        "No original funders attributed. Initial funding can be recorded without implying a later reimbursement.",
    },
    ...(data.gaps.length > 0
      ? [
          {
            kind: "table" as const,
            title: "Attribution gaps",
            columns: ["Issue", "Amount", "Records"],
            rows: data.gaps.map((gap, index) => ({
              id: `${gap.code}:${index}`,
              cells: [
                contributionGapLabels[gap.code],
                gap.amount === undefined
                  ? "—"
                  : formatCurrency(gap.amount, 2, { fixedCents: true }),
                gap.count === undefined
                  ? gap.targetIds.join(", ")
                  : countLabel(gap.count, "expense"),
              ],
            })),
            truncated: data.gapsTruncated,
          },
        ]
      : []),
  ];
}

/** Every live sub-project and task under the project, with dates and dependency ids. */
export async function projectScheduleReport(
  db: Database,
  { code: projectCode, id }: ProjectReportContext,
): Promise<ReportBlock[]> {
  const root = await readProjectById(db, id);
  const [descendants, tasks] = await Promise.all([
    listAll((pagination) =>
      projectScaffold.read(db, {
        filters: { parentProjectId: projectCode, includeSubProjects: true },
        sorts: [{ orderBy: "name", direction: "asc" }],
        pagination,
      }),
    ),
    listAll((pagination) =>
      taskScaffold.read(db, {
        filters: { projectId: projectCode, includeSubProjects: true },
        sorts: [{ orderBy: "createdAt", direction: "desc" }],
        pagination,
      }),
    ),
  ]);
  const scheduleSchema = projectOut
    .pick({
      id: true,
      name: true,
      status: true,
      blockedByIds: true,
      blockingIds: true,
      parentProjectId: true,
      fields: true,
    })
    .extend({ fields: projectOut.shape.fields.pick({ dateWindow: true }) });
  const [canonicalRoot, ...canonicalDescendants] =
    await publicFieldEnvelopeRows({
      schema: scheduleSchema,
      db,
      entity: "project",
      rows: [root, ...descendants.data],
    });
  if (!canonicalRoot) throw new Error("Project schedule root is missing");
  return [
    {
      kind: "schedule",
      rows: buildDetailScheduleRows(
        canonicalRoot,
        canonicalDescendants,
        tasks.data.map((row) => rawTaskListItemOut.parse(row)),
      ),
    },
  ];
}
