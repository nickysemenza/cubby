import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import type { RunLogEntry } from "~/domains/run/run.contract";
import { AuditLogList } from "~/entity/audit-log/audit-log-list";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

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

const FIRST_LOG_ROWS = 200;

/** One folded group per repeated event, newest first. */
function foldLogEntries(entries: readonly RunLogEntry[]) {
  const folds: { first: RunLogEntry; last: RunLogEntry; count: number }[] = [];
  for (const entry of entries) {
    const fold = folds.at(-1);
    if (fold && sameEvent(fold.first, entry)) {
      fold.last = entry;
      fold.count += 1;
    } else folds.push({ first: entry, last: entry, count: 1 });
  }
  return folds.reverse();
}

/**
 * Changes tab: every record written by this Run, with full field diffs.
 * Raw system and agent logs live in Telemetry (`RunSystemLog`).
 */
export const RunChanges: DetailSlotComponent<"run"> = ({ record }) => (
  <AuditLogList runId={record.id} />
);

/**
 * Folded system and agent log for the Telemetry tab, with a one-line summary
 * of event count and errors.
 */
export function RunSystemLog({ runId }: { runId: string }) {
  const log = useQuery(runOperations.logs.queryOptions({ runId }));
  const [allLogRows, setAllLogRows] = useState(false);

  const folded = useMemo(
    () => foldLogEntries(log.data?.entries ?? []),
    [log.data],
  );
  const errorCount = useMemo(
    () => folded.filter(({ first }) => first.level === "error").length,
    [folded],
  );
  const rows = allLogRows ? folded : folded.slice(0, FIRST_LOG_ROWS);
  const hidden = folded.length - rows.length;

  const meta = log.isPending
    ? "Loading…"
    : log.isError
      ? "Error"
      : folded.length === 0
        ? "No events"
        : [
            countLabel(folded.length, "event"),
            errorCount > 0 ? countLabel(errorCount, "error") : null,
          ]
            .filter(Boolean)
            .join(" · ");

  return (
    <Disclosure trace summary="System log" meta={meta}>
      <Stack gap="sm" className="pt-2">
        {log.isPending ? <LoadingLine label="Loading system log…" /> : null}
        {log.isError ? <QueryError query={log} title="system log" /> : null}
        {!log.isPending && !log.isError && rows.length === 0 ? (
          <EmptyState size="inline">
            No system log events recorded for this run.
          </EmptyState>
        ) : null}
        {rows.length > 0 ? (
          <RecordList aria-label="System log events">
            {rows.map(({ first, last, count }) => {
              const failed = first.level === "error";
              return (
                <RecordRow
                  key={first.id}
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
                      <span className="shrink-0">
                        {SOURCE_LABEL[first.source]}
                      </span>
                      {first.error ? (
                        <span className="min-w-0 break-words text-destructive">
                          {first.error}
                        </span>
                      ) : null}
                    </span>
                  }
                  trailing={
                    <span
                      data-ledger-wrap
                      className="inline-flex items-center gap-2"
                    >
                      {count > 1 ? (
                        <span className="font-mono">×{count}</span>
                      ) : null}
                      <DateDisplay timestamp={last.occurredAt} />
                    </span>
                  }
                />
              );
            })}
          </RecordList>
        ) : null}
        {hidden > 0 ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAllLogRows(true)}
          >
            Show {hidden} older log {hidden === 1 ? "row" : "rows"}
          </Button>
        ) : null}
        {log.data?.truncated ? (
          <Description size="xs">
            The system log is limited to the first 2,000 events.
          </Description>
        ) : null}
      </Stack>
    </Disclosure>
  );
}
