import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { invalidateDatabaseChanges } from "~/integrations/tanstack-query/operation-cache";

import { ResearchPickupControls } from "./research-pickup-controls";

function renderControls(client: QueryClient) {
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute({ component: ResearchPickupControls }),
  });
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

it("refreshes a handed-back case when the product gains or loses a PDF", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let hasPdf = false;
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      available: true,
      hasSavedGrant: false,
      enabled: false,
      cases: [
        {
          run: "RUN-ABCDE",
          product: "PRD-ABCDE",
          productName: "Synthetic mixer",
          brand: "Synthetic",
          model: "SYN-10",
          status: "manual",
          historical: false,
          evidenceUrl: null,
          hasPdf,
        },
      ],
    }),
  );
  try {
    renderControls(client);
    const action = "Continue on the product";
    expect(await screen.findByText(action)).toBeTruthy();
    hasPdf = true;
    await act(() =>
      invalidateDatabaseChanges(client, { product: ["PRD-ABCDE"] }),
    );
    expect(request).toHaveBeenCalledTimes(2);
    expect(await screen.findByText(/PDF/i)).toBeTruthy();
    expect(screen.queryByText(action)).toBeNull();
    hasPdf = false;
    await act(() => invalidateDatabaseChanges(client, { image: null }));
    expect(await screen.findByText(action)).toBeTruthy();
    expect(screen.queryByText(/PDF/i)).toBeNull();
  } finally {
    request.mockRestore();
    client.clear();
  }
});

it("keeps candidate and historical links while showing current PDF state", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      available: true,
      hasSavedGrant: true,
      enabled: true,
      cases: [
        {
          run: "RUN-CAND2",
          product: "PRD-CAND2",
          productName: "Synthetic blender",
          brand: "Synthetic",
          model: "SYN-20",
          status: "candidate",
          historical: false,
          evidenceUrl: "https://manuals.example.com/public/manuals/syn-20.pdf",
          hasPdf: true,
        },
        {
          run: "RUN-HSTM3",
          product: "PRD-HSTM3",
          productName: "Synthetic grinder",
          brand: "Synthetic",
          model: "SYN-30",
          status: "candidate",
          historical: true,
          evidenceUrl: "https://manuals.example.com/public/manuals/syn-30.pdf",
          hasPdf: true,
        },
      ],
    }),
  );
  try {
    renderControls(client);
    expect(
      await screen.findByRole("link", { name: "Review candidate manual" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "View historical candidate" }),
    ).toBeTruthy();
    expect(screen.getAllByText(/PDF/i)).toHaveLength(2);
  } finally {
    request.mockRestore();
    client.clear();
  }
});
