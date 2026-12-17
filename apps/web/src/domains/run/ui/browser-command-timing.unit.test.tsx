import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { vi, it, expect } from "vite-plus/test";

import { BrowserRepairRunView } from "./browser-repair-run-detail";

vi.mock("~/domains/browser-companion/ui/chrome-bridge", () => ({
  useChromeBridgeStatus: () => ({ status: null }),
}));

it("shows command timing without requiring a Pi page and keeps older totals", () => {
  const command = {
    source: "Member" as const,
    host: "shop.example",
    deviceLabel: null,
    kind: "read" as const,
    status: "completed" as const,
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "completed",
          startedAt: "2026-11-01T00:00:00Z",
          endedAt: "2026-11-01T00:00:03Z",
        })}
        browserState={fromPartial({
          stage: "completed",
          visitedPages: [],
          browserCommands: [
            { ...command, pageRef: "first", elapsedMs: 2000, pickupMs: 200 },
            { ...command, pageRef: "second", elapsedMs: 1200 },
          ],
        })}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText(/Evidence ·/));
  expect(screen.getByText(/200ms to claim · 1.8s to report/)).toBeTruthy();
  expect(screen.getByText(/1.2s total/)).toBeTruthy();
});
