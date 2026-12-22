import {
  spendingClassificationReviewPreview,
  unconfirmedExpensesOut,
} from "@cubby/schemas/spending-classification-review";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vite-plus/test";
import { z } from "zod";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { SellerList, SellerReview } from "./suggested-categories";

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
});

const vendorId = testShortcode("vendor", "VEN-4K7M");
const coffee = testShortcode("spendingCategory", "SPC-4K7M");
const tools = testShortcode("spendingCategory", "SPC-5K7M");
const first = testShortcode("expense", "EXP-4K7M");
const second = testShortcode("expense", "EXP-5K7M");
const third = testShortcode("expense", "EXP-6K7M");
/** What the category picker lists; any other category read is empty. */
const vocabulary = (input: unknown) => {
  const { fields } = z
    .object({ fields: z.array(z.string()).optional() })
    .parse(input);
  const tool = {
    id: tools,
    name: "Tools",
    aliases: [],
    parentId: null,
    groupOnly: false,
    fields: {
      emoji: {
        current: {
          assignment: null,
          controls: { kind: "readonly", reason: "computed" },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "empty", reason: "unset" },
            provenance: { kind: "computed" },
          },
        },
      },
    },
  };
  return {
    ...(fields && { selectedFields: fields }),
    items: fields ? [tool] : [],
    meta: {
      totalCount: fields ? 1 : 0,
      pageIndex: 0,
      pageSize: 500,
      hasNextPage: false,
    },
  };
};
type Page = z.input<typeof unconfirmedExpensesOut>;
const offer = (expenseIds: (typeof first)[]) => ({
  spendingCategoryId: coffee,
  expenseIds,
  sources: ["history" as const],
  probability: 0.6,
  onlyExpense: null,
});
const reviewed = (
  request: unknown,
): z.input<typeof spendingClassificationReviewPreview> =>
  mock(spendingClassificationReviewPreview, {
    overrides: {
      ...spendingClassificationReviewPreview
        .pick({ request: true })
        .parse(request),
      categoryDeltas: [],
      records: [],
    },
  });
const page = (secondCategory: typeof coffee): Page => {
  const agree = secondCategory === coffee;
  const suggestion = (spendingCategoryId: typeof coffee) => ({
    spendingCategoryId,
    name: spendingCategoryId === coffee ? "Coffee" : "Tools",
    emoji: null,
    source: "history" as const,
    probability: agree ? 0.6 : 0.8,
    runnerUp: null,
  });
  const line = {
    date: "2026-09-01",
    amount: 10,
    notes: null,
    orderId: null,
    purchaser: null,
    beneficiaries: [],
    project: null,
    outing: null,
    transaction: null,
    paymentApp: null,
    possibleOrigin: null,
  };
  return {
    seller: {
      vendor: { id: vendorId, name: "Synthetic shop" },
      expenseCount: 2,
      spent: 20,
      back: 0,
      unsuggestedCount: 0,
      sureCount: agree ? 0 : 2,
      suggestions: agree
        ? [
            {
              spendingCategoryId: coffee,
              name: "Coffee",
              emoji: "☕",
              expenseCount: 2,
            },
          ]
        : [
            {
              spendingCategoryId: coffee,
              name: "Coffee",
              emoji: "☕",
              expenseCount: 1,
            },
            {
              spendingCategoryId: tools,
              name: "Tools",
              emoji: null,
              expenseCount: 1,
            },
          ],
      acceptAll: agree ? offer([first, second]) : null,
    },
    expenses: [
      { id: first, name: "Beans", ...line, suggestion: suggestion(coffee) },
      {
        id: second,
        name: "Filter",
        ...line,
        suggestion: suggestion(secondCategory),
      },
    ],
  };
};

function open(
  read: () => Page,
  onPreview: (
    request: unknown,
  ) => z.input<typeof spendingClassificationReviewPreview>,
) {
  harness = createEditorBrowserTestHarness();
  const applied: unknown[] = [];
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "spendingClassification.unconfirmedExpenses")
      return { ok: true, data: read() };
    if (operation === "spendingClassification.preview")
      return { ok: true, data: onPreview(input) };
    if (operation === "entity.list")
      return { ok: true, data: vocabulary(input) };
    if (operation === "entityMedia.displayImages")
      return { ok: true, data: {} };
    if (operation === "spendingClassification.apply") applied.push(input);
    throw new Error(`Unexpected synthetic operation ${operation}`);
  });
  render(
    <SellerReview
      vendorId={vendorId}
      onSaved={() => undefined}
      savedNotice={{ current: null }}
    />,
    { wrapper: harness.wrapper },
  );
  return applied;
}

