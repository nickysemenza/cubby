import type { ExpenseAnalyticsOut } from "@cubby/schemas/project";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import {
  MoneyTimeline,
  type MoneyMonth,
} from "~/domains/finance/ui/money-timeline";
import { monthLabel } from "~/domains/project/ui/project-formatting";
import { shiftPlainDate, shiftPlainDateMonths } from "~/lib/household-date";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { ChartCard, type ChartRowsDatum } from "~/ui/data-ink/chart-card";

import { postingMonths } from "./charts/posting-months";

export function ExpenseTimeline({
  data,
  projectId,
  linked = false,
}: {
  data: ExpenseAnalyticsOut;
  projectId?: string;
  linked?: boolean;
}) {
  const months = useMemo(() => {
    const rows: MoneyMonth[] = [];
    const totals = new Map(
      data.cumulative.map((row) => [row.month, row.cumulativeNet]),
    );
    let running = 0;
    for (const { month, row } of postingMonths(data.monthly)) {
      if (!row) {
        rows.push({ month, value: null, running, details: [] });
        continue;
      }
      const dateFrom = row.month + "-01";
      const next = shiftPlainDateMonths(dateFrom, 1);

      running = totals.get(row.month) ?? running;
      rows.push({
        month: row.month,
        value: row.net,
        running,
        details: [
          { label: "Recorded charges", amount: row.actual },
          { label: "Committed", amount: row.committed },
          { label: "Credits", amount: -row.credits },
        ],
        evidence: projectId ? (
          <Link
            className="inline-block py-1 text-link hover:underline"
            to="/finance/expenses"
            search={{
              project: projectId,
              view: "table",
              dateFrom,
              dateTo: shiftPlainDate(next, -1),
            }}
          >
            Open expenses · {formatCount(row.count)}
          </Link>
        ) : null,
      });
    }
    return rows;
  }, [data, projectId]);
  const rows = useMemo<ChartRowsDatum[]>(
    () =>
      months.map((m) => ({
        key: m.month,
        label: monthLabel(m.month),
        value: m.value,
        detail:
          m.running !== null
            ? `Running ${formatCurrency(m.running)}`
            : undefined,
      })),
    [months],
  );
  const difference = data.summary.net - (months.at(-1)?.running ?? 0);
  return (
    <ChartCard
      rows={rows}
      rowsLabel="Monthly net spend"
      formatValue={(value) => formatCurrency(value, 2, { fixedCents: true })}
      total={data.summary.net}
      footer={
        <p className="my-0 text-xs text-muted-foreground">
          Posting dates · Includes commitments. Blank months have no entries.
          {Math.abs(difference) >= 0.005 &&
            " Outside the dated series: " + formatCurrency(difference) + "."}
        </p>
      }
    >
      <MoneyTimeline months={months} linked={linked} />
    </ChartCard>
  );
}
