import { round2 } from "@cubby/schemas/values/money";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { unpricedExpensesText } from "~/domains/expense/ui/expense-summary-metrics";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCurrency } from "~/lib/number-format";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Section } from "~/ui/surfaces/section";

/** Remainders are disjoint allocation buckets, never synthetic category nodes. */
export function CategorySpendingRemainders({
  entity,
}: {
  entity: "productCategory" | "spendingCategory";
}) {
  const query = useQuery(
    expense.analyze.queryOptions({
      filters: {},
      rowDimension: entity,
      spendingCategoryRollup: entity === "spendingCategory" ? "root" : "none",
    }),
  );
  const data = query.data?.status === "ready" ? query.data : undefined;
  const remainders =
    data?.rows.filter(
      (row) =>
        row.key.startsWith("__") ||
        row.key === "uncategorized" ||
        row.key === "unclassified",
    ) ?? [];
  return (
    <Section
      id="category-spending-coverage"
      title="Spending coverage"
      headingAs="h3"
      caption="All history, including planned. This household-wide coverage is unchanged by the category display filters."
    >
      {query.isPending && <LoadingLine label="Loading spending coverage…" />}
      {query.error && <QueryError query={query} />}
      {query.data?.status === "too_large" && (
        <Description>
          Coverage exceeds the report limit. Open the Ledger to narrow the
          scope.
        </Description>
      )}
      {data && (
        <>
          <Description>
            <Link
              className="text-link underline underline-offset-4"
              to="/finance/expenses"
              // A household total: open on everyone, not Mine.
              search={{ view: "table", filters: "none" }}
            >
              All booked net:{" "}
              {formatCurrency(round2(data.totals.scope.current.net))}
            </Link>
            {data.totals.scope.current.unpricedCount ? (
              <>
                {" · "}
                <span className="text-warning-ink">
                  {unpricedExpensesText({
                    actual: 0,
                    committed: 0,
                    credits: 0,
                    net: data.totals.scope.current.net,
                    count: data.totals.scope.current.count,
                    unpricedCount: data.totals.scope.current.unpricedCount,
                  })}
                </span>
              </>
            ) : null}{" "}
            Parent totals include their children and must not be added together.
          </Description>
          {remainders.length ? (
            <ul className="space-y-1 text-sm">
              {remainders.map((row) => {
                const value = data.cells.find(
                  (cell) => cell.rowKey === row.key,
                )?.current;
                const unpricedNote = value?.unpricedCount
                  ? unpricedExpensesText({
                      actual: 0,
                      committed: 0,
                      credits: 0,
                      net: value.net,
                      count: value.count,
                      unpricedCount: value.unpricedCount,
                    })
                  : null;
                return (
                  <li key={row.key}>
                    <Link
                      className="text-link underline underline-offset-4"
                      to="/finance/expenses"
                      search={{ ...row.filter, view: "table" }}
                    >
                      {row.label} · {formatCurrency(value?.net ?? 0)}
                    </Link>
                    {unpricedNote ? (
                      <span className="ml-1.5 text-xs text-warning-ink">
                        · {unpricedNote}
                      </span>
                    ) : null}
                  </li>
                );
              })}
              <li>
                <Link
                  className="text-link underline underline-offset-4"
                  to="/categories/suggested"
                >
                  Review suggested categories by seller
                </Link>
              </li>
            </ul>
          ) : (
            <Description>
              No spending without category detail in this scope.
            </Description>
          )}
        </>
      )}
    </Section>
  );
}
