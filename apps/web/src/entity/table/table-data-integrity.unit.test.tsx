import type { RowSelectionState } from "@tanstack/react-table";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { attachTreeStatus } from "~/entity/hooks/use-server-tree-children";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { buildSelectColumn } from "~/ui/data-ink/table/row-selection";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  materializeCubbyColumns,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { useTableRowStep } from "~/ui/surfaces/side-panel";

import RTable from "./table";

type Item = { id: string; amount: number | null };
const column = createCubbyColumnHelper<Item>();
const columns = materializeCubbyColumns(
  createCubbyColumnCollection<Item>((add) => {
    add(column.accessor("id", { header: "Name" }));
    add(
      column.accessor("amount", {
        header: "Amount",
        meta: {
          valueKind: "money",
          valueUnavailable: (item) => item.amount === null,
        },
      }),
    );
  }),
);

const rows: Item[] = [
  { id: "first", amount: null },
  attachTreeStatus({ id: "loading", amount: null }, { kind: "loading" }),
  { id: "last", amount: null },
];

function StepButton() {
  const step = useTableRowStep();
  return (
    <button type="button" onClick={() => step(1)}>
      Next record
    </button>
  );
}

function Fixture({
  embedded,
  onStep,
}: {
  embedded?: boolean;
  onStep?: (id: string) => void;
}) {
  const table = useCubbyTable({
    data: rows,
    columns,
    getRowId: ({ id }) => id,
    meta: { serverTotals: { totalCount: 3, sums: { amount: 42.25 } } },
  });
  return (
    <RTable<Item>
      table={table}
      withoutImages="Synthetic table without images"
      embedded={embedded}
      onRowClick={onStep && ((row) => onStep(row.id))}
      currentRowId="first"
      inspector={
        onStep && {
          title: "Synthetic inspector",
          content: <StepButton />,
          onClose: () => {},
        }
      }
    />
  );
}

function setup() {
  const harness = createBrowserTestHarness();
  onTestFinished(() => harness.dispose());
  return { wrapper: harness.wrapper };
}

it.each([false, true])(
  "shows the authoritative sum with unavailable row values (embedded=%s)",
  (embedded) => {
    render(<Fixture embedded={embedded} />, setup());
    expect(screen.getByText("$42.25")).toBeInTheDocument();
  },
);

it("steps to the next record across a synthetic tree status row", () => {
  const onStep = vi.fn();
  render(<Fixture onStep={onStep} />, setup());
  fireEvent.click(screen.getByRole("button", { name: "Next record" }));
  expect(onStep).toHaveBeenCalledExactlyOnceWith("last");
});

const selectColumns = materializeCubbyColumns(
  createCubbyColumnCollection<Item>((add) => {
    add(buildSelectColumn<Item>());
    add(column.accessor("id", { header: "Name" }));
  }),
);

function PreviousRows({ previousRows }: { previousRows: boolean }) {
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const table = useCubbyTable({
    data: rows,
    columns: selectColumns,
    getRowId: ({ id }) => id,
    state: { rowSelection },
    onRowSelectionChange: setRowSelection,
    meta: { previousRows },
  });
  return (
    <>
      <output data-testid="selected">{Object.keys(rowSelection).length}</output>
      {/* No paging controls, as in an embedded list. */}
      <RTable<Item>
        table={table}
        withoutImages="Synthetic table without images"
        embedded
      />
    </>
  );
}

it("makes a replaced query's rows inert at once and unselectable", () => {
  const { container, rerender } = render(
    <PreviousRows previousRows={false} />,
    setup(),
  );
  const body = () => container.querySelector("tbody");
  const selectAll = () => screen.getByRole("checkbox", { name: "Select all" });
  expect(body()).not.toHaveAttribute("inert");

  rerender(<PreviousRows previousRows />);
  expect(body()).toHaveAttribute("inert");
  fireEvent.click(selectAll());
  expect(screen.getByTestId("selected")).toHaveTextContent("0");

  rerender(<PreviousRows previousRows={false} />);
  expect(body()).not.toHaveAttribute("inert");
  fireEvent.click(selectAll());
  expect(screen.getByTestId("selected")).toHaveTextContent("3");
});
