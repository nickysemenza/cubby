import {
  calendarBeneficiarySource,
  type CalendarItem,
} from "@cubby/schemas/calendar";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testCompleteDataQuality, testShortcode } from "@cubby/schemas/testing";
import { rawExpenseOut } from "@cubby/schemas/work-raw-read";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { createEntityMutationPort } from "~/entity/editing/use-entity-commands";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import type { EntityMutationTransport } from "~/entity/entity-mutation-command";
import {
  entityReadFixture,
  fieldValueFixture,
} from "~/entity/fields/field-envelope.fixtures";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import {
  entityBrowserMutationCommandSchema,
  type EntityBrowserMutationInput,
} from "~/server/entity-kernel/contracts";
import { buildFieldEnvelopeRow } from "~/server/generic/derived/repo/envelope";

import {
  CalendarInspectorBody,
  type CalendarItemInspectorOperations,
  EditableCalendarItem,
} from "./calendar-item-inspector";
import { calendarItemEditDescriptor } from "./calendar-kind-registry";
import {
  plantingCalendarSourceFixture,
  purchaseCalendarSourceFixture,
  expenseCalendarSourceFixture,
} from "./calendar-source.fixtures";

const expense: Extract<CalendarItem, { kind: "expense" }> = {
  kind: "expense",
  id: testShortcode("expense", "EXP-1111"),
  title: "Freezer tray",
  startDate: "2026-08-18",
  endDateExclusive: "2026-08-19",
  interaction: "move",
  cost: 79,
  future: true,
  source: expenseCalendarSourceFixture(
    testShortcode("expense", "EXP-1111"),
    "other",
    "Target",
  ),
  projectName: null,
  productName: "Souper Cubes",
};

const savedExpense: ExpenseOut = buildFieldEnvelopeRow({
  entity: "expense",
  schema: entityFieldEnvelopeSchemas.expense.detail,
  row: {
    attachments: [],
    displayImages: [],
    ...rawExpenseOut.parse({
      id: expense.id,
      name: "Large freezer tray",
      cost: 79,
      sourceCurrency: null,
      sourceCostMinor: null,
      date: "2026-08-18",
      lineKind: "principal",
      costType: "materials",
      lineBasis: "item_line",
      trade: "other",
      future: true,
      vendor: "Target",
      vendorId: null,
      vendorLogo: null,
      spendingCategoryName: null,
      projectId: null,
      projectName: null,
      productId: null,
      productName: "Souper Cubes",
      productQuantity: null,
      purchaseId: null,
      orderId: null,
      orderUrl: null,
      notes: null,
      url: null,
      purchaseDate: null,
      purchaseDisplayLabel: null,
      sourceClaims: [],
      beneficiaries: [],
      effectiveBeneficiaries: null,
      funders: [],
      createdAt: new Date("2026-08-18T12:00:00Z"),
      updatedAt: new Date("2026-08-18T12:00:00Z"),
      dataQuality: testCompleteDataQuality(),
    }),
  },
});

function editableDescriptor(item: CalendarItem) {
  const descriptor = calendarItemEditDescriptor(item);
  if (descriptor.mode !== "editable") {
    throw new Error("The test item must be editable.");
  }
  return descriptor;
}

function createCalendarOperations(
  beforeWrite: () => Promise<void> = async () => undefined,
) {
  const requests: EntityBrowserMutationInput[] = [];
  let refusal: Error | undefined;
  const mutation = entityMutation.mutate.withTransport(async ({ input }) => {
    const command = entityBrowserMutationCommandSchema.parse(input);
    requests.push(command);
    await beforeWrite();
    if (refusal) throw refusal;
    if (command.action === "update" && command.entity === "expense") {
      return {
        action: "update" as const,
        entity: "expense" as const,
        item: { id: savedExpense.id },
        appliedFields: [],
        sideEffects: {},
      };
    }
    throw new Error("Calendar inspector only issues expense updates.");
  });
  const transport: EntityMutationTransport = {
    execute: async (command) =>
      await mutation.forEntity(command.entity).call(command),
  };
  const inspectorOperations: CalendarItemInspectorOperations = {
    mutationPort: createEntityMutationPort(transport),
  };
  return {
    inspectorOperations,
    requests,
    refuse(error: Error) {
      refusal = error;
    },
  };
}

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

