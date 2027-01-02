import { noPaymentFoundScope } from "@cubby/schemas/no-payment-found";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { purchase } from "~/integrations/tanstack-query/generated/domains/purchase.gen";

import { SpendingPaymentSummary } from "./spending-payment-summary";

const scope = {
  dateFrom: "2031-06-01",
  dateTo: "2031-06-30",
  filters: {
    spendingCategoryParent: testShortcode(
      "spendingCategory",
      "synthetic-parent",
    ),
    funders: [testShortcode("ledgerParty", "synthetic-funder")],
    attributionRole: "funder" as const,
    effectiveHouseholdSplit: true,
  },
};

async function renderSummary(count: number, totalCents: number) {
  const client = new QueryClient();
  client.setQueryData(purchase.noPaymentFound.queryOptions(scope).queryKey, {
    count,
    totalCents,
    orders: [],
  });
  const root = createRootRoute({ component: Outlet });
  const spending = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <SpendingPaymentSummary scope={scope} visible />,
  });
  const purchases = createRoute({
    getParentRoute: () => root,
    path: "/purchases/no-payment-found",
    validateSearch: noPaymentFoundScope,
  });
  const router = createRouter({
    routeTree: root.addChildren([spending, purchases]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

it("opens the exact date, category and party scope represented by the amount", async () => {
  const router = await renderSummary(2, 1853);
  fireEvent.click(
    await screen.findByRole("link", {
      name: "$18.53 from 2 orders with no payment found",
    }),
  );
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/purchases/no-payment-found"),
  );
  expect(router.state.location.search).toEqual(scope);
});

it("shows a plain label when there are no unmatched orders", async () => {
  await renderSummary(0, 0);
  expect(
    await screen.findByText("All orders matched to a payment"),
  ).toBeVisible();
  expect(screen.queryByRole("link")).toBeNull();
});