it("sends only accepted lines, each marked as the suggestion shown", async () => {
  const requests: unknown[] = [];
  const applied = open(
    () => page(tools),
    (request) => {
      requests.push(request);
      return reviewed(request);
    },
  );
  const select = await screen.findByRole("button", {
    name: "Yes, Filter is Tools",
  });
  fireEvent.click(select);
  fireEvent.click(select);
  expect(screen.queryByRole("button", { name: /Review/u })).toBeNull();
  fireEvent.click(select);
  fireEvent.click(screen.getByRole("button", { name: "Review 1 change" }));
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(requests).toEqual([
    {
      request: {
        action: "expenseAssignments",
        assignments: [
          { expenseId: second, spendingCategoryId: tools, suggested: tools },
        ],
      },
    },
  ]);
  // Nothing is written before the confirm step.
  expect(applied).toEqual([]);
});

it("drops an accept and Accept all when the suggestions change", async () => {
  let current = page(coffee);
  open(
    () => current,
    () => {
      current = page(tools);
      throw new Error("A suggested category changed since you saw it.");
    },
  );
  expect(
    await screen.findByRole("button", { name: "Accept all 2 as Coffee" }),
  ).toBeVisible();
  fireEvent.click(
    screen.getByRole("button", { name: "Yes, Filter is Coffee" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Review 1 change" }));
  expect(await screen.findByText(/changed since you saw it/u)).toBeVisible();
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: /Accept all .* as/u }),
    ).toBeNull(),
  );
  // The row now suggests something nobody accepted.
  expect(screen.queryByRole("button", { pressed: true })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("leaves individually decided lines out of Accept all", async () => {
  const requests: unknown[] = [];
  const full = page(coffee);
  const line = full.expenses[0]!;
  open(
    () => ({
      seller: {
        ...full.seller!,
        expenseCount: 3,
        suggestions: [
          {
            spendingCategoryId: coffee,
            name: "Coffee",
            emoji: "☕",
            expenseCount: 3,
          },
        ],
        acceptAll: offer([first, second, third]),
      },
      expenses: [...full.expenses, { ...line, id: third, name: "Mug" }],
    }),
    (request) => {
      requests.push(request);
      return reviewed(request);
    },
  );
  await screen.findByRole("button", { name: "Accept all 3 as Coffee" });
  fireEvent.click(screen.getByRole("button", { name: "Yes, Beans is Coffee" }));
  const picker = screen.getByRole("combobox", {
    name: "Choose another category for Mug",
  });
  picker.focus();
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "Tools" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Accept 1 of 3 as Coffee" }),
  );
  expect(await screen.findByRole("dialog")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  // Both decisions are still there, and the choice carries what was shown.
  fireEvent.click(
    await screen.findByRole("button", { name: "Review 2 changes" }),
  );
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests).toEqual([
    {
      request: {
        action: "expenseAssignments",
        acceptAllFrom: [vendorId],
        assignments: [{ expenseId: second, spendingCategoryId: coffee }],
      },
    },
    {
      request: {
        action: "expenseAssignments",
        assignments: [
          { expenseId: first, spendingCategoryId: coffee, suggested: coffee },
          { expenseId: third, spendingCategoryId: tools, suggested: coffee },
        ],
      },
    },
  ]);
});

it("asks about sure guesses first and saves a runner-up from the rest", async () => {
  const requests: unknown[] = [];
  const full = page(tools);
  const runnerUp = {
    spendingCategoryId: tools,
    name: "Tools",
    emoji: null,
    probability: 0.2,
  };
  open(
    () => ({
      seller: { ...full.seller!, sureCount: 1 },
      expenses: full.expenses.map((row, index) => ({
        ...row,
        suggestion: {
          ...row.suggestion!,
          probability: index ? 0.9 : 0.6,
          runnerUp,
        },
      })),
    }),
    (request) => {
      requests.push(request);
      return reviewed(request);
    },
  );
  // Accept all covers only the sure guess, and the rest stay folded away.
  fireEvent.click(await screen.findByRole("button", { name: "Accept all 1" }));
  expect(await screen.findByRole("dialog")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("link", { name: /^Beans/u })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: "Not sure" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Tools/u }));
  fireEvent.click(screen.getByRole("button", { name: "Review 1 change" }));
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests).toEqual([
    {
      request: {
        action: "expenseAssignments",
        assignments: [
          { expenseId: second, spendingCategoryId: tools, suggested: tools },
        ],
      },
    },
    {
      request: {
        action: "expenseAssignments",
        assignments: [
          { expenseId: first, spendingCategoryId: tools, suggested: coffee },
        ],
      },
    },
  ]);
});

