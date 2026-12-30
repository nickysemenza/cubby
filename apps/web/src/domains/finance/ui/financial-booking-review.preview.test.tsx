import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
const financialTransactionOut =
  entityFieldEnvelopeSchemas.financialTransaction.detail;
import {
  financialBookingInput,
  financialBookingPreview,
} from "@cubby/schemas/financial-booking";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { z } from "zod";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import {
  getEntityListItemSchema,
  getEntityListOutputSchema,
} from "~/entity/model/read-schemas/list-contracts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
const purchaseListItem = getEntityListItemSchema("purchase");

import { FinancialBookingReview } from "./financial-booking-review";

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
  harness?.dispose();
  harness = undefined;
});

// SQL owns signed money and resolved policy; this native owner keeps the real
// credit-purpose/Purchase choices and forwards the accepted review unchanged.
it("reviews a reimbursement against the chosen Purchase and commits its exact approval", async () => {
  harness = createEditorBrowserTestHarness();
  const transactionId = testShortcode("financialTransaction", "FTX-4K7M");
  const purchaseId = testShortcode("purchase", "PUR-4K7M");
  const transaction = mock(financialTransactionOut, {
    overrides: {
      fields: {
        coverage: fieldValueFixture(
          entityFieldEnvelopeSchemas.financialTransaction.detail.shape.fields
            .shape.coverage,
          {
            expectation: "unknown",
            booking: "missing",
            document: "unknown",
            itemization: "unknown",
            products: "unknown",
          },
        ),
      },
      id: transactionId,
      amount: -40,
      kind: "income",
      status: "posted",
      postedDate: "2026-09-12",
      allocations: [],
    },
  });
  const purchase = mock(purchaseListItem, {
    overrides: {
      fields: {
        images: fieldValueFixture(
          entityFieldEnvelopeSchemas.purchase.list.shape.fields.shape.images,
          [],
        ),
        displayImages: fieldValueFixture(
          entityFieldEnvelopeSchemas.purchase.list.shape.fields.shape
            .displayImages,
          [],
        ),
      },
      id: purchaseId,
      displayName: "Synthetic shared lodge",
    },
  });
  const review = mock(financialBookingPreview, {
    overrides: {
      transactionId,
      purchaseId,
      vendorId: null,
      spendingCategoryId: null,
      purchaserId: null,
      economicRole: "reimbursement",
      trade: "other",
      costType: "materials",
      action: "create_aggregate",
      amount: -40,
      date: "2026-09-12",
      name: "Synthetic contribution",
      accountName: "Synthetic review account",
      snapshot: "synthetic-reviewed-credit",
      beneficiaries: [{ partyId: null, weight: 1 }],
      candidateCategoryId: null,
      categoryOverride: null,
      effectiveCategory: {
        mode: "none",
        storedValue: null,
        value: null,
        fallbackValue: null,
        source: "none",
        sourceEntity: null,
        matchesFallback: true,
        canReset: false,
      },
      existingBookedAmount: 100,
      previouslySettledAmount: 0,
      remainingBookedAmount: 100,
    },
  });
  const previews: unknown[] = [];
  const commits: unknown[] = [];
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.list") {
      const request = z
        .object({ entity: z.enum(["purchase", "ledgerParty"]) })
        .parse(input);
      if (request.entity === "ledgerParty")
        return {
          ok: true,
          data: mock(getEntityListOutputSchema("ledgerParty"), {
            overrides: {
              items: [],
              meta: {
                hasNextPage: false,
                totalCount: 0,
                pageIndex: 0,
                pageSize: 20,
              },
            },
          }),
        };
      // List rows carry the server's action availability, which the list
      // output type leaves out, so the row is built before the override.
      const purchaseRow = { ...purchase, actions: [] };
      return {
        ok: true,
        data: mock(getEntityListOutputSchema("purchase"), {
          overrides: {
            items: [purchaseRow],
            meta: {
              hasNextPage: false,
              totalCount: 1,
              pageIndex: 0,
              pageSize: 20,
            },
          },
        }),
      };
    }
    if (operation === "financialTransaction.previewBooking") {
      previews.push(financialBookingInput.parse(input));
      return { ok: true, data: review };
    }
    if (operation === "financialTransaction.commitBooking") {
      commits.push(input);
      return {
        ok: true,
        data: {
          purchaseId,
          expenseId: testShortcode("expense", "EXP-4K7M"),
          replayed: false,
        },
      };
    }
    throw new Error(`Unexpected booking operation ${operation}`);
  });
  await harness.loadRouter();
  render(<FinancialBookingReview transaction={transaction} />, {
    wrapper: harness.wrapper,
  });
  expect(screen.getByRole("button", { name: "Review Expense" })).toBeDisabled();
  await userEvent.click(
    screen.getByRole("combobox", { name: "Credit purpose" }),
  );
  await userEvent.click(
    await screen.findByRole("option", { name: "Friend reimbursement" }),
  );
  await userEvent.click(
    screen.getByRole("combobox", { name: "Existing purchase" }),
  );
  await userEvent.click(
    await screen.findByRole("option", { name: /Synthetic shared lodge/ }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Add share" }));
  await userEvent.click(screen.getByRole("button", { name: "Review Expense" }));
  await screen.findByText(/as a reimbursement credit/);
  expect(screen.getByText("Uncategorized")).toBeVisible();
  expect(previews).toEqual([
    {
      transactionId,
      purchaseId,
      vendorId: null,
      spendingCategoryId: null,
      purchaserId: null,
      economicRole: "reimbursement",
      trade: "other",
      costType: "materials",
      beneficiaries: [{ partyId: null, weight: 1 }],
    },
  ]);
  expect(commits).toEqual([]);
  await userEvent.click(screen.getByRole("button", { name: "Record Expense" }));
  await waitFor(() => expect(commits).toEqual([review]));
});

