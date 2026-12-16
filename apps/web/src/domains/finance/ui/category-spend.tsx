import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";

import { SpendingCategoryBreakdown } from "~/domains/expense/ui/charts/spending-category-breakdown";
import { householdDaysAgo, householdLocalDate } from "~/lib/household-date";
import { Section } from "~/ui/surfaces/section";

/** The trailing window Insights summarizes; the Ledger holds any other range. */
const WINDOW_DAYS = 90;

/**
 * Net spend per root Spending Category over the last 90 days, from the same
 * `expense.analyze` read the Expenses charts use. A bar opens its rows in the
 * Ledger.
 */
export function CategorySpend() {
  const navigate = useNavigate();
  const filters = useMemo(
    () => ({
      dateFrom: householdDaysAgo(WINDOW_DAYS - 1),
      dateTo: householdLocalDate(),
      future: false as const,
    }),
    [],
  );
  return (
    <Section
      headingAs="h2"
      title="Spending by category"
      caption={`Net spend in the last ${WINDOW_DAYS} days. Select a bar to open its expenses.`}
    >
      <SpendingCategoryBreakdown
        filters={filters}
        onOpenLedger={(filter) =>
          void navigate({
            to: "/finance/expenses",
            search: {
              dateFrom: filters.dateFrom,
              dateTo: filters.dateTo,
              includeSubSpendingCategories: filter.spendingCategory
                ? "false"
                : undefined,
              ...filter,
              view: "table",
            },
          })
        }
      />
    </Section>
  );
}
