import { inventoryFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/inventory";
import { testShortcode } from "@cubby/schemas/testing";
import {
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { locationEntityActions } from "~/domains/location/ui/plugin";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";

import { useDiscardInventoryAction } from "./discard-inventory-action";
import { useMoveInventoryEntityAction } from "./inventory-location-entity-actions";
import { inventoryEntityActions } from "./plugin";

const inventoryListItemOut = inventoryFieldEnvelopeSchemas.list;

const inventoryRow = {
  id: testShortcode("inventory", "INV-4K7M"),
  fields: {
    amount: fieldValueFixture(inventoryListItemOut.shape.fields.shape.amount, {
      value: 2,
      unit: "each",
    }),
    locationId: fieldValueFixture(
      inventoryListItemOut.shape.fields.shape.locationId,
      testShortcode("location", "LOC-4K7M"),
    ),
  },
  location: {
    id: testShortcode("location", "LOC-4K7M"),
    name: "Garage shelf",
  },
  product: { name: "Router gasket" },
};

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

function MoveInventoryActionHarness({
  onResolved,
  row = inventoryRow,
}: {
  onResolved: (success: boolean) => void;
  row?: typeof inventoryRow;
}) {
  const action = useMoveInventoryEntityAction();
  const availability = action.availability?.({
    entity: "inventory",
    surface: "selection",
    rows: [row],
  });
  const stageMove = () => {
    const pending = action.run?.([row]);
    if (pending) void pending.then((result) => onResolved(result.success));
  };

  return (
    <>
      <output aria-label="Move availability">
        {availability?.status === "disabled"
          ? availability.reason
          : availability?.status}
      </output>
      <button type="button" onClick={stageMove}>
        Stage inventory move
      </button>
      {action.dialog}
    </>
  );
}

describe("inventory and location action catalog", () => {
  it("keeps declared action order and surfaces stable", () => {
    expect(inventoryEntityActions.map(({ id, verb }) => id ?? verb)).toEqual([
      "move-inventory",
      "discard",
      "adjust-inventory-amount",
    ]);
    expect(locationEntityActions.map(({ id }) => id)).toEqual([
      "print-location-labels",
      "move-location-under",
    ]);
    expect(inventoryEntityActions[0]).toMatchObject({
      id: "move-inventory",
      entities: ["inventory"],
      surfaces: ["row", "selection", "inspector", "detail"],
    });
  });

  it("parses a selected inventory row before opening the real move dialog", async () => {
    const discard = renderHook(() => useDiscardInventoryAction(), {
      wrapper: harness.wrapper,
    });
    const discardRow = {
      ...inventoryRow,
      product: {
        ...inventoryRow.product,
        id: testShortcode("product", "PRD-4K7M"),
      },
    };
    expect(
      discard.result.current.availability?.({
        entity: "inventory",
        surface: "row",
        rows: [discardRow],
      }),
    ).toEqual({ status: "available" });
    const resolved: boolean[] = [];
    render(
      <MoveInventoryActionHarness
        onResolved={(success) => resolved.push(success)}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Stage inventory move" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Move 1 Item?" }),
    ).toBeVisible();
    expect(screen.getByText("Router gasket - 2 each")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(resolved).toEqual([false]));
  });
  it("refuses a missing quantity without inventing a move snapshot", async () => {
    const resolved: boolean[] = [];
    const missing = fieldValueFixture(
      inventoryListItemOut.shape.fields.shape.amount,
      undefined,
    );
    const discard = renderHook(() => useDiscardInventoryAction(), {
      wrapper: harness.wrapper,
    });
    const discardRow = {
      ...inventoryRow,
      amount: { value: 99, unit: "each" },
      product: {
        ...inventoryRow.product,
        id: testShortcode("product", "PRD-4K7M"),
      },
      fields: { ...inventoryRow.fields, amount: missing },
    };
    expect(
      discard.result.current.availability?.({
        entity: "inventory",
        surface: "row",
        rows: [discardRow],
      }),
    ).toEqual({ status: "hidden" });
    render(
      <MoveInventoryActionHarness
        row={{
          ...inventoryRow,
          fields: {
            ...inventoryRow.fields,
            amount: missing,
          },
        }}
        onResolved={(success) => resolved.push(success)}
      />,
      { wrapper: harness.wrapper },
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Stage inventory move" }),
    );
    await waitFor(() => expect(resolved).toEqual([false]));
    expect(
      screen.queryByRole("heading", { name: "Move 1 Item?" }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText("Move availability")).toHaveTextContent(
      "Inventory amount is unavailable.",
    );
  });
});
