import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import type { PurchaseShortcode } from "@cubby/schemas/identifiers";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import {
  getEntityListItemSchema,
  getEntityListOutputSchema,
} from "~/entity/model/read-schemas/list-contracts";
const financialTransactionOut =
  entityFieldEnvelopeSchemas.financialTransaction.detail;
const purchaseDetailOut = entityFieldEnvelopeSchemas.purchase.detail;
const purchaseListItem = getEntityListItemSchema("purchase");
const purchaseListOut = getEntityListOutputSchema("purchase");
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { MatchStatementDialog } from "./match-statement";

const purchaseRecord = (code: PurchaseShortcode, name: string) =>
  mock(purchaseDetailOut, {
    seed: code === "PUR-2345" ? 11 : 12,
    overrides: {
      id: code,
      displayName: name,
      displayLabel: name,
      vendorName: null,
      orderId: null,
    },
  });

const purchaseListRecord = (code: PurchaseShortcode, name: string) =>
  mock(purchaseListItem, {
    seed: code === "PUR-2345" ? 11 : 12,
    overrides: {
      id: code,
      displayName: name,
      displayLabel: name,
      vendorName: null,
      orderId: null,
    },
  });

function handlePurchasePickerOp(operation: string, input: unknown) {
  if (operation === "entity.detail") {
    const { entity, shortcode } = z
      .object({ entity: z.string(), shortcode: z.string() })
      .parse(input);
    if (entity === "purchase") {
      return {
        ok: true as const,
        data: {
          ...purchaseRecord(
            shortcode as PurchaseShortcode,
            shortcode === "PUR-2345" ? "Order Alpha" : "Order Beta",
          ),
          actions: [],
        },
      };
    }
  }
  if (operation === "entity.list") {
    const { entity } = z.object({ entity: z.string() }).parse(input);
    if (entity === "purchase") {
      const items = [
        {
          ...purchaseListRecord("PUR-2345" as PurchaseShortcode, "Order Alpha"),
          actions: [],
        },
        {
          ...purchaseListRecord("PUR-3456" as PurchaseShortcode, "Order Beta"),
          actions: [],
        },
      ];
      return {
        ok: true as const,
        data: mock(purchaseListOut, {
          overrides: {
            items,
            meta: {
              hasNextPage: false,
              totalCount: items.length,
              pageIndex: 0,
              pageSize: 25,
            },
          },
        }),
      };
    }
  }
  return null;
}

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: (() => void) | undefined;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  restoreDispatch?.();
  harness.dispose();
});

const transaction = mock(financialTransactionOut, {
  seed: 7,
  overrides: {
    id: testShortcode("financialTransaction", "FTX-4K7M"),
    amount: 91,
    fields: {
      merchant: fieldValueFixture(
        financialTransactionOut.shape.fields.shape.merchant,
        "Example Hardware",
      ),
    },
    displayName: "Example Hardware",
    allocations: [],
    status: "posted",
    postedDate: "2026-03-04",
  },
});

const review = {
  advisory: true,
  message: null,
  candidates: [
    {
      transaction,
      days: 2,
      merchantMatches: true,
      exactAmount: true,
      nearAmount: false,
      conflicts: [],
      title: "Example Hardware",
      lines: ["Charge", "2026-03-04 · 2 days apart · vendor name matches"],
      proposedAllocations: [
        { purchaseId: "PUR-2345", amount: "42.50" },
        { purchaseId: "", amount: "48.50" },
      ],
    },
  ],
  tiedTransactionIds: [],
  suggestHint: null,
};

