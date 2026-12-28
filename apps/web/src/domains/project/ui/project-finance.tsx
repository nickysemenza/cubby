import type { ProjectShortcode } from "@cubby/schemas/identifiers";
import type { ExpenseAnalyticsOut } from "@cubby/schemas/project";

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
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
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
    </div>
  );
}
