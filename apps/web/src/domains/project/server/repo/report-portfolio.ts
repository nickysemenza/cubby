import type {
  EntityReportInput,
  EntityReportOut,
  ReportBlock,
} from "@cubby/schemas/entity-report";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { projectDashboardFiltersSchema } from "@cubby/schemas/project";
import { cents, dollars } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sumBy } from "es-toolkit";

import { projectPortfolioAnalytics } from "~/domains/project/server/repo/portfolio-analytics";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { parseInput } from "~/server/errors/parse-input";

export async function projectPortfolioReport(
  db: Database,
  input: EntityReportInput,
): Promise<EntityReportOut> {
  const { scope } = input;
  if (scope.kind === "record" || scope.entity !== "project")
    throw new Error("Expected a Project collection report scope.");
  const filters =
    scope.kind === "list"
      ? parseInput(projectDashboardFiltersSchema.strict(), scope.filters)
      : {};
  const ids =
    scope.kind === "selection"
      ? [...new Set(scope.ids.map((id) => parseShortcodeFor("project", id)))]
      : undefined;
  const data = await projectPortfolioAnalytics(db, filters, ids);
  const roots = data.costVsEstimate.filter((row) => row.isScopeRoot);
  const estimated = roots.filter((row) => row.estimate !== null);
  const totalOf = (
    rows: typeof roots,
    value: (row: (typeof roots)[number]) => number | null,
  ) => dollars(sumBy(rows, (row) => cents(value(row) ?? 0)));
  const total = (
    field:
      | "actual"
      | "committed"
      | "credits"
      | "budgetBalance"
      | "rateEstimatedSpend",
  ) => totalOf(roots, (row) => row[field]);
  const hasUpper = roots.some((row) => row.estimateUpper !== null);
  const balanceKnown =
    roots.length > 0 && roots.every((row) => row.budgetBalance !== null);
  // Scope roots are disjoint, but one unpriced line can be shared by two.
  const withUnpriced = roots.filter((row) => row.unpricedExpenseCount > 0);
  const rateEstimatedSpend = total("rateEstimatedSpend");
  const optionalMoney = (value: number | null) =>
    value === null ? "—" : formatCurrency(value, 2, { fixedCents: true });
  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      title: "Portfolio",
      figures: [
        {
          label: "Projects",
          icon: "project",
          value: data.costVsEstimate.length,
          format: "count",
        },
        {
          label: "Estimate",
          icon: "target",
          value: estimated.length
            ? totalOf(estimated, (row) => row.estimate)
            : null,
          format: "money",
        },
        ...(hasUpper
          ? [
              {
                label: "Upper estimate",
                icon: "trend",
                value: totalOf(
                  estimated,
                  (row) => row.estimateUpper ?? row.estimate,
                ),
                format: "money" as const,
              },
            ]
          : []),
        {
          label: "Actual",
          value: total("actual"),
          format: "money",
          icon: "expense",
        },
        {
          label: "Committed",
          value: total("committed"),
          format: "money",
          icon: "pending",
        },
        {
          label: "Credits",
          value: 0 - total("credits"),
          format: "money",
          icon: "refund",
        },
        {
          label: "Remaining",
          icon: "wallet",
          value: balanceKnown ? total("budgetBalance") : null,
          format: "money",
        },
      ],
    },
    ...(withUnpriced.length > 0
      ? [
          {
            kind: "note" as const,
            text: `${countLabel(withUnpriced.length, "project")} ${withUnpriced.length === 1 ? "has" : "have"} expenses with no recorded cost, so the portfolio's remaining budget is unknown.`,
          },
        ]
      : []),
    ...(rateEstimatedSpend !== 0
      ? [
          {
            kind: "note" as const,
            text: `${formatCurrency(rateEstimatedSpend)} of this spend uses an estimated exchange rate and may change when the charges settle.`,
          },
        ]
      : []),
    {
      kind: "table",
      title: "Cost vs estimate",
      columns: [
        "Project",
        "Actual",
        "Committed",
        "Estimate",
        "Upper estimate",
        "Remaining",
        "Unpriced",
      ],
      empty: "No projects in this scope.",
      rows: data.costVsEstimate.map((row) => ({
        id: row.projectId,
        cells: [
          row.projectName,
          formatCurrency(row.actual, 2, { fixedCents: true }),
          formatCurrency(row.committed, 2, { fixedCents: true }),
          optionalMoney(row.estimate),
          optionalMoney(row.estimateUpper),
          optionalMoney(row.budgetBalance),
          row.unpricedExpenseCount === 0 ? "—" : `${row.unpricedExpenseCount}`,
        ],
        ref: { entity: "project", id: row.projectId },
      })),
    },
    {
      kind: "chart",
      title: "Spending by project",
      mark: "bar",
      format: "money",
      series: data.spendingByProject.map((row) => ({
        label: row.projectName,
        value: row.spend,
        ref: { entity: "project", id: row.projectId },
      })),
    },
    {
      kind: "table",
      title: "Monthly spending",
      columns: ["Month", "Actual", "Committed", "Credits", "Net", "Expenses"],
      rows: data.monthlySpend.map((row) => ({
        id: row.month,
        cells: [
          row.month,
          formatCurrency(row.actual, 2, { fixedCents: true }),
          formatCurrency(row.committed, 2, { fixedCents: true }),
          formatCurrency(-row.credits, 2, { fixedCents: true }),
          formatCurrency(row.net, 2, { fixedCents: true }),
          String(row.count),
        ],
      })),
    },
    {
      kind: "table",
      title: "Planned vs actual",
      columns: ["Month", "Planned", "Actual"],
      rows: data.plannedVsActual.map((row) => ({
        id: row.month,
        cells: [
          row.month,
          formatCurrency(row.planned, 2, { fixedCents: true }),
          formatCurrency(row.actual, 2, { fixedCents: true }),
        ],
      })),
    },
    {
      kind: "table",
      title: "Spend by trade",
      columns: ["Trade", "Actual", "Committed", "Credits", "Net", "Expenses"],
      rows: data.tradeActivity.map((row) => ({
        id: row.trade ?? "unassigned",
        cells: [
          row.trade ?? "Unassigned",
          formatCurrency(row.actual, 2, { fixedCents: true }),
          formatCurrency(row.committed, 2, { fixedCents: true }),
          formatCurrency(-row.credits, 2, { fixedCents: true }),
          formatCurrency(row.net, 2, { fixedCents: true }),
          String(row.count),
        ],
      })),
    },
    {
      kind: "chart",
      title: "Open tasks by project",
      mark: "bar",
      format: "count",
      series: data.taskHeatmap.map((row) => ({
        label: row.projectName,
        value: row.openTaskCount,
        ref: { entity: "project", id: row.projectId },
      })),
    },
  ];
  return { blocks };
}
