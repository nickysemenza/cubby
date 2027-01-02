import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import type { PurchasePaymentStateOut } from "@cubby/schemas/financial-transaction";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { financialTransactionCaptureRequestForPurchase } from "~/domains/purchase/ui/financial-settlement";
import { installFeatures } from "~/domains/registry";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import { ensureEntityWebPlugin } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

installFeatures();

const PURCHASE_ID = testShortcode("purchase", "PUR-4K7M");
const ACCOUNT_ID = testShortcode("financialAccount", "FAC-2345");
const CREATED_ID = testShortcode("financialTransaction", "FTX-7R2P");

const openingState: PurchasePaymentStateOut = {
  purchaseId: PURCHASE_ID,
  revision: "1.opening-purchase-revision",
  date: "2026-08-10",
  statedTotal: 100,
  expenseCount: 1,
  expenseTotal: 100,
  paymentCount: 0,
  paymentTotal: 0,
};

const updatedState: PurchasePaymentStateOut = {
  purchaseId: PURCHASE_ID,
  revision: "1.updated-purchase-revision",
  date: "2026-08-12",
  statedTotal: 125,
  expenseCount: 2,
  expenseTotal: 125,
  paymentCount: 1,
  paymentTotal: 40,
};

const staleConflict = {
  ok: false as const,
  error: {
    code: "CONFLICT",
    reason: "RECORD_EDIT_STALE",
    message:
      "This Purchase changed since the form opened. Reload the Purchase before saving.",
  },
};

const duplicateRefusal = {
  ok: false as const,
  error: {
    code: "BAD_REQUEST",
    reason: "CONSTRAINT_VIOLATION",
    message:
      "This Purchase already has this payment (FTX-9M2K). If it was paid twice, say so in the notes.",
  },
};

function ManualPaymentDialog({
  onSuccess,
}: {
  onSuccess?: (result: unknown) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <EntityEditDialog
      open={open}
      onOpenChange={setOpen}
      request={{
        ...financialTransactionCaptureRequestForPurchase(PURCHASE_ID),
        seed: {
          purchaseId: PURCHASE_ID,
          accountId: ACCOUNT_ID,
        },
      }}
      onSuccess={onSuccess}
    />
  );
}

let harness: ReturnType<typeof createEditorBrowserTestHarness>;
let restoreDispatch: (() => void) | undefined;

beforeEach(async () => {
  await ensureEntityWebPlugin("financialTransaction");
  harness = createEditorBrowserTestHarness();
});

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness.dispose();
});

