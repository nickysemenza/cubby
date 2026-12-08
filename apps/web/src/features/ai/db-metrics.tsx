import { useQuery } from "@tanstack/react-query";

import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
} from "~/ui/primitives/table";

const measures = [
  ["Duration (ms)", "durationMsP50", "durationMsP95"],
  ["Queries", "queryCountP50", "queryCountP95"],
  ["Query active (ms)", "queryActiveWallMsP50", "queryActiveWallMsP95"],
  ["Pool acquire (ms)", "acquireActiveWallMsP50", "acquireActiveWallMsP95"],
  [
    "Client queue (ms)",
    "clientQueueActiveWallMsP50",
    "clientQueueActiveWallMsP95",
  ],
] as const;

export function DbMetrics() {
  const metrics = useQuery(ai.dbMetrics.queryOptions(undefined));
  if (metrics.isPending) return <output>Loading database metrics…</output>;
  if (metrics.isError)
    return (
      <ErrorDisplay
        title="database metrics"
        error={metrics.error}
        onRetry={() => void metrics.refetch()}
      />
    );
  const rows = metrics.data.rows;
  if (!rows) return <p>Analytics Engine is unavailable.</p>;
  if (!rows.length)
    return <p>No database operations recorded in the last 24 hours.</p>;
  return (
    <Table className="min-w-max table-auto">
      <TableCaption>
        Last 24 hours · Up to 100 route, workload and release combinations,
        ordered by P95 duration. Each pair shows P50 / P95.
      </TableCaption>
      <TableHeader>
        <TableRow>
          {[
            "Route",
            "Workload",
            "Release",
            "Invocations",
            ...measures.map(([label]) => label),
          ].map((label) => (
            <TableHead key={label} scope="col">
              {label}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow
            key={JSON.stringify([row.route, row.workload, row.release])}
          >
            <TableCell>{row.route}</TableCell>
            <TableCell>{row.workload}</TableCell>
            <TableCell>{row.release}</TableCell>
            <TableCell>{row.invocations.toLocaleString()}</TableCell>
            {measures.map(([label, p50, p95]) => (
              <TableCell key={label} className="tabular-nums">
                {row[p50].toLocaleString()} / {row[p95].toLocaleString()}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
