import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import { formatSourceMoney } from "@cubby/schemas/values/money";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import { SplitExpenseDialog } from "./split-expense-dialog";

const expenseId = testShortcode("expense", "EXP-2345");
const part = {
  cost: "5",
  sourceCost: "5",
  costType: "materials",
  trade: null,
  projectId: "",
  keepProduct: false,
  productQuantity: "",
};
const parts = [
  { ...part, name: "First line" },
  { ...part, name: "Second line" },
];

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  harness?.dispose();
});

describe("foreign split draft", () => {
  it("blocks a foreign amount whose precision cannot be written and recovers after correction", async () => {
    harness = createEditorBrowserTestHarness();
    const writes = vi.fn();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "ai.suggestFields") {
        return { ok: true, data: { suggestions: {} } };
      }
      if (operation === "purchase.splitStart") {
        return {
          ok: true,
          data: {
            title: "Split synthetic expense",
            description: "Review the two parts.",
            confirm: "Confirm split",
            originalCost: 10,
            sourceCurrency: "EUR",
            originalSourceCostMinor: 1000,
            unitemized: false,
            productName: null,
            productNote: null,
            maxParts: 12,
            parts,
          },
        };
      }
      if (operation === "purchase.checkSplit") {
        return {
          ok: true,
          data: {
            split: {
              expenseId,
              sourceCurrency: "EUR",
              parts: parts.map(({ name }) => ({
                name,
                cost: 5,
                sourceCurrency: "EUR",
                sourceCostMinor: 500,
                costType: "materials",
                trade: null,
              })),
            },
            lineBasis: "item_line",
            partsTotal: 10,
            originalCost: 10,
            sourceCurrency: "EUR",
            sourcePartsTotalMinor: 1000,
            delta: 0,
            reason: null,
            note: "Amounts balance",
            needsAttributionPolicy: false,
          },
        };
      }
      if (operation === "purchase.split") writes();
      throw new Error(`Unexpected operation ${operation}`);
    });
    render(
      <SplitExpenseDialog
        open
        expense={fromPartial<
          ComponentProps<typeof SplitExpenseDialog>["expense"]
        >({
          id: expenseId,
          name: "Synthetic expense",
          fields: {
            vendor: fieldValueFixture(
              entityFieldEnvelopeSchemas.expense.detail.shape.fields.shape
                .vendor,
              undefined,
            ),
          },
        })}
        purchaseShortcode={testShortcode("purchase", "PUR-2345")}
        onOpenChange={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Split synthetic expense",
    });
    const save = within(dialog).getByRole("button", { name: "Split into 2" });
    await waitFor(() => expect(save).toBeEnabled());
    expect(
      within(dialog).getByText("Original cost").parentElement,
    ).toHaveTextContent(formatSourceMoney(1000, "EUR"));
    const amount = within(dialog).getByRole("textbox", { name: "Part 1 cost" });
    fireEvent.change(amount, { target: { value: "5.001" } });
    await waitFor(() => expect(save).toBeDisabled());
    fireEvent.click(save);
    expect(writes).not.toHaveBeenCalled();

    fireEvent.change(amount, { target: { value: "5.00" } });
    await waitFor(() => expect(save).toBeEnabled());
  }, 20_000);
});