describe("manual payment conflict guard", () => {
  it("refuses save when the Purchase changed, keeps every typed value intact, and succeeds after reloading", async () => {
    const stateReads = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: openingState })
      .mockResolvedValueOnce({ ok: true, data: updatedState });
    const writes = vi
      .fn()
      .mockResolvedValueOnce(staleConflict)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          action: "create",
          entity: "financialTransaction",
          item: { id: CREATED_ID },
          appliedFields: ["accountId", "purchaseId", "amount"],
          sideEffects: {},
        },
      });

    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "financialTransaction.purchasePaymentState") {
        return await stateReads(input);
      }
      if (operation === "financialTransaction.vendorInference") {
        return {
          ok: true,
          data: { status: "none", candidates: [] },
        };
      }
      if (operation === "entity.mutate") {
        return await writes(input);
      }
      if (operation === "entity.detail") {
        const parsed = z
          .object({ entity: z.string(), shortcode: z.string() })
          .parse(input);
        if (parsed.entity === "purchase") {
          return {
            ok: true,
            data: {
              ...mock(entityFieldEnvelopeSchemas.purchase.detail, {
                seed: 31,
                overrides: {
                  id: PURCHASE_ID,
                  displayName: "Synthetic Hardware Order",
                  vendorName: "Synthetic Hardware",
                  date: "2026-08-10",
                },
              }),
              actions: [],
            },
          };
        }
        return { ok: true, data: null };
      }
      if (operation === "entity.list") {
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

    const onSuccess = vi.fn();
    await act(async () => {
      render(<ManualPaymentDialog onSuccess={onSuccess} />, {
        wrapper: harness.wrapper,
      });
    });

    const amountInput = await screen.findByLabelText(/Amount/i);
    const merchantInput = screen.getByLabelText(/Merchant/i);
    const notesInput = screen.getByLabelText(/Notes/i);

    await waitFor(() =>
      expect(stateReads).toHaveBeenCalledExactlyOnceWith({
        purchaseId: PURCHASE_ID,
      }),
    );

    fireEvent.change(amountInput, { target: { value: "85" } });
    fireEvent.change(merchantInput, {
      target: { value: "Synthetic Hardware" },
    });
    fireEvent.change(notesInput, { target: { value: "Balance by check" } });

    const submitButton = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(submitButton).toBeEnabled());

    fireEvent.click(submitButton);

    const conflictAlert = await screen.findByRole("alert", {
      name: "Purchase changed",
    });
    expect(conflictAlert).toHaveTextContent(
      "Purchase changed since this form opened",
    );
    expect(conflictAlert).toHaveTextContent("Your entered values are kept");

    // Every typed value stays intact and dialog remains open.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(amountInput).toHaveValue("85");
    expect(merchantInput).toHaveValue("Synthetic Hardware");
    expect(notesInput).toHaveValue("Balance by check");
    expect(submitButton).toBeDisabled();
    expect(onSuccess).not.toHaveBeenCalled();

    expect(writes).toHaveBeenCalledTimes(1);
    expect(writes.mock.calls[0]?.[0]).toMatchObject({
      action: "create",
      entity: "financialTransaction",
      data: {
        accountId: ACCOUNT_ID,
        purchaseId: PURCHASE_ID,
        amount: 85,
        merchant: "Synthetic Hardware",
        notes: "Balance by check",
        expectedPurchaseRevision: openingState.revision,
      },
    });

    // Reloading refreshes the Purchase state and re-enables submission.
    fireEvent.click(screen.getByRole("button", { name: "Reload Purchase" }));

    const reloadedSummary = await screen.findByRole("status");
    expect(reloadedSummary).toHaveTextContent("Reloaded");
    expect(reloadedSummary).toHaveTextContent("$125.00");
    expect(reloadedSummary).toHaveTextContent("1 payment ($40.00)");
    expect(
      screen.queryByRole("alert", { name: "Purchase changed" }),
    ).toBeNull();
    await waitFor(() => expect(submitButton).toBeEnabled());

    // Typed values remain untouched after reloading the Purchase state.
    expect(amountInput).toHaveValue("85");
    expect(merchantInput).toHaveValue("Synthetic Hardware");
    expect(notesInput).toHaveValue("Balance by check");

    fireEvent.click(submitButton);

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toHaveBeenCalledTimes(2);
    expect(writes.mock.calls[1]?.[0]).toMatchObject({
      action: "create",
      entity: "financialTransaction",
      data: {
        accountId: ACCOUNT_ID,
        purchaseId: PURCHASE_ID,
        amount: 85,
        merchant: "Synthetic Hardware",
        notes: "Balance by check",
        expectedPurchaseRevision: updatedState.revision,
      },
    });
  });

  it("keeps typed values when an identical payment is still refused after reloading (#6031)", async () => {
    const stateReads = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: openingState })
      .mockResolvedValueOnce({ ok: true, data: updatedState });
    const writes = vi
      .fn()
      .mockResolvedValueOnce(staleConflict)
      .mockResolvedValueOnce(duplicateRefusal);

    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "financialTransaction.purchasePaymentState") {
        const parsed = z.object({ purchaseId: z.string() }).parse(input);
        return await stateReads(parsed);
      }
      if (operation === "financialTransaction.vendorInference") {
        return { ok: true, data: { status: "none", candidates: [] } };
      }
      if (operation === "entity.mutate") {
        return await writes(input);
      }
      if (operation === "entity.detail") {
        const parsed = z
          .object({ entity: z.string(), shortcode: z.string() })
          .parse(input);
        if (parsed.entity === "purchase") {
          return {
            ok: true,
            data: {
              ...mock(entityFieldEnvelopeSchemas.purchase.detail, {
                seed: 31,
                overrides: {
                  id: PURCHASE_ID,
                  displayName: "Synthetic Hardware Order",
                  vendorName: "Synthetic Hardware",
                  date: "2026-08-10",
                },
              }),
              actions: [],
            },
          };
        }
        return { ok: true, data: null };
      }
      if (operation === "entity.list") {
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

    await act(async () => {
      render(<ManualPaymentDialog />, { wrapper: harness.wrapper });
    });

    const amountInput = await screen.findByLabelText(/Amount/i);
    const merchantInput = screen.getByLabelText(/Merchant/i);

    await waitFor(() => expect(stateReads).toHaveBeenCalledTimes(1));

    fireEvent.change(amountInput, { target: { value: "40" } });
    fireEvent.change(merchantInput, { target: { value: "Synthetic Market" } });

    const submitButton = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(submitButton).toBeEnabled());
    fireEvent.click(submitButton);

    await screen.findByRole("alert", { name: "Purchase changed" });
    fireEvent.click(screen.getByRole("button", { name: "Reload Purchase" }));
    await screen.findByRole("status");
    await waitFor(() => expect(submitButton).toBeEnabled());

    fireEvent.click(submitButton);

    expect(
      await screen.findByText(/already has this payment \(FTX-9M2K\)/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(amountInput).toHaveValue("40");
    expect(merchantInput).toHaveValue("Synthetic Market");
  });

  it("loads the opening Purchase revision when a Purchase is picked in an unseeded create form", async () => {
    const stateReads = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: openingState })
      .mockResolvedValueOnce({ ok: true, data: updatedState });
    const writes = vi
      .fn()
      .mockResolvedValueOnce(staleConflict)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          action: "create",
          entity: "financialTransaction",
          item: { id: CREATED_ID },
          appliedFields: ["accountId", "purchaseId", "amount"],
          sideEffects: {},
        },
      });

    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "financialTransaction.purchasePaymentState") {
        return await stateReads(input);
      }
      if (operation === "financialTransaction.vendorInference") {
        return { ok: true, data: { status: "none", candidates: [] } };
      }
      if (operation === "entity.mutate") {
        return await writes(input);
      }
      if (operation === "entity.detail") {
        const parsed = z
          .object({ entity: z.string(), shortcode: z.string() })
          .parse(input);
        if (parsed.entity === "purchase") {
          return {
            ok: true,
            data: {
              ...mock(entityFieldEnvelopeSchemas.purchase.detail, {
                seed: 31,
                overrides: {
                  id: PURCHASE_ID,
                  displayName: "Synthetic Hardware Order",
                  vendorName: "Synthetic Hardware",
                  date: "2026-08-10",
                },
              }),
              actions: [],
            },
          };
        }
        return { ok: true, data: null };
      }
      if (operation === "entity.list") {
        const parsed = z.object({ entity: z.string() }).parse(input);
        if (parsed.entity === "purchase") {
          return {
            ok: true,
            data: {
              items: [
                {
                  ...mock(entityFieldEnvelopeSchemas.purchase.list, {
                    seed: 31,
                    overrides: {
                      id: PURCHASE_ID,
                      displayName: "Synthetic Hardware Order",
                      vendorName: "Synthetic Hardware",
                      date: "2026-08-10",
                    },
                  }),
                  actions: [],
                },
              ],
              selectedFields: [],
              meta: {
                hasNextPage: false,
                totalCount: 1,
                pageIndex: 0,
                pageSize: 20,
              },
            },
          };
        }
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

    function UnseededDialog() {
      const [open, setOpen] = useState(true);
      return (
        <EntityEditDialog
          open={open}
          onOpenChange={setOpen}
          request={{
            entity: "financialTransaction",
            operation: "create",
            intent: "capture",
            seed: { accountId: ACCOUNT_ID },
          }}
        />
      );
    }

    await act(async () => {
      render(<UnseededDialog />, { wrapper: harness.wrapper });
    });

    const amountInput = await screen.findByLabelText(/Amount/i);
    const notesInput = screen.getByLabelText(/Notes/i);
    expect(stateReads).not.toHaveBeenCalled();

    // Pick a Purchase via PurchaseSearch.
    const purchasePicker = screen.getByRole("combobox", { name: "Purchase" });
    purchasePicker.focus();
    fireEvent.keyDown(purchasePicker, { key: "ArrowDown" });
    const option = await screen.findByRole("option", {
      name: /Synthetic Hardware/i,
    });
    fireEvent.click(option);

    await waitFor(() =>
      expect(stateReads).toHaveBeenCalledExactlyOnceWith({
        purchaseId: PURCHASE_ID,
      }),
    );

    fireEvent.change(amountInput, { target: { value: "55" } });
    fireEvent.change(notesInput, { target: { value: "Picked purchase" } });

    const submitButton = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(submitButton).toBeEnabled());
    fireEvent.click(submitButton);

    await screen.findByRole("alert", { name: "Purchase changed" });
    expect(amountInput).toHaveValue("55");
    expect(notesInput).toHaveValue("Picked purchase");
    expect(writes.mock.calls[0]?.[0]).toMatchObject({
      data: {
        purchaseId: PURCHASE_ID,
        expectedPurchaseRevision: openingState.revision,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Reload Purchase" }));
    await screen.findByRole("status");
    await waitFor(() => expect(submitButton).toBeEnabled());
    fireEvent.click(submitButton);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes.mock.calls[1]?.[0]).toMatchObject({
      data: {
        purchaseId: PURCHASE_ID,
        expectedPurchaseRevision: updatedState.revision,
      },
    });
  });

  it("fails closed without firing a write while the Purchase revision is loading or errored, preserving typed values", async () => {
    let resolveState!: (value: {
      ok: true;
      data: PurchasePaymentStateOut;
    }) => void;
    const pendingState = new Promise<{
      ok: true;
      data: PurchasePaymentStateOut;
    }>((resolve) => {
      resolveState = resolve;
    });
    const stateReads = vi
      .fn()
      .mockReturnValueOnce(pendingState)
      .mockResolvedValueOnce({
        ok: false,
        error: {
          code: "INTERNAL_SERVER_ERROR",
          reason: "INTERNAL_ERROR",
          message: "Purchase state temporarily unavailable.",
        },
      })
      .mockResolvedValueOnce({ ok: true, data: openingState });
    const writes = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        action: "create",
        entity: "financialTransaction",
        item: { id: CREATED_ID },
        appliedFields: ["accountId", "purchaseId", "amount"],
        sideEffects: {},
      },
    });

    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "financialTransaction.purchasePaymentState") {
        return await stateReads(input);
      }
      if (operation === "financialTransaction.vendorInference") {
        return { ok: true, data: { status: "none", candidates: [] } };
      }
      if (operation === "entity.mutate") {
        return await writes(input);
      }
      if (operation === "entity.detail") {
        const parsed = z
          .object({ entity: z.string(), shortcode: z.string() })
          .parse(input);
        if (parsed.entity === "purchase") {
          return {
            ok: true,
            data: {
              ...mock(entityFieldEnvelopeSchemas.purchase.detail, {
                seed: 31,
                overrides: {
                  id: PURCHASE_ID,
                  displayName: "Synthetic Hardware Order",
                  vendorName: "Synthetic Hardware",
                  date: "2026-08-10",
                },
              }),
              actions: [],
            },
          };
        }
        return { ok: true, data: null };
      }
      if (operation === "entity.list") {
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

    let firstRender!: ReturnType<typeof render>;
    await act(async () => {
      firstRender = render(<ManualPaymentDialog />, {
        wrapper: harness.wrapper,
      });
    });

    const amountInput = await screen.findByLabelText(/Amount/i);
    const merchantInput = screen.getByLabelText(/Merchant/i);
    const notesInput = screen.getByLabelText(/Notes/i);
    const submitButton = screen.getByRole("button", { name: "Create" });

    // 1. While the Purchase revision is still loading, submit is blocked and fails closed.
    expect(submitButton).toBeDisabled();
    expect(
      await screen.findByText(/Checking current Purchase state/i),
    ).toBeInTheDocument();

    fireEvent.change(amountInput, { target: { value: "64" } });
    fireEvent.change(merchantInput, { target: { value: "Synthetic Store" } });
    fireEvent.change(notesInput, { target: { value: "Check payment" } });

    const formElement = amountInput.closest("form");
    expect(formElement).not.toBeNull();
    fireEvent.submit(formElement!);

    expect(
      await screen.findByText(/Current Purchase state is not loaded yet/i),
    ).toBeInTheDocument();
    expect(writes).not.toHaveBeenCalled();
    expect(amountInput).toHaveValue("64");
    expect(merchantInput).toHaveValue("Synthetic Store");
    expect(notesInput).toHaveValue("Check payment");

    // Resolve initial load so we can test the error-on-load path in a fresh dialog.
    await act(async () => {
      resolveState({ ok: true, data: openingState });
      await pendingState;
    });
    await waitFor(() => expect(submitButton).toBeEnabled());
    firstRender.unmount();

    // 2. Mount a second dialog whose Purchase state load fails; submit must still fail closed.
    let secondRender!: ReturnType<typeof render>;
    await act(async () => {
      secondRender = render(<ManualPaymentDialog />, {
        wrapper: harness.wrapper,
      });
    });
    expect(
      await screen.findByRole("alert", { name: "Purchase unavailable" }),
    ).toBeInTheDocument();
    const secondAmount = await screen.findByLabelText(/Amount/i);
    const secondNotes = screen.getByLabelText(/Notes/i);
    const secondSubmit = screen.getByRole("button", { name: "Create" });
    expect(secondSubmit).toBeDisabled();
    fireEvent.change(secondAmount, { target: { value: "72" } });
    fireEvent.change(secondNotes, { target: { value: "Keep on error" } });

    fireEvent.submit(secondAmount.closest("form")!);
    expect(
      await screen.findByText(/Current Purchase state is not loaded yet/i),
    ).toBeInTheDocument();
    expect(writes).not.toHaveBeenCalled();
    expect(secondAmount).toHaveValue("72");
    expect(secondNotes).toHaveValue("Keep on error");

    // Retrying loads the revision and enables saving with typed values intact.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("alert", { name: "Purchase unavailable" }),
      ).toBeNull(),
    );
    await waitFor(() => expect(secondSubmit).toBeEnabled());
    expect(secondAmount).toHaveValue("72");
    expect(secondNotes).toHaveValue("Keep on error");
    secondRender.unmount();
  });
});