it("gives a fact a column where rows differ, and says a shared one once", async () => {
  const full = page(coffee);
  const [beans, filter] = full.expenses;
  const robin = {
    id: testShortcode("ledgerParty", "PTY-4K7M"),
    name: "Robin Example",
  };
  const household = {
    id: testShortcode("ledgerParty", "PTY-5K7M"),
    name: "Synthetic household",
  };
  const transaction = {
    description: "SYNTHETIC SHOP",
    category: "Transfer",
    account: {
      id: testShortcode("financialAccount", "FAC-4K7M"),
      name: "Synthetic card",
    },
    notes: null,
  };
  open(
    () => ({
      ...full,
      expenses: [
        {
          ...beans!,
          name: "Synthetic shop",
          amount: -10,
          purchaser: robin,
          beneficiaries: [{ party: robin, basis: "recorded" }],
          transaction,
          possibleOrigin: {
            id: third,
            name: "Grinder",
            date: "2026-08-20",
            amount: 50,
          },
        },
        {
          ...filter!,
          purchaser: robin,
          beneficiaries: [{ party: household, basis: "assumed_household" }],
          paymentApp: { person: null, memo: "Cabin" },
          transaction,
        },
        {
          ...beans!,
          id: third,
          name: "Mug",
          purchaser: robin,
          transaction,
          suggestion: null,
        },
      ],
    }),
    reviewed,
  );
  expect(
    await screen.findByRole("link", {
      name: /^Refund, no item details/u,
    }),
  ).toBeVisible();
  expect(screen.getByText("−$10.00")).toHaveClass("text-positive");
  expect(screen.getByRole("link", { name: /^Cabin · Filter/u })).toBeVisible();
  const headers = screen
    .getAllByRole("columnheader")
    .map((header) => header.textContent);
  for (const header of ["For", "Possible refund of"])
    expect(headers).toContain(header);
  // Every row shares these, so each is said once and has no column.
  for (const label of ["Bought by", "Bank says", "Paid with", "Bank record"]) {
    expect(headers).not.toContain(label);
    expect(screen.getAllByText(label)).toHaveLength(1);
  }
  expect(screen.getAllByRole("link", { name: /Synthetic card/u })).toHaveLength(
    1,
  );
  // No row has one.
  expect(screen.queryByText("Project")).toBeNull();
  // An assumed share is never shown as a recorded person.
  expect(screen.getByText("The buyer")).toBeVisible();
  expect(screen.getByText("Household")).toBeVisible();
  expect(screen.queryByText("Synthetic household")).toBeNull();
  expect(screen.queryByRole("button", { name: /Yes, Mug/u })).toBeNull();
});

it("collects sellers into one review and says when the next will not fit", async () => {
  harness = createEditorBrowserTestHarness();
  const requests: unknown[] = [];
  const codes = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) =>
      testShortcode(
        "expense",
        `EXP-${prefix}${String.fromCharCode(65 + Math.floor(index / 8))}${String.fromCharCode(65 + (index % 8))}`,
      ),
    );
  const seller = (
    id: string,
    name: string,
    acceptAll: ReturnType<typeof offer> | null,
    expenseCount: number,
  ) => ({
    vendor: { id: testShortcode("vendor", id), name },
    expenseCount,
    spent: 10,
    back: 0,
    unsuggestedCount: 0,
    sureCount: 0,
    suggestions: [
      { spendingCategoryId: coffee, name: "Coffee", emoji: "☕", expenseCount },
    ],
    acceptAll,
  });
  const small = offer([first]);
  const large = offer(codes("22", 64));
  const sellers = [
    seller("VEN-2AAA", "Small shop", small, 1),
    seller("VEN-3AAA", "Large shop", large, 64),
    seller("VEN-4AAA", "Other shop", offer(codes("33", 40)), 40),
    seller("VEN-5AAA", "Mixed shop", null, 2),
    seller("VEN-6AAA", "Huge shop", large, 101),
  ];
  restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "spendingClassification.unconfirmedSellers")
      return { ok: true, data: { sellerCount: 5, expenseCount: 208, sellers } };
    if (operation === "spendingClassification.preview") {
      requests.push(input);
      return { ok: true, data: reviewed(input) };
    }
    if (operation === "entity.list")
      return { ok: true, data: vocabulary(input) };
    throw new Error(`Unexpected synthetic operation ${operation}`);
  });
  function List() {
    const [accepted, setAccepted] = useState<
      Parameters<typeof SellerList>[0]["accepted"]
    >(new Map());
    return (
      <SellerList
        accepted={accepted}
        onAccept={setAccepted}
        onSaved={() => undefined}
        savedNotice={{ current: null }}
      />
    );
  }
  render(<List />, { wrapper: harness.wrapper });
  const accept = (name: string) =>
    screen.queryByRole("button", {
      name: `Accept the suggested category for ${name}`,
    });
  await screen.findByRole("list", { name: "Sellers" });
  // These have to be opened: one disagrees, one is larger than a review.
  expect(accept("Mixed shop")).toBeNull();
  expect(accept("Huge shop")).toBeNull();
  fireEvent.click(accept("Small shop")!);
  fireEvent.click(accept("Large shop")!);
  expect(screen.getByText(/2 sellers, 65 expenses/u)).toBeVisible();
  fireEvent.click(accept("Other shop")!);
  expect(screen.getByText(/Other shop was not added.*105/u)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Review 65 changes" }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests).toEqual([
    {
      request: {
        action: "expenseAssignments",
        acceptAllFrom: ["VEN-2AAA", "VEN-3AAA"],
        assignments: [...small.expenseIds, ...large.expenseIds].map(
          (expenseId) => ({ expenseId, spendingCategoryId: coffee }),
        ),
      },
    },
  ]);
});
