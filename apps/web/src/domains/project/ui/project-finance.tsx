import type { ProjectShortcode } from "@cubby/schemas/identifiers";
import type { ExpenseAnalyticsOut } from "@cubby/schemas/project";
import { useNavigate } from "@tanstack/react-router";

import { SpendingCategoryBreakdown } from "~/domains/expense/ui/charts/spending-category-breakdown";
import { ExpenseSummaryStrip } from "~/domains/expense/ui/expense-summary-strip";
import { ExpenseTimeline } from "~/domains/expense/ui/expense-timeline";

export function ProjectFinance({
  data,
  id,
  linked = false,
  residence = false,
}: {
  data: ExpenseAnalyticsOut;
  id: ProjectShortcode;
  linked?: boolean;
  residence?: boolean;
}) {
  const navigate = useNavigate();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <ExpenseSummaryStrip summary={data.summary} basis="project" />
      <p className="my-0 text-xs text-muted-foreground">
        {data.summary.count} allocated lines · Includes sub-projects · All dates
        {residence
          ? " · Net includes shared costs and credits and may differ from personal rent."
          : ""}
        {data.summary.unpricedCount > 0 &&
          " Unpriced expenses excluded from totals: " +
            data.summary.unpricedCount +
            "."}
      </p>
      <ExpenseTimeline data={data} projectId={id} linked={linked} />
      {residence && (
        <section className="mt-2">
          <h3 className="mb-1 text-sm font-semibold">
            Net by category · All dates
          </h3>
          <SpendingCategoryBreakdown
            filters={{ projectId: id, includeSubProjects: true }}
            onOpenLedger={(filter) =>
              void navigate({
                to: "/finance/expenses",
                search: { project: id, view: "table", ...filter },
              })
            }
          />
        </section>
      )}
    </div>
  );
}
