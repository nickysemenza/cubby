import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";

import {
  PurchaseHeaderActions,
  ReconcileWorkRecord,
  VendorAccountHeaderActions,
} from "./chrome-actions";

// WorkChecks can load the real header actions first in this shared UI worker.
// Import them with this file's mocks and discard the mocked graph afterward.
vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());

const { bridgeStatus, navigate, startRepair, wake } = vi.hoisted(() => ({
  bridgeStatus: vi.fn(),
  navigate: vi.fn(),
  startRepair: vi.fn(),
  wake: vi.fn(),
}));

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the spy observes navigation and the header link draws without mounting a router.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
  Link: ({ to, children }: { to: string; children: ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the spy observes the repair call without a server.
vi.mock("~/integrations/tanstack-query/generated/domains/run.gen", () => ({
  run: { startRepair: { call: startRepair } },
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the stub stands in for the browser extension bridge.
vi.mock("./chrome-bridge", () => ({
  captureUrlWithChrome: vi.fn(),
  useChromeBridgeStatus: () => ({ status: bridgeStatus() }),
  wakeChromeAgentCommands: wake,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- stubs a sibling panel that queries the server.
vi.mock("~/domains/email/ui/import-mail-history", () => ({
  VendorAccountMailHistory: () => null,
  VendorMailHistory: () => null,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- stubs a sibling slot that queries the server.
vi.mock("~/entity/entity-detail/report-slot", () => ({
  PurchaseDetailActions: () => null,
}));

const purchase = {
  id: "purchase_test",
  orderUrl: "https://store.example/orders/test",
} as DetailRecordOf<"purchase">;
const account = { id: "account_test" } as DetailRecordOf<"vendorAccount">;
const runId = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  bridgeStatus.mockReset().mockReturnValue({ connected: true, paused: false });
  wake.mockReset();
  navigate.mockReset().mockResolvedValue(undefined);
  startRepair.mockReset().mockResolvedValue({ runId, created: true });
});

function openReconciliation() {
  fireEvent.click(screen.getByRole("button", { name: "Reconcile now" }));
  return within(screen.getByRole("dialog", { name: /Reconcile/u }));
}

describe("header reconciliation", () => {
  it("routes Vendor work through the member account with the same default", async () => {
    render(
      <ReconcileWorkRecord
        entity="vendor"
        id="VEN-SHP22"
        browserAvailable={false}
      />,
    );
    const dialog = openReconciliation();
    fireEvent.click(
      dialog.getByRole("button", { name: "Start reconciliation" }),
    );
    await waitFor(() =>
      expect(startRepair).toHaveBeenCalledExactlyOnceWith({
        vendorShortcode: "VEN-SHP22",
        mode: "repair",
        reconciliation: { mode: "fill_gaps" },
      }),
    );
  });
  it("defaults a purchase to Fill gaps and opens the run returned by the server", async () => {
    startRepair.mockResolvedValueOnce({ runId, created: false });
    render(<PurchaseHeaderActions record={purchase} />);
    const dialog = openReconciliation();

    expect(dialog.getByRole("radio", { name: "Fill gaps" })).toBeChecked();
    expect(dialog.queryByRole("textbox", { name: "From" })).toBeNull();
    expect(dialog.queryByRole("textbox", { name: "To" })).toBeNull();
    fireEvent.click(
      dialog.getByRole("button", { name: "Start reconciliation" }),
    );

    expect(startRepair).toHaveBeenCalledExactlyOnceWith({
      purchaseShortcode: purchase.id,
      mode: "repair",
      url: purchase.orderUrl,
      reconciliation: { mode: "fill_gaps" },
    });
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledExactlyOnceWith({
        to: `/runs/${runId}`,
      }),
    );
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("submits an explicitly selected Refresh all with inclusive account dates", async () => {
    render(<VendorAccountHeaderActions record={account} />);
    const dialog = openReconciliation();
    const radio = dialog.getByRole("radio", { name: "Refresh all" });
    expect(radio).not.toBeChecked();
    const included = dialog.getByRole("checkbox", {
      name: "Use included credits and plan only",
    });
    expect(included).not.toBeChecked();
    fireEvent.click(included);
    fireEvent.click(radio);
    expect(dialog.getByText(/excludes orders without a date/u)).toBeVisible();
    fireEvent.change(dialog.getByRole("textbox", { name: "From" }), {
      target: { value: "2026-02-28" },
    });
    fireEvent.change(dialog.getByRole("textbox", { name: "To" }), {
      target: { value: "2026-02-28" },
    });
    fireEvent.click(
      dialog.getByRole("button", { name: "Start reconciliation" }),
    );

    expect(startRepair).toHaveBeenCalledExactlyOnceWith({
      includedOnly: true,
      vendorAccountShortcode: account.id,
      mode: "repair",
      reconciliation: {
        mode: "refresh_all",
        from: "2026-02-28",
        to: "2026-02-28",
      },
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["2026-02-30", "", "Enter a valid From date"],
    [
      "2026-03-01",
      "2026-02-28",
      "The From date must be on or before the To date",
    ],
  ])("shows a validation error for %s through %s", async (from, to, error) => {
    render(<VendorAccountHeaderActions record={account} />);
    const dialog = openReconciliation();
    fireEvent.change(dialog.getByRole("textbox", { name: "From" }), {
      target: { value: from },
    });
    fireEvent.change(dialog.getByRole("textbox", { name: "To" }), {
      target: { value: to },
    });
    fireEvent.click(
      dialog.getByRole("button", { name: "Start reconciliation" }),
    );

    expect(await dialog.findByRole("alert")).toHaveTextContent(error);
    expect(startRepair).not.toHaveBeenCalled();
  });

  it("shows a start failure and leaves the dialog available to retry", async () => {
    startRepair.mockRejectedValueOnce(new Error("Chrome session expired."));
    render(<PurchaseHeaderActions record={purchase} />);
    const dialog = openReconciliation();
    fireEvent.click(
      dialog.getByRole("button", { name: "Start reconciliation" }),
    );

    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Chrome session expired.",
    );
    expect(
      dialog.getByRole("button", { name: "Start reconciliation" }),
    ).toBeEnabled();
    expect(wake).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([null, { connected: false }, { connected: true, paused: true }])(
    "starts from saved evidence without waking an unavailable browser (%j)",
    async (status) => {
      bridgeStatus.mockReturnValue(status);
      render(<PurchaseHeaderActions record={purchase} />);
      const dialog = openReconciliation();
      expect(dialog.getByText(/saved evidence/u)).toBeVisible();
      fireEvent.click(
        dialog.getByRole("button", { name: "Start reconciliation" }),
      );
      await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
      expect(startRepair).toHaveBeenCalledTimes(1);
      expect(wake).not.toHaveBeenCalled();
    },
  );
});
