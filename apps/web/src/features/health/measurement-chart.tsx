import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { health } from "~/integrations/tanstack-query/generated/domains/health.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { nivoChartTheme } from "~/lib/nivo-theme";
import { formatCount } from "~/lib/number-format";
import { NivoChartCard } from "~/ui/data-ink/nivo-chart-card";
import { ResponsiveLine } from "~/ui/data-ink/nivo-responsive";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";

import { displayValue, displayUnit } from "./measurement-units";

export function MeasurementChart({
  type,
  member,
  active,
}: {
  type: string;
  member?: LedgerPartyShortcode;
  active: boolean;
}) {
  const [days, setDays] = useState(30);
  const result = useQuery({
    ...health.series.queryOptions({ type, member, days }),
    gcTime: 0,
    retry: false,
    refetchInterval: active ? 15000 : false,
  });
  const rawUnit = result.data?.unit ?? null;
  const points = (result.data?.points ?? []).map((p) => ({
    ...p,
    value: displayValue(p.value, rawUnit),
  }));
  const latest = points.at(-1);
  const unit = displayUnit(type, rawUnit);
  const format = (v: number) =>
    [formatCount(v, 2), unit].filter(Boolean).join(" ");
  const today = householdLocalDate();
  const byDay = new Map(points.map((p) => [p.day, p.value]));
  const data = Array.from({ length: days }, (_, i) => {
    const x = shiftPlainDate(today, i - days + 1);
    return { x, y: byDay.get(x) ?? null };
  });
  const values = points.map((p) => p.value);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const pad = (high - low) * 0.12 || Math.abs(low) * 0.02 || 1;
  return (
    <NivoChartCard
      title={latest ? format(latest.value) : "Daily readings"}
      meta={
        latest
          ? formatCalendarDay(latest.day, "dateShort") +
            " · " +
            result.data?.label
          : undefined
      }
      controls={
        <Row gap="xs">
          {[7, 30, 90].map((n) => (
            <Button
              key={n}
              size="sm"
              variant={n === days ? "secondary" : "ghost"}
              aria-pressed={days === n}
              aria-label={n + " days"}
              onClick={() => setDays(n)}
            >
              {n}d
            </Button>
          ))}
        </Row>
      }
      rows={points.map((p) => ({
        key: p.day,
        label: formatCalendarDay(p.day, "dateShort"),
        value: p.value,
        color: "var(--chart-1)",
      }))}
      rowsLabel="Daily measurements"
      formatValue={format}
      total={null}
    >
      {result.isError ? (
        <Button variant="outline" onClick={() => void result.refetch()}>
          Retry chart
        </Button>
      ) : !latest ? (
        <Description>
          {result.isPending ? "Loading chart…" : "No readings in this period."}
        </Description>
      ) : (
        <div className="h-64 min-w-0">
          <ResponsiveLine
            data={[{ id: "Daily reading", data }]}
            theme={nivoChartTheme}
            animate={false}
            margin={{ top: 14, right: 33, bottom: 34, left: 56 }}
            xScale={{ type: "point" }}
            yScale={{
              type: "linear",
              min: low - pad,
              max: high + pad,
              stacked: false,
            }}
            enableGridX={false}
            gridYValues={4}
            colors={["var(--chart-1)"]}
            lineWidth={2}
            pointSize={days === 90 ? 4 : 6}
            pointColor="var(--chart-1)"
            pointBorderColor="var(--card)"
            pointBorderWidth={days === 90 ? 0 : 1}
            useMesh
            axisLeft={{
              tickValues: 4,
              tickSize: 0,
              tickPadding: 8,
              format: (v) => formatCount(Number(v), 2),
            }}
            axisBottom={{
              tickSize: 0,
              tickPadding: 9,
              tickValues: data
                .filter(
                  (_, i) =>
                    i === 0 || i === Math.floor(days / 2) || i === days - 1,
                )
                .map((p) => p.x),
              format: (v) => formatCalendarDay(String(v), "monthDay"),
            }}
            tooltip={({ point }) => (
              <div className="rounded-md border bg-card px-3 py-2 text-sm shadow-sm">
                {formatCalendarDay(String(point.data.x), "dateShort")} ·{" "}
                {format(Number(point.data.y))}
              </div>
            )}
          />
        </div>
      )}
    </NivoChartCard>
  );
}
