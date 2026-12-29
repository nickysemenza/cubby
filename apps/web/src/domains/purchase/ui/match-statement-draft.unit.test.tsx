import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
const financialTransactionOut =
  entityFieldEnvelopeSchemas.financialTransaction.detail;
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { mock } from "~/lib/test/mock-schema";

import { MatchStatementDialog } from "./match-statement";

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

describe("settlement allocation draft", () => {
  it("keeps the existing allocation when an unwanted blank row is removed", async () => {
    restoreDispatch = overrideOperationDispatch(async (operation) => {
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
      screen.getByRole("button", { name: "Remove allocation 2" }),
    );

    expect(
      screen.queryByRole("textbox", { name: "Purchase code 2" }),
    ).toBeNull();
    expect(
      screen.getByRole("textbox", { name: "Purchase code 1" }),
    ).toHaveValue("PUR-2345");
  });
});
