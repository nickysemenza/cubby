import type { ReportBlock } from "@cubby/schemas/entity-report";
import { render, screen } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterAll, expect, it, vi } from "vite-plus/test";

import { PurchaseFinancialSettlement } from "./financial-settlement-body";

// Other tests in this shared UI worker need the real modules.
vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());

const { dialog, block } = vi.hoisted(() => ({
  dialog: vi.fn(),
  block: {
    rows: [],
    newTransaction: { amount: 5, transactionDate: "2026-09-02" },
  },
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- stands in for the report the server composes.
vi.mock("~/entity/entity-detail/report-slot", () => ({
  EntityReportSlot: ({
    recordsList,
  }: {
    recordsList: (
      block: Extract<ReportBlock, { kind: "records" }>,
    ) => React.ReactNode;
  }) => recordsList(fromPartial(block)),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the ledger table queries the server.
vi.mock("~/domains/finance/ui/linked-transactions", () => ({
  LinkedTransactions: () => null,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the spy observes what the form starts with.
vi.mock("~/entity/editing/create-dialog-action", () => ({
  CreateDialogAction: (props: { children: React.ReactNode }) => {
    dialog(props);
    return <button type="button">{props.children}</button>;
  },
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- stubs a sibling panel that queries the server.
vi.mock("./import-undo", () => ({ ImportUndo: () => null }));

it("starts a new transaction with the payment the page names", () => {
  render(
    <PurchaseFinancialSettlement record={fromPartial({ id: "PUR-2345" })} />,
  );
  screen.getByRole("button", { name: "Add transaction" });
  expect(dialog).toHaveBeenCalledWith(
    expect.objectContaining({
      request: expect.objectContaining({
        entity: "financialTransaction",
        operation: "create",
        seed: { purchaseId: "PUR-2345", ...block.newTransaction },
      }),
    }),
  );
});
