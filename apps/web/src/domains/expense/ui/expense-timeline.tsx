import type { ExpenseAnalyticsOut } from "@cubby/schemas/project";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import {
  MoneyTimeline,
  type MoneyMonth,
} from "~/domains/finance/ui/money-timeline";
import { shiftPlainDate, shiftPlainDateMonths } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";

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
            Open expenses · {row.count}
          </Link>
        ) : null,
      });
    }
    return rows;
  }, [data, projectId]);
  const difference = data.summary.net - (months.at(-1)?.running ?? 0);
  return (
    <>
      <MoneyTimeline months={months} linked={linked} />
      <p className="my-0 text-xs text-muted-foreground">
        Posting dates · Includes commitments. Blank months have no entries.
        {Math.abs(difference) >= 0.005 &&
          " Outside the dated series: " + formatCurrency(difference) + "."}
      </p>
    </>
  );
}