describe("EditableCalendarItem", () => {
  it("clears the date when the same edit sets a planned expense to zero", async () => {
    const calendar = createCalendarOperations();
    render(
      <EditableCalendarItem
        item={expense}
        edit={editableDescriptor(expense)}
        onCancel={() => undefined}
        operations={calendar.inspectorOperations}
      />,
      { wrapper: harness.wrapper },
    );
    expect(screen.queryByRole("button", { name: "Date unknown" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Planned cost"), {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Date unknown" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calendar.requests).toHaveLength(1));
    expect(calendar.requests[0]).toMatchObject({
      data: { cost: 0, date: null },
    });
  });

  it("submits one complete atomic update", async () => {
    const calendar = createCalendarOperations();
    render(
      <EditableCalendarItem
        item={expense}
        edit={editableDescriptor(expense)}
        onCancel={() => undefined}
        operations={calendar.inspectorOperations}
      />,
      { wrapper: harness.wrapper },
    );
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Large freezer tray" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(calendar.requests).toHaveLength(1));
    expect(calendar.requests[0]).toMatchObject({
      action: "update",
      entity: "expense",
      id: expense.id,
      data: {
        name: "Large freezer tray",
      },
    });
  });

  it("retains edited values and shows the inline error when saving fails", async () => {
    const calendar = createCalendarOperations();
    calendar.refuse(new Error("Ledger unavailable"));
    render(
      <EditableCalendarItem
        item={expense}
        edit={editableDescriptor(expense)}
        onCancel={() => undefined}
        operations={calendar.inspectorOperations}
      />,
      { wrapper: harness.wrapper },
    );
    const name = screen.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "Keep this edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Ledger unavailable")).toBeInTheDocument();
    expect(name).toHaveValue("Keep this edit");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("keeps plantings read-only with a full-record route", () => {
    const planting: Extract<CalendarItem, { kind: "planting" }> = {
      kind: "planting",
      source: plantingCalendarSourceFixture(
        testShortcode("planting", "PLT-3B2C"),
      ),
      id: testShortcode("planting", "PLT-3B2C"),
      milestone: "sowed",
      title: "Tomato · Brandywine",
      locationName: "Raised bed 2",
      plannedWindow: "Late spring",
      startDate: "2026-08-18",
      endDateExclusive: "2026-08-19",
      interaction: "read-only",
    };
    render(
      <CalendarInspectorBody item={planting} onCancel={() => undefined} />,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByText(/Planting dates are edited from the planting/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open full record" }),
    ).toHaveAttribute("href", `/garden/plantings/${planting.id}`);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("keeps actual expenses read-only with a full-record route", () => {
    render(
      <CalendarInspectorBody
        item={{ ...expense, interaction: "read-only", future: false }}
        onCancel={() => undefined}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByText(/Recorded expenses stay read-only/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open full record" }),
    ).toHaveAttribute("href", `/finance/expenses/${expense.id}`);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("renders purchase items and adjustments cleanly without repeating lines", () => {
    const purchaseId = testShortcode("purchase", "PUR-2222");
    const binLineId = testShortcode("expense", "EXP-2201");
    const boxLineId = testShortcode("expense", "EXP-2202");
    const taxLineId = testShortcode("expense", "EXP-2203");
    const discountLineId = testShortcode("expense", "EXP-2204");
    const boxProductId = testShortcode("product", "PRD-2202");
    const alexId = testShortcode("ledgerParty", "PTY-2201");
    const samId = testShortcode("ledgerParty", "PTY-2202");
    const purchaseItem: Extract<CalendarItem, { kind: "purchase" }> = {
      kind: "purchase",
      id: purchaseId,
      source: purchaseCalendarSourceFixture(purchaseId),
      title: "Acme Hardware",
      startDate: "2026-08-18",
      endDateExclusive: "2026-08-19",
      interaction: "read-only",
      occurrence: "original",
      cost: 28.16,
      ledgerAmount: 28.16,
      vendor: "Acme Hardware",
      basis: "stated_total",
      dateBasis: "purchase",
      purchaser: { id: alexId, name: "Alex", inherited: true },
      spendingContext: {
        beneficiarySources: [
          entityReadFixture(calendarBeneficiarySource, {
            id: binLineId,
            name: "Storage tote",
            fields: {
              effectiveBeneficiaries: fieldValueFixture(
                calendarBeneficiarySource.shape.fields.shape
                  .effectiveBeneficiaries,
                null,
              ),
            },
          }),
        ],
        projectNames: [],
        spendingCategories: [],
        productCategories: [
          {
            id: testShortcode("productCategory", "CAT-2201"),
            name: "Storage",
            emoji: null,
            amount: 5.96,
            lineCount: 1,
          },
        ],
        parties: [{ id: samId, name: "Sam", inherited: false }],
      },
      lines: [
        {
          id: binLineId,
          name: "Storage tote",
          cost: 24.88,
          lineKind: "principal",
          productId: null,
          productName: null,
          productQuantity: 2,
          productImage: null,
        },
        {
          id: boxLineId,
          name: "Moving box",
          cost: 5.96,
          lineKind: "principal",
          productId: boxProductId,
          productName: "Moving box",
          productQuantity: 1,
          productImage: null,
        },
        {
          id: discountLineId,
          name: "Discounts",
          cost: -4.92,
          lineKind: "discount",
          productId: null,
          productName: null,
          productQuantity: null,
          productImage: null,
        },
        {
          id: taxLineId,
          name: "Taxes",
          cost: 2.24,
          lineKind: "tax",
          productId: null,
          productName: null,
          productQuantity: null,
          productImage: null,
        },
      ],
    };

    render(
      <CalendarInspectorBody item={purchaseItem} onCancel={() => undefined} />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("Bought by")).toBeInTheDocument();
    expect(screen.getByText("Alex")).toBeInTheDocument();
    expect(screen.getByText("For")).toBeInTheDocument();
    expect(screen.getByText("Sam")).toBeInTheDocument();
    expect(screen.queryByText("Amount basis")).toBeNull();
    expect(screen.queryByText("By item category")).toBeNull();
    expect(screen.getAllByText("Storage tote")).toHaveLength(1);
    expect(screen.getAllByText("Moving box")).toHaveLength(1);
    expect(screen.getByText("×2")).toBeInTheDocument();
    expect(screen.getByLabelText("Purchase adjustments")).toHaveTextContent(
      "Discounts",
    );
    expect(screen.getByLabelText("Purchase adjustments")).toHaveTextContent(
      "Taxes",
    );
  });
});

it("owns mobile calendar form actions and blocks dismissal during its write", async () => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    })),
  );
  let finish: () => void = () => undefined;
  const write = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const operations = createCalendarOperations(async () => {
    await write;
  });
  const close = vi.fn();
  const saved = vi.fn();
  try {
    render(
      <CalendarInspectorBody
        item={expense}
        onCancel={close}
        onSaved={saved}
        operations={operations.inspectorOperations}
        overlay={{ open: true, onOpenChange: close }}
      />,
      { wrapper: harness.wrapper },
    );
    fireEvent.change(await screen.findByRole("textbox", { name: "Name" }), {
      target: { value: "Large freezer tray" },
    });
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toHaveAttribute("form");
    expect(document.querySelector('[data-slot="overlay-actions"]')).toBeNull();
    fireEvent.click(save);
    await waitFor(() => expect(operations.requests).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
    finish();
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  } finally {
    vi.unstubAllGlobals();
  }
});

type ExpenseOut = DetailRecordOf<"expense">;
