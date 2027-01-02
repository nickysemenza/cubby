import { render, waitFor } from "@testing-library/react";
import { type ReactNode } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { HeaderLabel } from "~/entity/table/table-header-layout";
import { MiddleTruncate } from "~/ui/data-ink/middle-truncate";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";

import { CELL_RAIL_BUTTON_CLASS, CellFrame } from "./cell-frame";
import { rowLineClasses, TABLE_GEOMETRY } from "./density";
import { RowActiveProvider } from "./row-activity";

// At the fixed row height, overflow must keep values and nested controls reachable.

function Fixture({
  cells,
  header = "Value",
  active = true,
  dense = false,
}: {
  cells: Array<{
    id: string;
    width: number;
    content: ReactNode;
    numeric?: boolean;
  }>;
  header?: string;
  active?: boolean;
  /** Under the toolbar's 28px dense toggle. */
  dense?: boolean;
}) {
  return (
    <div
      style={{ width: 900 }}
      data-table-density={dense ? "dense" : undefined}
    >
      <Table className="table-fixed border-separate border-spacing-0 text-sm">
        <TableHeader>
          <TableRow>
            {cells.map((cell, index) => (
              <TableHead
                key={cell.id}
                data-column-id={`c${index}`}
                data-testid={`head-${index}`}
                className="px-1 text-xs"
                style={{ width: cell.width }}
              >
                <HeaderLabel label={header}>{header}</HeaderLabel>
              </TableHead>
            ))}
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          <RowActiveProvider value={active}>
            <TableRow data-cell-row="0" className="table-record-row">
              {cells.map((cell, index) => (
                <TableCell
                  key={cell.id}
                  data-column-id={`c${index}`}
                  data-testid={`cell-${index}`}
                  className={`${rowLineClasses("single").cellClass}${cell.numeric ? " text-right" : ""}`}
                  style={{ width: cell.width, maxWidth: cell.width }}
                >
                  <div className={rowLineClasses("single").cellContentClass}>
                    <div className="min-w-0">{cell.content}</div>
                  </div>
                </TableCell>
              ))}
              <TableCell />
            </TableRow>
          </RowActiveProvider>
        </TableBody>
      </Table>
    </div>
  );
}

const rect = (element: Element) => element.getBoundingClientRect();

const LONG_NAME =
  "Synthetic Events · May 14, 2027 (planner retainer 4 of 4) with a long tail";

