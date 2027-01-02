import type { ReportBlock } from "@cubby/schemas/entity-report";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import type { RunLogEntry } from "~/domains/run/run.contract";
import { AuditLogList } from "~/entity/audit-log/audit-log-list";
import {
  type DetailSlotComponent,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { useRecordReport } from "~/entity/entity-detail/page/record-report";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { authClient } from "~/lib/auth-client";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

const SOURCE_LABEL: Readonly<Record<string, string>> = {
  run: "Run log",
  server: "Server log",
  mac: "Mac log",
} satisfies Record<RunLogEntry["source"], string>;

/** One row of the `run.import-debug-log` report. */
interface LogRow {
  id: string;
  event: string;
  at: string | null;
  source: string;
  error: string | null;
  failed: boolean;
}

const logRowsOf = (blocks: readonly ReportBlock[]): LogRow[] =>
  blocks.flatMap((block) =>
    block.kind === "records"
      ? block.rows.map((row, index) => ({
          id: row.key ?? String(index),
          event: row.title,
          at: row.at ?? null,
          source: row.lines?.[0]?.text ?? "",
          error: row.lines?.[1]?.text ?? null,
          failed: row.state?.kind === "failed",
        }))
      : [],
  );

const sameEvent = (a: LogRow, b: LogRow) =>
  a.source === b.source &&
  a.event === b.event &&
  a.failed === b.failed &&
  a.error === b.error;

const FIRST_LOG_ROWS = 200;
const CHANGES_PAGE_SIZE = 20;

/** One folded group per repeated event, newest first. */
function foldLogEntries(entries: readonly LogRow[]) {
  const folds: { first: LogRow; last: LogRow; count: number }[] = [];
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
export const RunChanges: DetailSlotComponent<"run"> = ({ record, place }) => {
  const hydrated = useHydrated();
  const session = authClient.useSession();
  // The same read the list opens with, so the page knows how far it has got.
  // The list's own filters narrow what it shows, not what the run changed.
  const changes = useInfiniteQuery({
    ...cursorQueryOptions(auditLog.list, {
      runId: record.id,
      limit: CHANGES_PAGE_SIZE,
    }),
    enabled: hydrated && !!session.data?.user,
  });
  const hasEntries =
    changes.data?.pages.some((page) => page.entries.length > 0) ?? false;
  const retry = () => void changes.refetch();
  useReportSectionLoad(
    place,
    hasEntries
      ? // The list keeps what it loaded and shows a failed refresh itself.
        { state: "ready", hasMore: changes.hasNextPage }
      : changes.isError
        ? { state: "error", error: changes.error, retry }
        : changes.isPending
          ? { state: "pending" }
          : { state: "empty", count: 0 },
  );
  // With nothing loaded, the section's frame shows the failure and its Retry.
  if (changes.isError && !hasEntries) return null;
  return <AuditLogList runId={record.id} limit={CHANGES_PAGE_SIZE} />;
};

/**
 * Folded system and agent log for the Telemetry tab, with a one-line summary
 * of event count and errors.
 */
export function RunSystemLog({ runId }: { runId: string }) {
  const log = useRecordReport("run.import-debug-log", runId);
  const [allLogRows, setAllLogRows] = useState(false);

  const folded = useMemo(
    () => foldLogEntries(logRowsOf(log.blocks)),
    [log.blocks],
  );
  const totalEvents = useMemo(
    () => folded.reduce((sum, { count }) => sum + count, 0),
    [folded],
  );
  const errorCount = useMemo(
    () =>
      folded.reduce(
        (sum, { first, count }) => sum + (first.failed ? count : 0),
        0,
      ),
    [folded],
  );
  const rows = allLogRows ? folded : folded.slice(0, FIRST_LOG_ROWS);
  const hidden = folded.length - rows.length;

  const meta = log.isPending
    ? "Loading…"
    : log.error
      ? "Error"
      : totalEvents === 0
        ? "No events"
        : [
            countLabel(totalEvents, "event"),
            errorCount > 0 ? countLabel(errorCount, "error") : null,
          ]
            .filter(Boolean)
            .join(" · ");

  return (
    <Disclosure trace summary="System log" meta={meta}>
      <Stack gap="sm" className="pt-2">
        {log.isPending ? <LoadingLine label="Loading system log…" /> : null}
        {log.error ? (
          <InlineLoadFailure
            error={log.error}
            title="system log"
            onRetry={log.refetch}
          />
        ) : null}
        {!log.isPending && !log.error && rows.length === 0 ? (
          <EmptyState size="inline">
            No system log events recorded for this run.
          </EmptyState>
        ) : null}
        {rows.length > 0 ? (
          <RecordList aria-label="System log events">
            {rows.map(({ first, last, count }) => {
              const { failed } = first;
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
                    <span
                      title={first.event}
                      className="min-w-0 truncate font-mono text-xs"
                    >
                      {first.event}
                    </span>
                  }
                  secondary={
                    <span className="flex min-w-0 flex-wrap gap-x-2">
                      <span className="shrink-0">
                        {SOURCE_LABEL[first.source] ?? first.source}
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
                      {last.at ? <DateDisplay timestamp={last.at} /> : null}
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
            Show {countLabel(hidden, "older log row")}
          </Button>
        ) : null}
        {log.blocks.map((block) =>
          block.kind === "note" ? (
            <Description key={block.text} size="xs">
              {block.text}
            </Description>
          ) : null,
        )}
      </Stack>
    </Disclosure>
  );
}

/**
 * Folded steps and durable operations for the Telemetry tab, each with its
 * state and last error. A kind of run that records neither has no fold.
 */
export function RunWorkStates({ runId }: { runId: string }) {
  const report = useRecordReport("run.diagnostics", runId);
  const count = report.blocks.reduce(
    (sum, block) => sum + (block.kind === "table" ? block.rows.length : 0),
    0,
  );
  if (!report.error && count === 0) return null;
  return (
    <Disclosure
      trace
      summary="Steps and operations"
      meta={report.error ? "Error" : countLabel(count, "item")}
    >
      <div className="pt-2">
        <EntityReportSlot slot="run.diagnostics" id={runId} nested />
      </div>
    </Disclosure>
  );
}
