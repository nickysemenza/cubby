import type {
  ProjectReportOut,
  ProjectReportPhase,
} from "@cubby/schemas/project-report";

import { formatCount } from "~/lib/number-format";

import { designBuildPrice, withoutPlanning } from "./report-figures";
import { money, roundedMoney, roundedRange } from "./report-parts";

type Comparison = NonNullable<ProjectReportOut["comparison"]>;

const NAMED_PHASES = 4;

const listed = new Intl.ListFormat("en-US", { type: "conjunction" });

const compared = (difference: number) =>
  `about ${roundedMoney(Math.abs(difference))} ${difference < 0 ? "less" : "more"}`;

type WithoutPlanning = ReturnType<typeof withoutPlanning>;

/**
 * The report's answer. It leads with a general contractor, because that is how
 * most people would hand off a whole project.
 */
const headline = ({ paid, withGc }: Comparison, ownPlans: WithoutPlanning) =>
  ownPlans
    ? `You paid ${money(paid)}. A general contractor may have charged about ${roundedMoney(withGc.likely)} with design, or ${roundedMoney(ownPlans.price.likely)} without it.`
    : `You paid ${money(paid)}. A general contractor may have charged about ${roundedMoney(withGc.likely)}.`;

const contractorDifference = (
  { paid, withGc }: Comparison,
  ownPlans: WithoutPlanning,
) => {
  const whole = `The contractor price is ${compared(withGc.likely - paid)} than you paid.`;
  return ownPlans
    ? `${whole} Leaving design out of both, it is ${compared(ownPlans.price.likely - ownPlans.paid)}. Design here means drawings and any permits, and you paid ${money(ownPlans.planningPaid)} for that.`
    : whole;
};

/** The cheaper way to hand it off: no contractor, and no markup. */
const withoutContractor = ({ paid, direct, gcMarkup }: Comparison) =>
  gcMarkup.likely > 0
    ? `Hiring each trade yourself may have cost about ${roundedMoney(direct.likely)}, which is ${compared(direct.likely - paid)} than you paid.`
    : null;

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
  return `Before contractor markup, the largest differences by phase are ${listed.format(
    named.map(
      ({ name, difference }) => `${name} (${roundedMoney(difference)})`,
    ),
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
  return `You worked an estimated ${formatCount(labor.hoursLow)} to ${formatCount(labor.hoursHigh)} hours. The difference works out to about ${roundedMoney(saved / labor.hoursHigh)} to ${roundedMoney(saved / labor.hoursLow)} for each hour.`;
}

/**
 * The conclusion, straight after the cover. It is written from the current
 * figures, so it cannot fall behind the ledger the way saved prose would.
 */
export function Takeaway({ report }: { report: ProjectReportOut }) {
  const comparison = report.comparison!;
  const { paid, withGc } = comparison;
  const saved = {
    low: withGc.low - paid,
    likely: withGc.likely - paid,
    high: withGc.high - paid,
  };
  const ownPlans = withoutPlanning(report);
  const phases = pricedPhases(report);
  const designBuild = ownPlans ? designBuildPrice(report) : null;
  const points = [
    designBuild === null
      ? null
      : `A high-end design-build firm could be about ${roundedMoney(designBuild)}, with design.`,
    contractorDifference(comparison, ownPlans),
    withoutContractor(comparison),
    largestPhases(phases, saved.likely),
    hiredPhases(phases),
    hourly(report, saved.likely),
    `What you paid comes from your expenses. The contractor price is a rounded estimate, so the difference could be ${roundedRange(saved)}.`,
  ].filter((point) => point !== null);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="max-w-[44ch] font-editorial text-xl/7 text-pretty @2xl:text-2xl/8">
        {headline(comparison, ownPlans)}
      </p>
      <ul className="m-0 flex max-w-[64ch] list-disc flex-col gap-2 pl-5 text-base text-pretty text-foreground-secondary">
        {points.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ul>
    </div>
  );
}
