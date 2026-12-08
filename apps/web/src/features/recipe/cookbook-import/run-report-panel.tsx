import type { CookbookRunReport } from "@cubby/schemas/cookbook";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { WarningCircleIcon } from "@phosphor-icons/react/dist/csr/WarningCircle";
import { useMemo } from "react";

import { formatMinutesSeconds } from "~/lib/format-duration";
import { formatAiCostSubtotal } from "~/lib/number-format";
import { AiCost } from "~/ui/data-ink/ai-cost";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import type { Fact } from "~/ui/domain/facts";
import {
  type RecordColumn,
  RecordDetail,
  RecordDot,
  RecordList,
  RecordRow,
} from "~/ui/domain/record-list";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  type ChunkRow,
  reportCalls,
  reportEscalation,
  reportUnresolvedRefs,
  troubledChunks,
} from "./run-report-view";

/**
 * Where a run fell short, and what to do about it.
 *
 * Two different kinds of trouble share this panel because they share a remedy.
 * A chunk with `status: "failed"` lost its recipes outright; a chunk with flags
 * kept its recipes but the crate is not confident in them (a low amount-parse
 * rate, a truncated response, a title it read as a caption). Separately, the
 * cross-check names titles the table of contents promised and the text never
 * produced. All three are silent in the tree itself — the tree only shows what
 * was found — so they are surfaced here or not at all.
 */
export function FailuresPanel({
  report,
  onRetry,
  canRetry,
}: {
  report: CookbookRunReport;
  onRetry: () => void;
  canRetry: boolean;
}) {
  const troubled = useMemo(() => troubledChunks(report), [report]);
  const missing = report.crosscheck.missing;
  if (troubled.length === 0 && missing.length === 0 && !report.incomplete) {
    return null;
  }
  const failedCount = troubled.filter(
    (chunk) => chunk.status === "failed",
  ).length;

  return (
    <Panel tone="warning" render={<Stack gap="sm" />}>
      <Row align="center" justify="between" gap="sm" wrap>
        <Row
          as="span"
          align="center"
          gap="xs"
          className="text-xs text-warning-ink"
        >
          <WarningCircleIcon className="size-3 shrink-0" />
          {failedCount > 0 &&
            `${countLabel(failedCount, "chunk")} failed — recipes in ${failedCount === 1 ? "it" : "them"} were lost`}
          {failedCount > 0 && troubled.length > failedCount && " · "}
          {troubled.length > failedCount &&
            `${troubled.length - failedCount} flagged`}
          {missing.length > 0 &&
            `${troubled.length > 0 ? " · " : ""}${countLabel(missing.length, "title")} in the contents were not found`}
        </Row>
        {canRetry && (
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            <ArrowCounterClockwiseIcon className="mr-1 size-3" />
            Retry extraction
          </Button>
        )}
      </Row>

      {troubled.length > 0 && (
        <RecordList aria-label="Troubled chunks" columns={CHUNK_COLUMNS}>
          {troubled.map((chunk) => (
            <ChunkRecord key={chunk.id} chunk={chunk} />
          ))}
        </RecordList>
      )}

      {missing.length > 0 && (
        <Description size="xs">
          Not found: {missing.slice(0, 12).join(", ")}
          {missing.length > 12 ? `, +${missing.length - 12} more` : ""}
        </Description>
      )}
    </Panel>
  );
}

const CHUNK_COLUMNS = [
  { id: "lines", label: "Lines" },
  { id: "model", label: "Model" },
  { id: "attempts", label: "Attempts" },
  { id: "flags", label: "Flags" },
] as const satisfies readonly RecordColumn[];

/** One troubled chunk: its outcome as the mark, where it sits and how it ran, and why. */
function ChunkRecord({ chunk }: { chunk: ChunkRow }) {
  const failed = chunk.status === "failed";
  const flags = [...new Set(chunk.flags.map((flag) => flag.flag))];
  const facts: Fact[] = [
    ...(chunk.start !== undefined && chunk.end !== undefined
      ? [
          {
            id: "lines",
            label: "Lines",
            value: `${chunk.start}–${chunk.end}`,
            className: "tabular-nums",
          },
        ]
      : []),
    ...(chunk.final_model
      ? [
          {
            id: "model",
            label: "Model",
            value: chunk.final_model,
            title: chunk.final_model,
            className: "font-mono text-2xs",
          },
        ]
      : []),
    ...(chunk.attempts !== undefined
      ? [
          {
            id: "attempts",
            label: "Attempts",
            value: chunk.attempts,
            className: "tabular-nums",
          },
        ]
      : []),
    ...(flags.length > 0
      ? [
          {
            id: "flags",
            label: "Flags",
            value: flags.join(", "),
            title: flags.join(", "),
            tone: "warning" as const,
            className: "font-mono text-2xs",
          },
        ]
      : []),
  ];
  // A flag's tag is shown inline; anything else the crate wrote on it is kept as raw evidence.
  const diagnostics = chunk.flags.filter(
    (flag) => Object.keys(flag).length > 1,
  );
  return (
    <RecordRow
      leading={
        <RecordDot
          state={
            failed ? "failed" : chunk.flags.length > 0 ? "warning" : "done"
          }
          label={
            failed ? "Failed" : chunk.flags.length > 0 ? "Flagged" : "Done"
          }
        />
      }
      primary={<code className="font-mono text-xs">{chunk.id}</code>}
      facts={facts}
      detail={
        failed || diagnostics.length > 0 ? (
          <>
            {failed ? (
              <p className="text-xs break-words text-destructive">
                Failed — the recipes in this chunk were lost.
              </p>
            ) : null}
            {diagnostics.length > 0 ? (
              <RecordDetail summary="Flag details">
                <pre className="max-h-60 overflow-auto bg-well/30 p-2 font-mono text-2xs break-words whitespace-pre-wrap">
                  {JSON.stringify(diagnostics, null, 2)}
                </pre>
              </RecordDetail>
            ) : null}
          </>
        ) : null
      }
    />
  );
}

