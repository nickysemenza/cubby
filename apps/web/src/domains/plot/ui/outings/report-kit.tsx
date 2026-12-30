import type { HowCalculated } from "@cubby/schemas/plot";
import type { EChartsCoreOption } from "echarts/core";
import type { ComponentProps, ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatDecimal } from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartInlineLegendItem,
} from "~/ui/data-ink/chart-card";
import { EChart, type EChartProps } from "~/ui/data-ink/echarts";
import { Badge } from "~/ui/primitives/badge";
import { Panel } from "~/ui/surfaces/panel";

import { HowCalculatedDisclosure } from "./how-calculated-disclosure";

/** One decimal, or a dash when nothing was measured. */
export const decimalOrDash = (value: number | null) =>
  value === null ? "—" : formatDecimal(value, 1);

export const formatMonth = (value: string) =>
  /^\d{4}-\d{2}$/.test(value)
    ? formatCalendarDay(`${value}-01`, "monthYearCompact")
    : value;

export const countStat = (
  label: string,
  count: number,
  context?: ReactNode,
) => ({ label, value: formatCount(count), context });

/** Palette slot (0-based) as a legend color. */
export const paletteColor = (tokens: ChartTokens, slot: number) =>
  tokens.palette[slot] ?? `var(--chart-${slot + 1})`;

type AxisOptions = Record<string, unknown> & { label?: object };

/** Axis and tooltip styling every outing report chart shares. */
export function reportChartStyle(tokens: ChartTokens) {
  const axisLine = { lineStyle: { color: tokens.border } };
  const axisLabel = {
    color: tokens.mutedForeground,
    fontFamily: tokens.fontMono,
    fontSize: 11,
  };
  return {
    axisLine,
    axisName: { color: tokens.mutedForeground, fontSize: 11 },
    tooltip: (trigger: "axis" | "item") => ({
      trigger,
      ...(trigger === "axis" && { axisPointer: { type: "shadow" } }),
      backgroundColor: tokens.card,
      borderColor: tokens.border,
      textStyle: {
        color: tokens.foreground,
        fontFamily: tokens.fontSans,
        fontSize: 12,
      },
    }),
    categoryAxis: (
      data: readonly string[],
      { label, ...extra }: AxisOptions = {},
    ) => ({
      type: "category",
      data,
      axisLine,
      axisLabel: { ...axisLabel, ...label },
      ...extra,
    }),
    valueAxis: ({ label, ...extra }: AxisOptions = {}) => ({
      type: "value",
      splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
      axisLabel: { ...axisLabel, ...label },
      ...extra,
    }),
  };
}

export const stackedBar = (
  stack: string,
  name: string,
  data: readonly number[],
  color: string | undefined,
) => ({ name, type: "bar", stack, data, itemStyle: { color } });

/** A report chart in its card, or `empty` when there is nothing to plot. */
export function ReportChart({
  option,
  ariaLabel,
  height,
  onClick,
  empty,
  legend,
  howCalculated,
  ...card
}: Omit<ComponentProps<typeof ChartCard>, "legend" | "footer" | "children"> & {
  option: EChartsCoreOption;
  ariaLabel: string;
  height: string;
  onClick?: EChartProps["onClick"];
  empty?: string | false;
  legend?: readonly ChartInlineLegendItem[];
  howCalculated?: HowCalculated;
}) {
  return (
    <ChartCard
      {...card}
      legend={legend && <ChartInlineLegend items={legend} />}
      footer={howCalculated && <HowCalculatedDisclosure info={howCalculated} />}
    >
      {empty ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {empty}
        </p>
      ) : (
        <div className={`${height} w-full`}>
          <EChart
            option={option}
            ariaLabel={ariaLabel}
            interactive={onClick !== undefined}
            onClick={onClick}
          />
        </div>
      )}
    </ChartCard>
  );
}

export function ReportNotice({ children }: { children: ReactNode }) {
  return (
    <Panel tone="default" flush className="p-6 text-center">
      <p className="text-sm text-muted-foreground">{children}</p>
    </Panel>
  );
}

export const Tag = (props: Omit<ComponentProps<typeof Badge>, "size">) => (
  <Badge size="xs" {...props} />
);

/** A record pill, or nothing when the report names no record. */
export const RecordRef = ({
  entity,
  record,
}: {
  entity: ComponentProps<typeof EntityRefLink>["entity"];
  record: { id: string; name: string } | null;
}) =>
  record && <EntityRefLink entity={entity} id={record.id} name={record.name} />;

const HIGHLIGHT_CLASS =
  "-mx-2 rounded-md bg-accent/40 px-2 ring-1 ring-accent ring-inset";

/**
 * A titled panel listing report rows. A highlighted row gets the ring, and
 * `children` places the badge it receives.
 */
export function ReportList<Row>({
  title,
  count,
  actions,
  note,
  empty,
  rows,
  rowKey,
  highlightedRowKeys,
  tone = "default",
  className = "",
  emptyClassName = "mt-2",
  listClassName = "mt-2.5 divide-y divide-border",
  rowClassName = "flex flex-wrap items-center justify-between gap-2 py-2",
  children,
}: {
  title: string;
  count?: number;
  actions?: ReactNode;
  note?: ReactNode;
  empty?: string;
  rows: readonly Row[];
  rowKey: (row: Row, index: number) => string;
  highlightedRowKeys?: ReadonlySet<string>;
  tone?: ComponentProps<typeof Panel>["tone"];
  className?: string;
  emptyClassName?: string;
  listClassName?: string;
  rowClassName?: string;
  children: (row: Row, highlightBadge: ReactNode) => ReactNode;
}) {
  const heading = (
    <h3 className="text-sm font-semibold text-foreground-strong">
      {title}
      {count !== undefined && ` (${formatCount(count)})`}
    </h3>
  );
  return (
    <Panel tone={tone} flush className={`p-3.5 ${className}`}>
      {actions === undefined ? (
        heading
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {heading}
          {actions}
        </div>
      )}
      {note}
      {empty && rows.length === 0 ? (
        <p className={`${emptyClassName} text-xs text-muted-foreground`}>
          {empty}
        </p>
      ) : (
        <ul className={listClassName}>
          {rows.map((row, index) => {
            const key = rowKey(row, index);
            const highlighted = highlightedRowKeys?.has(key) ?? false;
            return (
              <li
                key={key}
                data-highlighted={highlighted ? "true" : undefined}
                className={`${rowClassName} text-xs ${highlighted ? HIGHLIGHT_CLASS : ""}`}
              >
                {children(
                  row,
                  highlighted && <Tag variant="info">Highlighted</Tag>,
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
