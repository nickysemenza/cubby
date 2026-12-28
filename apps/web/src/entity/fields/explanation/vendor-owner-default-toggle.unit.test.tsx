import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";

import { VendorOwnerDefaultToggle } from "./vendor-owner-default-toggle";

function renderWithQuery(ui: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

describe("VendorOwnerDefaultToggle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("toggles inventoryOwnerDefaultEnabled off and supports guarded undo", async () => {
    const calls: unknown[] = [];
    const undoReceipt = {
      vendorAccountId: "VACCT-SYN3",
      enabled: true,
      expectedEnabled: false,
      expectedLedgerPartyId: "LPY-SYN3",
      expectedUpdatedAt: "2026-12-28T05:00:00.000Z",
    };
    vi.spyOn(
      inventory.setVendorAccountOwnerDefault,
      "mutationOptions",
    ).mockReturnValue({
      mutationFn: async (input: unknown) => {
        calls.push(input);
        return calls.length === 1
          ? {
              message:
                "Stopped defaulting owner from Synthetic Supply · Member",
              undo: undoReceipt,
            }
          : {
              message: "Now defaulting owner from Synthetic Supply · Member",
              undo: null,
            };
      },
    } as never);
    let undoAction: (() => void) | undefined;
    const toastSpy = vi
      .spyOn(toast, "success")
      .mockImplementation((_msg, options) => {
        if (
          options &&
          typeof options === "object" &&
          "action" in options &&
          options.action &&
          typeof options.action === "object" &&
          "onClick" in options.action &&
          typeof options.action.onClick === "function"
        ) {
          undoAction = options.action.onClick as () => void;
        }
        return "toast-id";
      });

    renderWithQuery(
      <VendorOwnerDefaultToggle
        accountId="VACCT-SYN3"
        partyId="LPY-SYN3"
        enabled
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Stop defaulting owner from this store",
      }),
    );

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      vendorAccountId: "VACCT-SYN3",
      enabled: false,
      expectedEnabled: true,
      expectedLedgerPartyId: "LPY-SYN3",
    });
    expect(toastSpy).toHaveBeenCalledWith(
      "Stopped defaulting owner from Synthetic Supply · Member",
      expect.objectContaining({
        action: expect.objectContaining({ label: "Undo" }),
      }),
    );
    expect(undoAction).toBeDefined();

    undoAction?.();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual(undoReceipt);
  });

  it("shows the enable label when opted out", () => {
    renderWithQuery(
      <VendorOwnerDefaultToggle
        accountId="VACCT-SYN2"
        partyId="LPY-SYN2"
        enabled={false}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Default owner from this store" }),
    ).toBeTruthy();
  });
});