/** The whole run, folded away: cost by model, timings, and every call made. */
export function RunReportPanel({ report }: { report: CookbookRunReport }) {
  const calls = useMemo(() => reportCalls(report), [report]);
  const escalation = useMemo(() => reportEscalation(report), [report]);
  const unresolved = useMemo(() => reportUnresolvedRefs(report), [report]);
  const recall = report.crosscheck.recall;

  return (
    <Disclosure
      summary="Run report"
      meta={`${formatAiCostSubtotal(
        report.chargedCost,
        report.chargedUnpricedCount,
        report.count,
        report.chargedComplete,
      )} charged · ${formatMinutesSeconds(report.wall_ms)} · ${countLabel(calls.length, "call")}`}
    >
      <Stack gap="sm" className="border border-border p-2">
        <Description size="xs">
          {report.crosscheck.matched}/{report.crosscheck.nav_titles} contents
          titles matched
          {recall != null && ` · recall ${(recall * 100).toFixed(0)}%`}
          {report.incomplete && " · incomplete"}
          {report.cancelled && " · cancelled"}
          {(report.chargedUnpricedCount > 0 ||
            report.chargedComplete === false) &&
            " · charge subtotal incomplete"}
        </Description>

        <AiCost cost={report} />
        <Description size="xs">
          {report.comparedCalls > 0
            ? formatAiCostSubtotal(report.savings, 0)
            : "Unavailable"}{" "}
          savings · {report.comparedCalls} of {report.count} calls compared
        </Description>
        {report.usage_by_model.length > 0 && (
          <ul className="space-y-0.5 text-2xs text-muted-foreground">
            {report.usage_by_model.map((usage) => (
              <li key={usage.model}>
                <span className="font-mono">{usage.model}</span> ·{" "}
                {countLabel(usage.calls, "call")}
                <AiCost cost={usage} />
              </li>
            ))}
          </ul>
        )}

        {escalation && (
          <Description size="xs">
            Escalated {escalation.from_model} → {escalation.to_model}:{" "}
            {escalation.reason}
            {escalation.flagged_fraction != null &&
              ` (${(escalation.flagged_fraction * 100).toFixed(0)}% flagged)`}
          </Description>
        )}

        {unresolved.length > 0 && (
          <Description size="xs">
            {countLabel(unresolved.length, "unresolved reference")}:{" "}
            {unresolved
              .slice(0, 8)
              .map((ref) => ref.text)
              .join(", ")}
            {unresolved.length > 8 ? `, +${unresolved.length - 8} more` : ""}
          </Description>
        )}

        {calls.length > 0 && (
          <div className="max-h-64 overflow-auto">
            <StaticTable
              className="table-auto"
              rows={calls}
              rowKey={(call, index) => `${call.chunk_id}:${call.seq ?? index}`}
              columns={[
                {
                  id: "column-0",
                  header: "Model",
                  cellClassName: "font-mono text-2xs",
                  cell: (call) => call.model,
                },
                {
                  id: "column-1",
                  header: "Purpose",
                  cellClassName: "text-2xs",
                  cell: (call) => (
                    <>
                      {call.purpose ?? ""}
                      {call.attempt !== undefined && call.attempt > 1
                        ? ` #${call.attempt}`
                        : ""}
                    </>
                  ),
                },
                {
                  id: "column-2",
                  header: "Chunk",
                  cellClassName: "font-mono text-2xs",
                  cell: (call) => call.chunk_id,
                },
                {
                  id: "column-3",
                  header: "Latency",
                  headClassName: "text-right",
                  cellClassName: "text-right text-2xs tabular-nums",
                  cell: (call) =>
                    call.cached
                      ? "cached"
                      : call.latency_ms !== undefined
                        ? `${Math.round(call.latency_ms)}ms`
                        : "",
                },
                {
                  id: "column-4",
                  header: "Status",
                  headClassName: "text-right",
                  cellClassName: "text-right text-2xs tabular-nums",
                  cell: (call) => call.status ?? "",
                },
                {
                  id: "column-5",
                  header: "Charged / standard",
                  headClassName: "text-right",
                  cellClassName: "text-right text-2xs tabular-nums",
                  cell: (call) => <AiCost cost={call} />,
                },
                {
                  id: "column-6",
                  header: "Outcome",
                  cellClassName: "text-2xs",
                  cell: (call) => (
                    <>
                      {call.outcome?.outcome ?? ""}
                      {call.truncated ? " · truncated" : ""}
                    </>
                  ),
                },
              ]}
            />
          </div>
        )}
      </Stack>
    </Disclosure>
  );
}
