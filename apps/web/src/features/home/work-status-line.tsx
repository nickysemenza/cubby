import { countLabel } from "@cubby/shared/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { compileEntityListInput, entityListFor } from "~/entity/entity-list";
import { useEntityMetadata } from "~/entity/metadata";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";

/**
 * Work as one line under the date: how many Runs are going and whether
 * background work is healthy. It never polls; the line links to Work.
 */
export function WorkStatusLine() {
  const queryClient = useQueryClient();
  useEntityMetadata("run");
  const status = useQuery({
    ...workQueue.status.queryOptions({}),
    refetchInterval: false,
  });
  const running = useQuery({
    ...entityListFor("run").queryOptions(
      compileEntityListInput(
        queryClient,
        "run",
        { status: "running" },
        { pageSize: 1 },
      ),
    ),
    refetchInterval: false,
  });
  const runs = running.data?.meta.totalCount ?? 0;
  const stuck = status.data?.stuckCount ?? 0;
  const health = status.isError
    ? "status unknown"
    : !status.data
      ? null
      : stuck > 0
        ? `${countLabel(stuck, "item", { formatted: true })} stuck`
        : status.data.behind
          ? "catching up"
          : "healthy";
  if (health === null) return <span aria-hidden>&nbsp;</span>;
  return (
    <Link
      to="/work"
      className="inline-flex items-center gap-1.5 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span
        aria-hidden
        className={`size-1.5 rounded-full ${stuck > 0 || status.isError ? "bg-warning-ink" : "bg-info"}`}
      />
      {runs > 0
        ? `${countLabel(runs, "Run", { formatted: true })} running · ${health}`
        : `Work is ${health}`}
    </Link>
  );
}
