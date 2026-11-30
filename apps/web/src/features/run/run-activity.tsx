import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import type { RunLogEntry } from "~/contracts/run.contract";
import {
  type ActivityExtraRow,
  AuditLogList,
} from "~/entity/audit-log/audit-log-list";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Stack } from "~/ui/layout/stack";
import { RecordDot, RecordRow } from "~/ui/records/record-list";
import { Description } from "~/ui/text/description";
import { DateDisplay } from "~/ui/values/date-display";

const SOURCE_LABEL = {
  run: "Run log",
  server: "Server log",
  mac: "Mac log",
} satisfies Record<RunLogEntry["source"], string>;

const sameEvent = (a: RunLogEntry, b: RunLogEntry) =>
  a.source === b.source &&
  a.event === b.event &&
  a.level === b.level &&
  a.error === b.error;

/** One row per event; a repeated one (a sweep's call) folds into a ×N row. */
function logRows(entries: readonly RunLogEntry[]): ActivityExtraRow[] {
  const folds: { first: RunLogEntry; last: RunLogEntry; count: number }[] = [];
  for (const entry of entries) {
    const fold = folds.at(-1);
    if (fold && sameEvent(fold.first, entry)) {
      fold.last = entry;
      fold.count += 1;
    } else folds.push({ first: entry, last: entry, count: 1 });
  }
  return folds.map(({ first, last, count }) => {
    const failed = first.level === "error";
    return {
      id: first.id,
      at: new Date(last.occurredAt),
      node: (
        <RecordRow
          clip={!failed}
          leading={
            <RecordDot
              label={failed ? "Error" : "Log"}
              tone={failed ? "destructive" : undefined}
            />
          }
          primary={
            <span className="min-w-0 truncate font-mono text-xs">
              {first.event}
            </span>
          }
          secondary={
            <span className="flex min-w-0 flex-wrap gap-x-2">
              <span className="shrink-0">{SOURCE_LABEL[first.source]}</span>
              {first.error ? (
                <span className="min-w-0 break-words text-destructive">
                  {first.error}
                </span>
              ) : null}
            </span>
          }
          trailing={
            <span data-ledger-wrap className="inline-flex items-center gap-2">
              {count > 1 && <span className="font-mono">×{count}</span>}
              <DateDisplay timestamp={last.occurredAt} />
            </span>
          }
        />
      ),
    };
  });
}

/**
 * Run detail slot: every audit entry the run wrote, with the full field diffs,
 * and its system and agent log in the same timeline, so what the run did reads
 * beside what it wrote.
 */
export function RunActivity({ runId }: { runId: string }) {
  const log = useQuery(runOperations.logs.queryOptions({ runId }));
  const rows = useMemo(() => logRows(log.data?.entries ?? []), [log.data]);
  return (
    <Stack gap="sm">
      <AuditLogList
        runId={runId}
        extra={{ rows, pending: log.isPending && !log.isError }}
      />
      {log.isError ? (
        <ErrorDisplay
          error={log.error}
          title="system log"
          onRetry={() => void log.refetch()}
        />
      ) : null}
      {log.data?.truncated ? (
        <Description size="xs">
          The system log is limited to the first 2,000 events.
        </Description>
      ) : null}
    </Stack>
  );
}
