import type {
  ProjectReportOut,
  ProjectReportPhase,
} from "@cubby/schemas/project-report";

import { formatCount } from "~/lib/number-format";

import { money, moneyRange } from "./report-parts";

type Comparison = NonNullable<ProjectReportOut["comparison"]>;

const NAMED_PHASES = 4;

const listed = new Intl.ListFormat("en-US", { type: "conjunction" });

/** The report's answer in one sentence. */
const headline = ({ paid, direct, savedAfterTools }: Comparison) =>
  `You paid ${money(paid)}. Hiring someone for each trade may have cost about ${money(direct.likely)}, which is ${money(Math.abs(savedAfterTools.likely))} ${savedAfterTools.likely < 0 ? "less" : "more"}.`;

interface PricedPhase {
  phase: ProjectReportPhase;
  paid: number;
  hired: number;
}

function pricedPhases(report: ProjectReportOut): PricedPhase[] {
  return (report.outline?.content.phases ?? []).flatMap((phase) => {
    const spend = report.phases.find(({ key }) => key === phase.key);
    return spend?.handsOff
      ? [{ phase, paid: spend.net, hired: spend.handsOff.likely }]
      : [];
  });
}

/** The phases that set the difference, largest first. */
function largestPhases(phases: readonly PricedPhase[], saved: number) {
  const named = phases
    .map(({ phase, paid, hired }) => ({
      name: phase.name,
      difference: hired - paid,
    }))
    .filter(({ difference }) => difference >= 0.5)
    .sort((a, b) => b.difference - a.difference)
    .slice(0, NAMED_PHASES);
  if (saved <= 0 || named.length === 0) return null;
  return `The largest differences by phase are ${listed.format(
    named.map(({ name, difference }) => `${name} (${money(difference)})`),
  )}.`;
}

/** What the hired crews charged beside the estimate for the same phases. */
function hiredPhases(phases: readonly PricedPhase[]) {
  const hired = phases.filter(({ phase }) => phase.workedBy === "hired");
  if (hired.length === 0) return null;
  const total = (key: "paid" | "hired") =>
    money(hired.reduce((sum, row) => sum + row[key], 0));
  return `You hired out ${listed.format(hired.map(({ phase }) => phase.name))}. You paid ${total("paid")} for that work, and the estimate for it is ${total("hired")}.`;
}

function hourly(report: ProjectReportOut, saved: number) {
  const labor = report.outline?.content.labor;
  if (!labor || labor.hoursLow <= 0 || saved <= 0) return null;
  return `You worked an estimated ${formatCount(labor.hoursLow)} to ${formatCount(labor.hoursHigh)} hours. The difference works out to ${money(saved / labor.hoursHigh)} to ${money(saved / labor.hoursLow)} for each hour.`;
}

/**
 * The conclusion, straight after the cover. It is written from the current
 * figures, so it cannot fall behind the ledger the way saved prose would.
 */
export function Takeaway({ report }: { report: ProjectReportOut }) {
  const comparison = report.comparison!;
  const saved = comparison.savedAfterTools;
  const phases = pricedPhases(report);
  const points = [
    largestPhases(phases, saved.likely),
    hiredPhases(phases),
    hourly(report, saved.likely),
    `What you paid comes from your expenses. The hired-out prices are estimates, so the difference could be ${moneyRange(saved)}.`,
  ].filter((point) => point !== null);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="max-w-[44ch] font-editorial text-xl/7 text-pretty @2xl:text-2xl/8">
        {headline(comparison)}
      </p>
      <ul className="m-0 flex max-w-[64ch] list-disc flex-col gap-2 pl-5 text-base text-pretty text-foreground-secondary">
        {points.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ul>
    </div>
  );
}