describe("table density", () => {
  it("overlays the explanation on the active row without reserving width", async () => {
    await page.viewport(1440, 900);
    const explain = (
      <button
        type="button"
        aria-label="Explain"
        className={CELL_RAIL_BUTTON_CLASS}
      >
        i
      </button>
    );
    const cells = [
      {
        id: "c9",
        width: 120,
        content: (
          <CellFrame overlay trailing={explain}>
            {LONG_NAME}
          </CellFrame>
        ),
      },
      {
        id: "c10",
        width: 64,
        numeric: true,
        content: (
          <CellFrame overlay trailing={explain}>
            12
          </CellFrame>
        ),
      },
    ];
    const idle = render(<Fixture active={false} cells={cells} />);
    expect(idle.queryAllByRole("button", { name: "Explain" })).toHaveLength(0);
    const idleWidths = [0, 1].map((index) => {
      const cell = idle.getByTestId(`cell-${index}`);
      const value = cell.querySelector("[data-cell-value]");
      const frame = cell.querySelector("[data-cell-frame]");
      if (!value || !frame) throw new Error("missing cell frame");
      expect(rect(value).width).toBe(rect(frame).width);
      return rect(value).width;
    });
    idle.unmount();

    const view = render(<Fixture cells={cells} />);
    const [text, number] = view.getAllByRole("button", { name: "Explain" });
    if (!text || !number) throw new Error("missing explanations");
    for (const index of [0, 1]) {
      const value = view
        .getByTestId(`cell-${index}`)
        .querySelector("[data-cell-value]");
      if (!value) throw new Error("missing value");
      expect(rect(value).width).toBe(idleWidths[index]);
    }
    const textFrame = view
      .getByTestId("cell-0")
      .querySelector("[data-cell-frame]");
    const numberFrame = view
      .getByTestId("cell-1")
      .querySelector("[data-cell-frame]");
    if (!textFrame || !numberFrame) throw new Error("missing frames");
    // Text ends under the ⓘ; a right-aligned number keeps its digits clear.
    expect(Math.round(rect(text).right)).toBe(
      Math.round(rect(textFrame).right),
    );
    expect(Math.round(rect(number).left)).toBe(
      Math.round(rect(numberFrame).left),
    );
  });

  it("puts nested rails side by side", async () => {
    await page.viewport(1440, 900);
    const button = (label: string) => (
      <button
        type="button"
        aria-label={label}
        className={CELL_RAIL_BUTTON_CLASS}
      >
        i
      </button>
    );
    const view = render(
      <Fixture
        cells={[
          {
            id: "c12",
            width: 96,
            numeric: true,
            content: (
              <CellFrame overlay trailing={button("Explain")}>
                <CellFrame overlay trailing={button("Open related")}>
                  3
                </CellFrame>
              </CellFrame>
            ),
          },
        ]}
      />,
    );
    for (const label of ["Explain", "Open related"]) {
      const target = view.getByRole("button", { name: label });
      const box = rect(target);
      expect(
        document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        ),
      ).toBe(target);
    }
  });

  // Regression: 20px pills wrapped to a second line the cell clipped
  // through the middle; only 12px chips fit two lines.
  it.each([
    ["comfortable", false],
    ["dense", true],
  ] as const)(
    "never wraps pill-height chips to a clipped second line (%s)",
    async (density, dense) => {
      await page.viewport(1440, 900);
      const labels = ["Restores a link", "Clears a gap", "Needs a look"];
      const view = render(
        <Fixture
          dense={dense}
          cells={[
            {
              id: "c5b",
              width: 140,
              content: (
                <ChipCluster
                  items={labels.map((label) => ({
                    key: label,
                    label,
                    node: (
                      <span style={{ display: "block", height: 20 }}>
                        {label}
                      </span>
                    ),
                  }))}
                />
              ),
            },
          ]}
        />,
      );
      const cell = view.getByTestId("cell-0");
      await waitFor(() =>
        expect(cell.querySelector("[data-chip-overflow]")).not.toBeNull(),
      );
      const shown = [...cell.querySelectorAll<HTMLElement>("[data-chip]")];
      const tops = new Set(shown.map((chip) => Math.round(rect(chip).top)));
      expect(tops.size).toBe(1);
      expect(Math.round(rect(cell).height)).toBe(TABLE_GEOMETRY[density].row);
    },
  );

  it("keeps a code's first and last four characters when it truncates", async () => {
    await page.viewport(1440, 900);
    const view = render(
      <Fixture
        cells={[
          {
            id: "c6",
            width: 88,
            content: (
              <MiddleTruncate
                code
                text="113-2171451-2151435"
                className="font-mono"
              />
            ),
          },
        ]}
      />,
    );
    const cell = view.getByTestId("cell-0");
    for (const end of ["113-", "…", "1435"]) {
      const part = view.getByText(end, { exact: true });
      expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth);
      expect(rect(part).width).toBeGreaterThan(0);
      expect(rect(part).right).toBeLessThanOrEqual(rect(cell).right);
    }
  });

  it.each([1, 4])(
    "keeps the first named chip when %i tall chips overflow",
    async (count) => {
      await page.viewport(1440, 900);
      const chip = (label: string) => ({
        key: label,
        label,
        node: (
          <span
            className="min-w-0 truncate"
            style={{ display: "block", height: 32 }}
          >
            {label}
          </span>
        ),
      });
      const view = render(
        <Fixture
          cells={[
            {
              id: "c17",
              width: 64,
              content: (
                <ChipCluster
                  items={["Household equipment", "beta", "gamma", "delta"]
                    .slice(0, count)
                    .map(chip)}
                />
              ),
            },
          ]}
        />,
      );
      const cluster = view
        .getByTestId("cell-0")
        .querySelector<HTMLElement>("[data-cell-wrap]");
      if (!cluster) throw new Error("missing cluster");
      await waitFor(() =>
        expect(cluster.scrollHeight).toBeLessThanOrEqual(cluster.clientHeight),
      );
      const first = cluster.querySelector<HTMLElement>("[data-chip]");
      if (!first) throw new Error("missing named chip");
      expect(first.textContent).toBe("Household equipment");
      expect(rect(first).width).toBeGreaterThan(0);
      expect(rect(first).bottom).toBeLessThanOrEqual(rect(cluster).bottom);
      expect(rect(first).right).toBeLessThanOrEqual(rect(cluster).right);
      const overflow = cluster.querySelector("[data-chip-overflow]");
      expect(overflow?.textContent ?? null).toBe(
        count === 1 ? null : `+${count - 1}`,
      );
      expect(Math.round(rect(view.getByTestId("cell-0")).height)).toBe(
        TABLE_GEOMETRY.comfortable.row,
      );
    },
  );
});
