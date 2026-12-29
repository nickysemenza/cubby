import { act, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { RelationalMatrix } from "./relational-matrix";

const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();

beforeEach(() => {
  writeText.mockClear();
  const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return () => {
    if (previous) Object.defineProperty(navigator, "clipboard", previous);
    else Reflect.deleteProperty(navigator, "clipboard");
  };
});

it("copies exact body and pinned footer totals while showing compact values", async () => {
  const footer = [
    {
      key: "totals",
      label: "Total",
      cell: () => "1.2k",
      pinnedCell: (key: string) => (key === "total" ? "$1,234" : "2"),
      exportCell: () => "1234.56",
      exportPinnedCell: (key: string) =>
        key === "total" ? "1234.56" : undefined,
    },
  ];
  render(
    <RelationalMatrix
      cornerLabel="Category"
      rows={[
        {
          id: "row",
          depth: 0,
          hasChildren: false,
          expanded: false,
          matched: true,
          childCount: 0,
          data: null,
        },
      ]}
      columns={[{ key: "spend", title: "Spend", data: null }]}
      leadingColumns={[{ key: "count", header: "Count", cell: () => "2" }]}
      trailingColumns={[{ key: "total", header: "Total", cell: () => "1.2k" }]}
      renderRowHeader={(row) => row.id}
      renderColumnHeader={(column) => column.title}
      getCell={() => ({
        content: "1.2k",
        exportText: "1234.56",
        numericValue: 1234.56,
      })}
      footer={footer}
    />,
  );
  expect(screen.getByText("$1,234")).toBeTruthy();
  await act(async () =>
    screen.getByRole("button", { name: "Copy TSV" }).click(),
  );
  expect(writeText).toHaveBeenCalledExactlyOnceWith(
    "Category\tCount\tSpend\tTotal\nrow\t2\t1234.56\t1.2k\nTotal\t2\t1234.56\t1234.56",
  );
});

it("keeps a half-percent credit visible in percentage mode and exports", async () => {
  render(
    <RelationalMatrix
      cornerLabel="Project"
      rows={[
        {
          id: "row",
          depth: 0,
          hasChildren: false,
          expanded: false,
          matched: true,
          childCount: 0,
          data: null,
        },
      ]}
      columns={[
        { key: "credit", title: "Credit", data: -5 },
        { key: "spend", title: "Spend", data: 1005 },
      ]}
      renderRowHeader={(row) => row.id}
      renderColumnHeader={(column) => column.title}
      getCell={(_, column) => ({
        content: String(column.data),
        numericValue: column.data,
      })}
    />,
  );
  await act(async () => screen.getByRole("button", { name: "% Row" }).click());
  const displayedShare = screen.queryByText("-1%");
  await act(async () =>
    screen.getByRole("button", { name: "Copy TSV" }).click(),
  );
  expect(writeText).toHaveBeenCalledExactlyOnceWith(
    "Project\tCredit\tSpend\nrow\t-1%\t100%",
  );
  expect(displayedShare).toBeTruthy();
});
