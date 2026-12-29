import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";

import { BulkDiscardInventoryDialog } from "./bulk-discard-inventory-dialog";
import { inventoryDialogItemSchema } from "./dialog-item";

describe("bulk inventory discard", () => {
  it("keeps the item on the shelf until an invalid draft is corrected", async () => {
    const item = inventoryDialogItemSchema.parse({
      id: "INV-4K7M",
      location: { id: "LOC-4K7M", name: "Test shelf" },
      product: { name: "Test material" },
      amount: { value: 4, unit: "each" },
    });
    const client = new QueryClient();
    const mutate = vi
      .fn<Parameters<typeof inventory.bulkDiscard.withTransport>[0]>()
      .mockResolvedValue({
        items: [
          {
            inventoryEntryId: item.id,
            productId: testShortcode("product", "bulk-discard"),
            expenseId: testShortcode("expense", "bulk-discard"),
            storedQuantity: -0.5,
            removed: false,
            remainingValue: 3.5,
          },
        ],
        sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
      });
    const operation = inventory.bulkDiscard.withTransport(mutate);
    function dialog(items: (typeof item)[]) {
      return (
        <QueryClientProvider client={client}>
          <BulkDiscardInventoryDialog
            items={items}
            operation={operation}
            open
            onOpenChange={vi.fn()}
          />
        </QueryClientProvider>
      );
    }
    const { rerender } = render(dialog([item]));
    const amount = screen.getByRole("textbox", {
      name: "Units of Test material to discard from Test shelf",
    });
    const submit = screen.getByRole("button", { name: "Discard" });
    expect(submit).toBeEnabled();

    fireEvent.focus(amount);
    fireEvent.change(amount, { target: { value: "1/" } });
    fireEvent.blur(amount);
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(mutate).not.toHaveBeenCalled();

    const other = inventoryDialogItemSchema.parse({ ...item, id: "INV-5K7M" });
    rerender(dialog([item, other]));
    rerender(dialog([item]));
    expect(amount).toHaveValue("1/");
    expect(submit).toBeDisabled();

    fireEvent.focus(amount);
    fireEvent.change(amount, { target: { value: "1/2" } });
    fireEvent.blur(amount);
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
    expect(mutate.mock.calls[0]?.[0].input).toMatchObject({
      items: [{ inventoryEntryId: item.id, quantity: 0.5 }],
    });
  });
});
