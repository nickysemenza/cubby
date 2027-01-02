import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * Legacy route kept as a clean redirect into the unified Finance › Spending
 * workbench (which includes Anomalies, Category Trends, Vendors, YTD, and Flow).
 */
export const Route = createFileRoute("/_authenticated/finance/insights")({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      to: "/finance/spending",
      search: { tab: "anomalies" },
      replace: true,
    });
  },
});
