import type {
  ProjectReportDraftKind,
  ProjectReportEstimate,
  ProjectReportOut,
} from "@cubby/schemas/project-report";
import { TRADE_LABELS } from "@cubby/schemas/task-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { ReactNode } from "react";

import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import { ExternalLinkText } from "~/ui/primitives/external-link";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { money, moneyRange } from "./report-parts";

/** Where every figure comes from, and how to redo or undo the drafted parts. */
export function EvidenceSection({
  report,
  expenseCount,
  taskCount,
  actions,
  onUndo,
}: {
  report: ProjectReportOut;
  expenseCount: number;
  taskCount: number;
  actions: ReactNode;
  onUndo: (kind: ProjectReportDraftKind, revision: number) => void;
}) {
  const { outline, estimate, comparison } = report;
  const labor = outline?.content.labor;
  const drafts = [
    ...(outline
      ? [{ kind: "outline" as const, name: "Phases", ...outline }]
      : []),
    ...(estimate
      ? [{ kind: "estimate" as const, name: "Hands-off estimate", ...estimate }]
      : []),
  ];
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <ul className="m-0 flex max-w-[68ch] list-disc flex-col gap-2 pl-5 text-base text-pretty text-foreground-secondary">
        <li>
          Paid figures come from {countLabel(expenseCount, "expense")} in the
          ledger, with tax and shipping spread over the items they were charged
          on
          {taskCount > 0
            ? `, and dates from ${countLabel(taskCount, "task")}`
            : ""}
          . Trade and month totals are exact.
        </li>
        {outline ? (
          <li>
            Phase totals are an allocation. A phase claims the spend of its
            trades, by date when several phases share a trade. Its hands-off
            price includes any appliances and furniture at their real cost.
            {report.unphased !== 0
              ? ` ${money(report.unphased)} belongs to no phase.`
              : ""}
          </li>
        ) : null}
        {comparison ? (
          <li>
            The comparison counts {money(comparison.paid)} of the spend: the
            trades that were priced, plus appliances and furniture at their real
            cost on both sides.
            {comparison.uncovered.length > 0
              ? ` Left out because nobody priced them: ${comparison.uncovered.map((row) => `${row.label} ${money(row.net)}`).join(", ")}.`
              : ""}
          </li>
        ) : null}
        {report.unphasedHandsOff ? (
          <li>
            {money(report.unphasedHandsOff.likely)} of the estimate names no
            current phase, so it appears only by trade.
          </li>
        ) : null}
        {labor ? (
          <li>
            Your own labor is estimated at {formatCount(labor.hoursLow)} to{" "}
            {formatCount(labor.hoursHigh)} hours and is never counted as spend.{" "}
            {labor.basis}
          </li>
        ) : null}
        {estimate?.content.caveats.map((caveat) => (
          <li key={caveat}>{caveat}</li>
        ))}
      </ul>
      {estimate ? <EstimateLines estimate={estimate.content} /> : null}
      <SourceList report={report} />
      {drafts.length > 0 ? (
        <ul className="m-0 flex list-none flex-col p-0 text-sm print:hidden">
          {drafts.map((draft) => (
            <li
              key={draft.kind}
              className="flex flex-wrap items-center gap-x-3 border-t border-hairline-soft py-1.5"
            >
              <span>{draft.name}</span>
              <span className="text-muted-foreground">
                Revision {draft.revision}, saved{" "}
                {formatInstant(draft.savedAt, "monthDay")}
              </span>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                aria-label={`Undo ${draft.name.toLocaleLowerCase()} revision ${draft.revision}`}
                onClick={() => onUndo(draft.kind, draft.revision)}
              >
                Undo
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-2 print:hidden">{actions}</div>
    </div>
  );
}

function EstimateLines({ estimate }: { estimate: ProjectReportEstimate }) {
  return (
    <Disclosure
      keepFolded
      summary={`How each price was reached (${countLabel(estimate.lines.length, "line")})`}
    >
      <div className="flex flex-col gap-3 pt-2">
        <p className="text-sm text-muted-foreground">
          Priced for {estimate.basis.location}, {estimate.basis.pricedAsOf}.{" "}
          {estimate.basis.notes}
        </p>
        <StaticTable
          aria-label="Estimate lines"
          rows={estimate.lines}
          rowKey={(line, index) => `${line.trade}-${index}`}
          className="text-sm"
          columns={[
            {
              id: "what",
              header: "Work",
              cellClassName: "min-w-40 align-top whitespace-normal",
              cell: (line) => (
                <>
                  {line.description}
                  <span className="block text-xs text-muted-foreground">
                    {TRADE_LABELS[line.trade]}
                    {line.quantity
                      ? `, ${formatCount(line.quantity)} ${line.unit ?? ""}`
                      : ""}
                  </span>
                </>
              ),
            },
            {
              id: "likely",
              header: "Likely",
              numeric: true,
              cellClassName: "align-top",
              cell: (line) => money(line.likely),
            },
            {
              id: "materials",
              header: "Of which materials",
              numeric: true,
              hidden: estimate.lines.every((line) => line.materials === null),
              cellClassName: "align-top",
              cell: (line) =>
                line.materials === null ? "–" : money(line.materials),
            },
            {
              id: "range",
              header: "Range",
              numeric: true,
              cellClassName: "align-top whitespace-nowrap",
              cell: (line) => moneyRange(line),
            },
            {
              id: "why",
              header: "Reasoning",
              cellClassName:
                "min-w-64 align-top text-xs whitespace-normal text-foreground-secondary",
              cell: (line) => line.reasoning,
            },
          ]}
        />
        <p className="max-w-[68ch] text-sm text-foreground-secondary">
          General contractor markup of {estimate.gcMarkup.likely}% (
          {estimate.gcMarkup.low}% to {estimate.gcMarkup.high}%).{" "}
          {estimate.gcMarkup.reasoning}
        </p>
      </div>
    </Disclosure>
  );
}

function SourceList({ report }: { report: ProjectReportOut }) {
  const seen = new Set<string>();
  const sources = [
    ...(report.outline?.content.sources ?? []),
    ...(report.estimate?.content.sources ?? []),
  ].filter((source) => {
    const key = source.url ?? source.label;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (sources.length === 0) return null;
  return (
    <Disclosure keepFolded summary={countLabel(sources.length, "source")}>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 pt-2 text-sm">
        {sources.map((source) => (
          <li key={source.url ?? source.label}>
            {source.url ? (
              <ExternalLinkText href={source.url}>
                {source.label}
              </ExternalLinkText>
            ) : (
              source.label
            )}
            {source.note ? (
              <span className="text-muted-foreground"> {source.note}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </Disclosure>
  );
}
