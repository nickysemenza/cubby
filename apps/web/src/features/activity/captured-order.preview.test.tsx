import "~/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { it, expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";

import { CapturedOrder } from "./captured-order";
it("shows the payment split before a purchase exists", async () => {
  const orderId = "111-0000000-0000001";
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const data = {
    receipt: {
      merchant: "Amazon",
      orderedAt: "2026-01-15",
      receivedAt: "2026-01-16T10:00:00Z",
      total: 25,
      giftCardApplied: 25,
      legacyGift: false,
      giftHold: null,
      refunds: [
        {
          amount: 12,
          posted: true,
          reference: "credit-1",
          creditedAt: "2026-01-18",
        },
      ],
      lines: [
        {
          lineId: "a",
          title:
            "Long grain basmati rice, aged and naturally aromatic, 4 lb bag",
          kind: "principal",
          amount: 25,
          quantity: 1,
          productUrl: null,
          imageUrl: null,
        },
      ],
    },
    outcome: null,
    summary: null,
    shipments: [],
    emails: 3,
    pageEvidence: [
      {
        kind: "product" as const,
        orderId,
        asin: "B000000001",
        brand: "Example",
        title: "Test rice",
      },
      {
        kind: "shipment" as const,
        orderId,
        tracking: "TEST123456",
        status: "in_transit" as const,
      },
      {
        kind: "return" as const,
        orderId,
        reference: "RET12345",
        status: "started" as const,
      },
      {
        kind: "gift_card" as const,
        orderId,
        reference: "ACT12345",
        amount: 12,
        occurredAt: "2026-01-18",
      },
    ],
  };
  const options = work.capturedOrder.queryOptions({ orderId });
  vi.spyOn(work.capturedOrder, "queryOptions").mockReturnValue({
    ...options,
    queryFn: async () => data,
  });
  const view = render(
    <QueryClientProvider client={client}>
      <main className="p-4">
        <CapturedOrder orderId={orderId} />
      </main>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Waiting for a Purchase link")).toBeVisible();
  expect(screen.getByText("Product page · Example")).toBeVisible();
  expect(screen.getByText("Package · in transit")).toBeVisible();
  expect(screen.getByText("Return · started")).toBeVisible();
  expect(screen.getByText(/Gift card activity/)).toBeVisible();
  expect(screen.getByText("$0.00")).toBeVisible();
  expect(
    screen.getByRole("link", { name: /Open original/ }).getAttribute("href"),
  ).toContain(orderId);
  for (const width of [375, 1440])
    for (const theme of ["dark", "light"]) {
      document.documentElement.dataset.theme = theme;
      await page.viewport(width, 900);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      expect(screen.getByText("Gift card applied")).toBeVisible();
    }
  vi.restoreAllMocks();
  view.unmount();
  client.clear();
});
