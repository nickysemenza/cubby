import type { ProjectShortcode } from "@cubby/schemas/identifiers";
import type { ExpenseAnalyticsOut } from "@cubby/schemas/project";
import { countLabel } from "@cubby/schemas/values/pluralize";

import { unpricedExpensesText } from "~/domains/expense/ui/expense-summary-metrics";
import { ExpenseTimeline } from "~/domains/expense/ui/expense-timeline";

export function ProjectFinance({
  data,
  id,
  residence = false,
}: {
  data: ExpenseAnalyticsOut;
  id: ProjectShortcode;
  residence?: boolean;
}) {
  const unpricedNote = unpricedExpensesText(data.summary);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <p className="my-0 text-xs text-muted-foreground">
        {countLabel(data.summary.count, "allocated line", { formatted: true })}{" "}
        · Includes sub-projects · All dates
        {residence
          ? " · Net includes shared costs and credits and may differ from personal rent."
          : ""}
        {unpricedNote ? ` · ${unpricedNote}` : ""}
      </p>
      <ExpenseTimeline data={data} projectId={id} linked />
    </div>
  );
}
