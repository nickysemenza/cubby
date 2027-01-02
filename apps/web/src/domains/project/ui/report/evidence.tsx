import type {
  ProjectReportDraftKind,
  ProjectReportEstimate,
  ProjectReportOut,
} from "@cubby/schemas/project-report";
import { TRADE_LABELS } from "@cubby/schemas/task-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { ReactNode } from "react";

import { formatInstant } from "~/lib/date-format";
import { formatUnits } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import { ExternalLinkText } from "~/ui/primitives/external-link";
import { NoneValue } from "~/ui/primitives/none-value";
import { Spinner } from "~/ui/primitives/spinner";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { money, moneyRange } from "./report-parts";

/** Where every figure comes from, and how to redo or undo the drafted parts. */
export function EvidenceSection({
  report,
  expenseCount,
  taskCount,
  actions,
  pendingUndoKind = null,
  onUndo,
}: {
  report: ProjectReportOut;
  expenseCount: number;
  taskCount: number;
  actions: ReactNode;
  pendingUndoKind?: ProjectReportDraftKind | null;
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
          Cubby adds up {countLabel(expenseCount, "expense")} to get the paid
          figures. It spreads tax and shipping over the items on each order.
          {taskCount > 0
            ? ` ${countLabel(taskCount, "task")} supplied dates.`
            : ""}{" "}
          Trade and month totals are exact.
        </li>
        {outline ? (
          <li>
            Phase totals are approximate. Cubby assigns each expense to a phase
            by its trade, then by its date when several phases share that trade.
            A phase&apos;s hands-off price includes its appliances and furniture
            at the price you paid.
            {report.unphased !== 0
              ? ` ${money(report.unphased)} is not in any phase.`
              : ""}
          </li>
        ) : null}
        {comparison ? (
          <li>
            The comparison covers {money(comparison.paid)} of what you paid.
            That is every trade with an estimate, plus appliances and furniture.
            Appliances and furniture cost the same on both sides.
            {comparison.uncovered.length > 0
              ? ` The estimate has no price for these trades: ${comparison.uncovered.map((row) => `${row.label} ${money(row.net)}`).join(", ")}.`
              : ""}
          </li>
        ) : null}
        {report.unphasedHandsOff ? (
          <li>
            {money(report.unphasedHandsOff.likely)} of the estimate is not tied
            to a phase, so it appears only in the trade totals.
          </li>
        ) : null}
        {labor ? (
          <li>
            Your own labor is estimated at {formatUnits(labor.hoursLow)} to{" "}
            {formatUnits(labor.hoursHigh)} hours. Cubby does not count it as
            spend. {labor.basis}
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
                disabled={pendingUndoKind !== null}
                aria-label={`Undo ${draft.name.toLocaleLowerCase()} revision ${draft.revision}`}
                onClick={() => onUndo(draft.kind, draft.revision)}
              >
                {pendingUndoKind === draft.kind ? (
                  <>
                    <Spinner size="sm" />
                    Undoing…
                  </>
                ) : (
                  "Undo"
                )}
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
          columns={(col) => [
            {
              id: "what",
              header: "Work",
              cellClassName: "min-w-40 align-top whitespace-normal",
              cell: (line) => (
                <>
                  {line.description}
                  <span className="block text-xs text-muted-foreground">
                    {TRADE_LABELS[line.trade]}
                    {line.quantity !== null
                      ? `, ${formatUnits(line.quantity)}${line.unit ? ` ${line.unit}` : ""}`
                      : ""}
                  </span>
                </>
              ),
            },
            col.number("Likely", (line) => money(line.likely), {
              cellClassName: "align-top",
            }),
            {
              id: "materials",
              header: "Of which materials",
              numeric: true,
              hidden: estimate.lines.every((line) => line.materials === null),
              cellClassName: "align-top",
              cell: (line) =>
                line.materials === null ? <NoneValue /> : money(line.materials),
            },
            col.number("Range", (line) => moneyRange(line), {
              cellClassName: "align-top whitespace-nowrap",
            }),
            col.text("Reasoning", (line) => line.reasoning, {
              cellClassName:
                "min-w-64 align-top text-xs whitespace-normal text-foreground-secondary",
            }),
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
