import type { ProjectReportOut } from "@cubby/schemas/project-report";
import { cn } from "cn";
import type { ReactNode } from "react";

import type { SunroomPattern } from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import {
  ChartInlineLegend,
  LineSwatch,
  patternFill,
} from "~/ui/data-ink/chart-card";

import { hireOutRows } from "./report-figures";
import { ESTIMATE_COLOR, money, moneyRange, PAID_COLOR } from "./report-parts";

type Comparison = NonNullable<ProjectReportOut["comparison"]>;

/** The chart's answer in words, so the bars only have to back it up. */
export const hireOutLead = ({ paid, direct, savedAfterTools }: Comparison) =>
  `You paid ${money(paid)}. Hiring someone for each trade may have cost about ${money(direct.likely)}, which is ${money(Math.abs(savedAfterTools.likely))} ${savedAfterTools.likely < 0 ? "less" : "more"}.`;

interface Segment {
  value: number;
  color: string;
  pattern?: SunroomPattern;
}

const paidPart = (value: number): Segment => ({ value, color: PAID_COLOR });
const extraPart = (value: number): Segment => ({
  value,
  color: ESTIMATE_COLOR,
  pattern: "dots",
});
const markupPart = (value: number): Segment => ({
  value,
  color: ESTIMATE_COLOR,
  pattern: "hatch",
});

/** Segments laid end to end from one shared zero line. */
function StackedBar({
  segments,
  scale,
  marker,
}: {
  segments: readonly Segment[];
  scale: number;
  /** A line across the bar, where the hired price falls short of it. */
  marker?: number;
}) {
  const share = (value: number) => `${(Math.max(0, value) / scale) * 100}%`;
  return (
    <span aria-hidden className="relative flex h-5 min-w-0">
      {segments.map(({ value, color, pattern }) =>
        value > 0 ? (
          <span
            key={`${color}-${pattern ?? "solid"}`}
            className="min-w-0.5 rounded-[3px] border-r-2 border-transparent bg-clip-padding [print-color-adjust:exact]"
            style={{ width: share(value) }}
          >
            <span
              className="block h-full rounded-[3px] [print-color-adjust:exact]"
              style={patternFill(color, pattern)}
            />
          </span>
        ) : null,
      )}
      {marker === undefined ? null : (
        <span
          className="absolute -inset-y-1 w-0.5 bg-foreground [print-color-adjust:exact]"
          style={{ left: share(marker) }}
        />
      )}
    </span>
  );
}

function TotalRow({
  label,
  detail,
  value,
  children,
}: {
  label: string;
  detail?: ReactNode;
  value: number;
  children: ReactNode;
}) {
  return (
    <li className="grid break-inside-avoid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 @2xl:grid-cols-[13rem_minmax(0,1fr)_7rem]">
      <span className="flex min-w-0 flex-col">
        <span className="text-sm font-medium">{label}</span>
        {detail ? (
          <span className="text-xs text-muted-foreground">{detail}</span>
        ) : null}
      </span>
      <span className="text-right font-mono text-base font-medium tabular-nums @2xl:order-last">
        {money(value)}
      </span>
      <span className="col-span-2 @2xl:col-span-1">{children}</span>
    </li>
  );
}