it("records a charge beside an open order only after the member rejects that order", async () => {
  harness = createEditorBrowserTestHarness();
  const transactionId = testShortcode("financialTransaction", "FTX-4K7M");
  const vendorId = testShortcode("vendor", "VEN-4K7M");
  const orderId = testShortcode("purchase", "PUR-4K7M");
  const { shape } =
    entityFieldEnvelopeSchemas.financialTransaction.detail.shape.fields;
  const transaction = mock(financialTransactionOut, {
    overrides: {
      fields: {
        coverage: fieldValueFixture(shape["coverage"], {
          expectation: "unknown",
          booking: "missing",
          document: "unknown",
          itemization: "unknown",
          products: "unknown",
        }),
        vendorInference: fieldValueFixture(shape["vendorInference"], {
          status: "suggested",
          candidates: [
            {
              vendorId,
              vendorName: "Synthetic parcel store",
              supportingTransactionCount: 3,
              lastSeenDate: "2026-09-01",
            },
          ],
        }),
      },
      id: transactionId,
      amount: 42,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-10-03",
      allocations: [],
    },
  });
  const settled = mock(financialBookingPreview, {
    overrides: {
      transactionId,
      purchaseId: null,
      vendorId,
      spendingCategoryId: null,
      purchaserId: null,
      economicRole: "vendor",
      action: "create_aggregate",
      amount: 42,
      existingBookedAmount: 0,
      previouslySettledAmount: 0,
      remainingBookedAmount: 0,
      date: "2026-10-03",
      candidateCategoryId: null,
      categoryOverride: null,
      effectiveCategory: undefined,
      openOrders: undefined,
      rejectedPurchaseIds: [orderId],
    },
  });
  const rejected: unknown[] = [];
  const commits: unknown[] = [];
  // The picker selects exactly these fields.
  const category = {
    id: testShortcode("spendingCategory", "SPC-4K7M"),
    name: "Synthetic supplies",
    parentId: null,
    aliases: [],
    groupOnly: false,
    actions: [],
    fields: {
      emoji: fieldValueFixture(
        entityFieldEnvelopeSchemas.spendingCategory.list.shape.fields.shape
          .emoji,
        null,
      ),
    },
  };
  const listFields: string[][] = [];
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.list") {
      const { fields } = z
        .object({
          entity: z.literal("spendingCategory"),
          fields: z.array(z.string()),
        })
        .parse(input);
      listFields.push(fields);
      return {
        ok: true,
        data: {
          items: [category],
          selectedFields: fields,
          meta: {
            hasNextPage: false,
            totalCount: 1,
            pageIndex: 0,
            pageSize: 500,
          },
        },
      };
    }
    if (operation === "financialTransaction.previewBooking") {
      const { rejectedPurchaseIds } = financialBookingInput.parse(input);
      rejected.push(rejectedPurchaseIds);
      return {
        ok: true,
        data: rejectedPurchaseIds
          ? settled
          : { ...settled, rejectedPurchaseIds, openOrders: [orderId] },
      };
    }
    if (operation === "financialTransaction.commitBooking") {
      commits.push(input);
      return {
        ok: true,
        data: {
          purchaseId: testShortcode("purchase", "PUR-9X2T"),
          expenseId: testShortcode("expense", "EXP-4K7M"),
          replayed: false,
        },
      };
    }
    throw new Error(`Unexpected booking operation ${operation}`);
  });
  await harness.loadRouter();
  render(<FinancialBookingReview transaction={transaction} />, {
    wrapper: harness.wrapper,
  });
  await userEvent.click(
    screen.getByRole("combobox", { name: "Spending category" }),
  );
  await userEvent.click(
    await screen.findByRole("option", { name: /Synthetic supplies/ }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Review Expense" }));
  await screen.findByText(/may pay an order that has no total yet/);
  expect(screen.queryByRole("button", { name: "Record Expense" })).toBeNull();
  expect(commits).toEqual([]);
  await userEvent.click(
    screen.getByRole("button", { name: "It’s for something else" }),
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Record Expense" }),
  );
  await waitFor(() => expect(commits).toEqual([settled]));
  expect(listFields).toEqual([
    ["aliases", "emoji", "groupOnly", "name", "parentId"],
  ]);
  expect(rejected).toEqual([undefined, [orderId]]);
});
