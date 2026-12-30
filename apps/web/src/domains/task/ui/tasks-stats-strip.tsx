import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { task } from "~/integrations/tanstack-query/generated/domains/task.gen";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { QueryError } from "~/ui/primitives/error-display";

const route = getRouteApi("/_authenticated/(generated)/tasks/");

/**
 * Compact counts strip above the Tasks page's view picker — backed by the
 * cheap `task.summary` read (server-computed counts) rather than a
 * fetch-everything `chartData` reduced client-side. Each tile links to the
 * view that surfaces those tasks.
 */
export function TasksStatsStrip() {
  const navigate = route.useNavigate();
  const summary = useQuery(task.summary.queryOptions());
  const { data } = summary;

  if (!data && summary.isError)
    return <QueryError query={summary} title="task counts" />;

  if (!data)
    return (
      <KeyNumbers
        layout="strip"
        label="Task counts"
        items={[]}
        loadingCount={7}
      />
    );

  const goToNext = () => {
    void navigate({ search: (prev) => ({ ...prev, view: "agenda" }) });
  };
  const goToInbox = () => {
    void navigate({
      search: (prev) => ({
        ...prev,
        view: "table",
        q: undefined,
        status: "not_started,later,in_progress,blocked",
        project: "__none__",
        parentTask: "__none__",
        dueDate: undefined,
        trade: undefined,
        subjectProduct: undefined,
        productId: undefined,
      }),
    });
  };

  return (
    <KeyNumbers
      layout="strip"
      label="Task counts"
      items={[
        { label: "Total open", value: data.totalOpen, onSelect: goToNext },
        { label: "Next", value: data.next, onSelect: goToNext },
        { label: "Someday", value: data.later, onSelect: goToNext },
        { label: "Inbox", value: data.inbox, onSelect: goToInbox },
        { label: "Overdue", value: data.overdue, onSelect: goToNext },
        {
          label: "Due in 7 days",
          value: data.dueThisWeek,
          onSelect: goToNext,
        },
        { label: "Blocked", value: data.blocked, onSelect: goToNext },
      ]}
    />
  );
}