/** What was paid against what hiring it out may have cost, in total and by trade. */
export function HireOutCost({ report }: { report: ProjectReportOut }) {
  const comparison = report.comparison!;
  const { paid, direct, gcMarkup, withGc } = comparison;
  const rows = hireOutRows(report);
  const totalScale = Math.max(1, paid, direct.likely, withGc.likely);
  const tradeScale = Math.max(
    1,
    ...rows.flatMap((row) => [row.paid, row.hired]),
  );
  // The solid part never runs past the price the bar stands for.
  const toDirect = [
    paidPart(Math.min(paid, direct.likely)),
    extraPart(direct.likely - Math.max(0, paid)),
  ];
  const overpaid = rows.some((row) => row.paid > row.hired);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="flex min-w-0 flex-col gap-4">
        <ChartInlineLegend
          className="pt-0"
          items={[
            { key: "paid", label: "What you paid", color: PAID_COLOR },
            {
              key: "extra",
              label: "Extra if hired out, estimated",
              color: ESTIMATE_COLOR,
              pattern: "dots",
            },
            {
              key: "markup",
              label: "General contractor markup, estimated",
              color: ESTIMATE_COLOR,
              pattern: "hatch",
            },
          ]}
        />
        <ol className="m-0 flex list-none flex-col gap-4 p-0">
          <TotalRow label="You paid" value={paid}>
            <StackedBar scale={totalScale} segments={[paidPart(paid)]} />
          </TotalRow>
          <TotalRow
            label="Hiring each trade"
            detail={moneyRange(direct)}
            value={direct.likely}
          >
            <StackedBar scale={totalScale} segments={toDirect} />
          </TotalRow>
          <TotalRow
            label="Using a general contractor"
            detail={moneyRange(withGc)}
            value={withGc.likely}
          >
            <StackedBar
              scale={totalScale}
              segments={[...toDirect, markupPart(gcMarkup.likely)]}
            />
          </TotalRow>
        </ol>
      </div>
      {rows.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          <h4 className="text-base font-medium">
            Where the difference comes from
          </h4>
          <TradeRows rows={rows} scale={tradeScale} />
          {overpaid ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <LineSwatch color="var(--foreground)" className="rotate-90" />
              The hired price, where you paid more than it
            </p>
          ) : null}
        </div>
      ) : null}
      <SavingNote report={report} />
    </div>
  );
}

const TRADE_GRID =
  "grid grid-cols-[minmax(0,1fr)_repeat(3,4.75rem)] items-center gap-x-2 @2xl:grid-cols-[13rem_minmax(0,1fr)_repeat(3,5.5rem)] @2xl:gap-x-4";

function TradeRows({
  rows,
  scale,
}: {
  rows: ReturnType<typeof hireOutRows>;
  scale: number;
}) {
  return (
    <div className="min-w-0 text-sm">
      <div
        aria-hidden
        className={cn(TRADE_GRID, "pb-1 text-xs text-muted-foreground")}
      >
        <span className="@2xl:col-span-2">Trade</span>
        <span className="text-right">You paid</span>
        <span className="text-right">Hired out</span>
        <span className="text-right">Difference</span>
      </div>
      <ol className="m-0 list-none p-0">
        {rows.map((row) => {
          const difference = row.hired - row.paid;
          return (
            <li
              key={row.key}
              className={cn(
                TRADE_GRID,
                "break-inside-avoid gap-y-1.5 border-t border-hairline-soft py-2",
              )}
            >
              <span>{row.label}</span>
              <span className="order-last col-span-4 @2xl:order-none @2xl:col-span-1">
                <StackedBar
                  scale={scale}
                  segments={[
                    paidPart(row.paid),
                    extraPart(row.hired - Math.max(0, row.paid)),
                  ]}
                  marker={row.paid > row.hired ? row.hired : undefined}
                />
              </span>
              <Figure label="You paid">{money(row.paid)}</Figure>
              <Figure label="Hired out">{money(row.hired)}</Figure>
              <Figure label="Difference" className="font-medium">
                {difference >= 0.5 ? "+" : ""}
                {money(difference)}
              </Figure>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Figure({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "text-right font-mono text-xs tabular-nums @2xl:text-sm",
        className,
      )}
    >
      <span className="sr-only">{label} </span>
      {children}
    </span>
  );
}

function SavingNote({ report }: { report: ProjectReportOut }) {
  const comparison = report.comparison!;
  const saved = comparison.savedAfterTools;
  const labor = report.outline?.content.labor;
  const unpriced = report.net - comparison.paid;
  const sentences = [
    `The difference could be ${moneyRange(saved)}.`,
    labor && labor.hoursLow > 0 && saved.likely > 0
      ? `The likely figure works out to ${money(saved.likely / labor.hoursHigh)} to ${money(saved.likely / labor.hoursLow)} for each of your estimated ${formatCount(labor.hoursLow)} to ${formatCount(labor.hoursHigh)} hours.`
      : null,
    comparison.tools > 0
      ? `What you paid includes ${money(comparison.tools)} of tools.`
      : null,
    Math.abs(unpriced) >= 1
      ? `The estimate does not cover ${money(unpriced)} of what you paid, so this leaves it out.`
      : null,
    report.committed > 0
      ? `This also leaves out ${money(report.committed)} of planned spend.`
      : null,
  ];
  return (
    <p className="max-w-[64ch] text-base text-pretty text-foreground-secondary">
      {sentences.filter(Boolean).join(" ")}
    </p>
  );
}