// Web and native both save only what `purchase.checkSettlementAllocation`
// returns, and never an allocation the server refused.
describe("MatchStatementDialog", () => {
  it("starts from the server's proposal and saves only the allocations the server validated", async () => {
    const updates = vi.fn();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      const pickerReply = handlePurchasePickerOp(operation, input);
      if (pickerReply) return pickerReply;
      if (operation === "purchase.settlementCandidates")
        return { ok: true, data: review };
      if (operation === "purchase.checkSettlementAllocation") {
        const { allocations } = z
          .object({
            allocations: z.array(z.object({ purchaseId: z.string() })),
          })
          .parse(input);
        const complete = allocations.every((row) => row.purchaseId !== "");
        return {
          ok: true,
          data: complete
            ? {
                allocations: [
                  { purchaseId: "PUR-2345", amount: 42.5 },
                  { purchaseId: "PUR-3456", amount: 48.5 },
                ],
                allocatedTotal: 91,
                remaining: 0,
                reason: null,
              }
            : {
                allocations: null,
                allocatedTotal: 42.5,
                remaining: 48.5,
                reason: "Row 2: enter a Purchase code such as PUR-4K7M.",
              },
        };
      }
      if (operation === "financialTransaction.allocateSettlement") {
        updates(input);
        return {
          ok: true,
          data: {
            transactionId: transaction.id,
            allocations: [
              { purchaseId: "PUR-2345", amount: 42.5 },
              { purchaseId: "PUR-3456", amount: 48.5 },
            ],
          },
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });
    render(
      <MatchStatementDialog
        purchaseId="PUR-2345"
        open
        onOpenChange={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(await screen.findByRole("button", { name: /\$91(?!\.)/ }));
    const purchase1 = await screen.findByRole("combobox", {
      name: "Purchase 1",
    });
    await waitFor(() => expect(purchase1).toHaveValue("Order Alpha"));
    // The blank remainder row is the server's reason, and saving waits for it.
    expect(
      await screen.findByText("Row 2: enter a Purchase code such as PUR-4K7M."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Save allocation" }),
    ).toBeDisabled();

    const purchase2 = screen.getByRole("combobox", { name: "Purchase 2" });
    purchase2.focus();
    fireEvent.keyDown(purchase2, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: /Order Beta/ }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save allocation" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save allocation" }));

    await waitFor(() => expect(updates).toHaveBeenCalledOnce());
    expect(updates.mock.calls[0]?.[0]).toMatchObject({
      transactionId: "FTX-4K7M",
      priorAllocations: [],
      allocations: [
        { purchaseId: "PUR-2345", amount: 42.5 },
        { purchaseId: "PUR-3456", amount: 48.5 },
      ],
    });
  });

  it("keeps the selected graph and draft after a stale allocation refusal without retrying", async () => {
    const saves = vi.fn();
    const close = vi.fn();
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      const pickerReply = handlePurchasePickerOp(operation, input);
      if (pickerReply) return pickerReply;
      if (operation === "purchase.settlementCandidates")
        return {
          ok: true,
          data: {
            ...review,
            candidates: [
              {
                ...review.candidates[0],
                proposedAllocations: [
                  { purchaseId: "PUR-2345", amount: "91.00" },
                ],
              },
            ],
          },
        };
      if (operation === "purchase.checkSettlementAllocation")
        return {
          ok: true,
          data: {
            allocations: [{ purchaseId: "PUR-2345", amount: 91 }],
            allocatedTotal: 91,
            remaining: 0,
            reason: null,
          },
        };
      if (operation === "financialTransaction.allocateSettlement") {
        saves(input);
        return {
          ok: false,
          error: {
            code: "BAD_REQUEST",
            reason: "CONSTRAINT_VIOLATION",
            message:
              "Settlement allocations changed after this proposal. SQLSTATE 40001 synthetic detail",
          },
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });
    render(
      <MatchStatementDialog purchaseId="PUR-2345" open onOpenChange={close} />,
      { wrapper: harness.wrapper },
    );
    fireEvent.click(await screen.findByRole("button", { name: /\$91(?!\.)/ }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Save allocation" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save allocation" }));
    expect(
      await screen.findByText(
        "Settlement allocations changed after this proposal. SQLSTATE 40001 synthetic detail",
      ),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Purchase 1" })).toHaveValue(
        "Order Alpha",
      ),
    );
    expect(saves).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it("does not dispatch a read when mounted closed", () => {
    const dispatch = vi.fn();
    restoreDispatch = overrideOperationDispatch(dispatch);
    render(
      <MatchStatementDialog
        purchaseId="PUR-2345"
        open={false}
        onOpenChange={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps the existing allocation when an unwanted blank row is removed", async () => {
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      const pickerReply = handlePurchasePickerOp(operation, input);
      if (pickerReply) return pickerReply;
      if (operation === "purchase.settlementCandidates") {
        return { ok: true, data: review };
      }
      if (operation === "purchase.checkSettlementAllocation") {
        return {
          ok: true,
          data: {
            allocations: null,
            allocatedTotal: 42.5,
            remaining: 48.5,
            reason: "Balance the allocation",
          },
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(
      <MatchStatementDialog
        purchaseId="PUR-2345"
        open
        onOpenChange={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(
      await screen.findByRole("button", { name: /Example Hardware/ }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove allocation 2" }),
    );

    expect(screen.queryByRole("combobox", { name: "Purchase 2" })).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Purchase 1" })).toHaveValue(
        "Order Alpha",
      ),
    );
  });
});
