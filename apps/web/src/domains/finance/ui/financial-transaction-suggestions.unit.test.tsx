import type { MerchantVendorInference } from "@cubby/schemas/financial-transaction";
import type { VendorShortcode } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useForm, useWatch } from "react-hook-form";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import {
  emptyFinancialTransactionForm,
  FinancialTransactionFormFields,
  type FinancialTransactionFormValues,
} from "./financial-transaction-form";

installFeatures();

const suggestion = (
  vendorId: VendorShortcode,
  vendorName: string,
): MerchantVendorInference => ({
  status: "suggested",
  candidates: [
    {
      vendorId,
      vendorName,
      supportingTransactionCount: 2,
      lastSeenDate: "2026-08-20",
    },
  ],
});

const OLD_VENDOR = testShortcode("vendor", "old-suggestion");
const NEW_VENDOR = testShortcode("vendor", "new-suggestion");

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: (() => void) | undefined;

beforeEach(() => {
  harness = createBrowserTestHarness({ clock: { now: 0 } });
});

afterEach(() => {
  restoreDispatch?.();
  harness.dispose();
});

function TestForm() {
  const form = useForm<FinancialTransactionFormValues>({
    defaultValues: {
      ...emptyFinancialTransactionForm,
      accountId: "FAC-2345",
      purchaseId: "PUR-2345",
      merchant: "Old Processor",
    },
  });
  const selectedPurchase = useWatch({
    control: form.control,
    name: "purchaseId",
  });
  return (
    <>
      <FinancialTransactionFormFields form={form} />
      <output data-testid="selected-purchase">{selectedPurchase}</output>
    </>
  );
}

describe("Financial Transaction Vendor suggestions", () => {
  it("debounces Merchant changes, scopes by the new Vendor, and preserves selection", async () => {
    const loadVendorInference = vi.fn(async (merchant: string) =>
      merchant === "New Processor"
        ? suggestion(NEW_VENDOR, "New Supply")
        : suggestion(OLD_VENDOR, "Old Supply"),
    );
    const purchaseRequests: unknown[] = [];
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "financialTransaction.vendorInference") {
        const { merchant } = z.object({ merchant: z.string() }).parse(input);
        return { ok: true, data: await loadVendorInference(merchant) };
      }
      if (operation === "financialTransaction.purchasePaymentState") {
        const { purchaseId } = z
          .object({ purchaseId: z.string() })
          .parse(input);
        return {
          ok: true,
          data: {
            purchaseId,
            revision: "1.synthetic-opening-revision",
            date: "2026-08-20",
            statedTotal: 42,
            expenseCount: 1,
            expenseTotal: 42,
            paymentCount: 0,
            paymentTotal: 0,
          },
        };
      }
      if (operation === "entity.list") {
        const request = z
          .object({ entity: z.string(), filters: z.unknown().optional() })
          .parse(input);
        if (request.entity === "purchase")
          purchaseRequests.push(request.filters);
        return {
          ok: true,
          data: {
            items: [],
            selectedFields: [],
            meta: {
              hasNextPage: false,
              totalCount: 0,
              pageIndex: 0,
              pageSize: 20,
            },
          },
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });
    render(<TestForm />, {
      wrapper: harness.wrapper,
    });

    await act(async () => {
      await harness.clock!.advanceBy(350);
      await Promise.resolve();
    });
    expect(screen.getByText("Old Supply")).toBeInTheDocument();
    expect(screen.getByTestId("selected-purchase")).toHaveTextContent(
      "PUR-2345",
    );

    fireEvent.click(screen.getByRole("button", { name: "All purchases" }));
    expect(screen.queryByText("Old Supply")).not.toBeInTheDocument();
    expect(screen.getByTestId("selected-purchase")).toHaveTextContent(
      "PUR-2345",
    );

    fireEvent.change(screen.getByDisplayValue("Old Processor"), {
      target: { value: "New Processor" },
    });
    await act(async () => {
      await harness.clock!.advanceBy(349);
    });
    expect(loadVendorInference).not.toHaveBeenCalledWith("New Processor");
    await act(async () => {
      await harness.clock!.advanceBy(10);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadVendorInference).toHaveBeenCalledWith("New Processor");
    await act(async () => {
      await harness.clock!.advanceBy(1);
    });
    expect(screen.getByText("New Supply")).toBeInTheDocument();
    const picker = screen.getByRole("combobox", { name: "Purchase" });
    fireEvent.focus(picker);
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    await act(async () => {
      await harness.clock!.advanceBy(350);
    });
    expect(purchaseRequests).toContainEqual(
      expect.objectContaining({ vendorId: NEW_VENDOR }),
    );
    expect(screen.getByTestId("selected-purchase")).toHaveTextContent(
      "PUR-2345",
    );
  });
});
