import { projectOut } from "@cubby/schemas/entities/project";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import { COST_TYPE_LABELS } from "@cubby/schemas/expense-fields";
import { projectContributionInput } from "@cubby/schemas/household-contribution";
import { contributionGapLabels } from "@cubby/schemas/household-contribution-labels";
import {
  type ProjectShortcode,
  type ProjectId,
} from "@cubby/schemas/identifiers";
import { LEDGER_PARTY_KIND_LABELS } from "@cubby/schemas/ledger-party-fields";
import { type ExpenseAnalyticsOut } from "@cubby/schemas/project";
import { rawTaskListItemOut } from "@cubby/schemas/work-raw-read";
import { countLabel } from "@cubby/shared/pluralize";
import { sum } from "es-toolkit";

import { formatCurrency } from "~/lib/number-format";
import { buildDetailScheduleRows } from "~/lib/project-schedule";
import type { Database } from "~/server/db";
import { projectContribution } from "~/server/domains/household-contribution/repo/reports";
import { readProjectById } from "~/server/domains/project/repo/crud";
import { projectScaffold } from "~/server/domains/project/repo/lookup";
import {
  collectDescendantIds,
  type ProjectTree,
} from "~/server/domains/project/repo/subtree";
import { taskScaffold } from "~/server/domains/task/repo/lookup";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { listAll } from "~/server/generic/list/repo/list-all";
import { budgetRemaining } from "~/server/lib/spend";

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

/** Estimate against actual, committed and credited spend over the subtree. */
export async function projectBudgetReport(
  { id, tree }: ProjectReportContext,
  spend: ExpenseAnalyticsOut["summary"],
): Promise<ReportBlock[]> {
  // The subtree estimate is the sum of the non-null estimates; none stays unknown, not $0.
  const estimates = [id, ...collectDescendantIds(tree.childrenByParent, id)]
    .map((projectId) => tree.rowsById.get(projectId)?.costEstimate)
    .filter((value): value is number => value != null);
  const estimate = estimates.length > 0 ? sum(estimates) : null;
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
  const remaining = budgetRemaining(estimate ?? null, spend);
  const figures: Extract<ReportBlock, { kind: "stats" }>["figures"] = [
    { label: "Estimate", value: estimate ?? null, format: "money" },
    { label: "Actual", value: spend.actual, format: "money", tone: "positive" },
  ];
  const series: Extract<ReportBlock, { kind: "chart" }>["series"] = [
    { label: "Actual", value: spend.actual, tone: "positive" },
  ];
  if (spend.committed > 0) {
    figures.push({
      label: "Committed",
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
      value: -spend.credits,
      format: "money",
      tone: "muted",
    });
  figures.push({
    label: "Remaining",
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
  return blocks;
}

const TOP = 10;

/** Expense analytics scoped to the project and its sub-project subtree. */
export async function projectAnalyticsReport(
  analytics: ExpenseAnalyticsOut,
): Promise<ReportBlock[]> {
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
        { label: "Net", value: summary.net, format: "money" },
        {
          label: "Actual",
          value: summary.actual,
          format: "money",
          tone: "positive",
        },
        {
          label: "Committed",
          value: summary.committed,
          format: "money",
          tone: "warning",
        },
        {
          label: "Credits",
          value: -summary.credits,
          format: "money",
          tone: "muted",
        },
        { label: "Expenses", value: summary.count, format: "count" },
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
  const figure = (label: string, value: number) => ({
    label,
    value,
    format: "money" as const,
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
        figure("Whole-group cost", data.wholeGroupCost),
        figure("Actual", data.actualSpend),
        figure("Committed", data.committedSpend),
        // A negative adjustment on every client; `0 -` keeps no credit at 0, not -0.
        figure("Credits", 0 - data.creditsReceived),
        figure("Household initial exposure", data.householdInitialExposure),
        figure("Guest initial funding", data.guestInitialFunding),
        figure("Unattributed consumption", data.unattributedConsumption),
        figure("Unattributed funding", data.unattributedInitialFunding),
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
