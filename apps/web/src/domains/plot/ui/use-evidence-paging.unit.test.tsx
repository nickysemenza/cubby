import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { Table } from "~/ui/primitives/table";

import { useEvidencePaging } from "./use-evidence-paging";

function EvidenceFixture({ received }: { received: boolean }) {
  const { pageIndex, view } = useEvidencePaging("synthetic");
  const stale = pageIndex === 1 && !received;
  const rowLabel = pageIndex === 0 || stale ? "First result" : "Second result";
  const table = view({ pageSize: 1, itemCount: 1, totalCount: 2, stale });
  return (
    <>
      <button type="button" onClick={table.pagination.onNext}>
        Next results
      </button>
      <Table onKeyDown={table.onKeyDown}>
        <tbody>
          <tr key={rowLabel} {...table.recordRow(0)}>
            <td>{rowLabel}</td>
          </tr>
        </tbody>
      </Table>
    </>
  );
}

it("moves keyboard focus once the destination page replaces placeholder rows", () => {
  const { rerender } = render(<EvidenceFixture received={false} />);
  const first = screen.getByRole("row", { name: "First result" });
  first.focus();
  fireEvent.keyDown(first, { key: "PageDown" });
  expect(first).toHaveFocus();

  rerender(<EvidenceFixture received />);
  expect(screen.getByRole("row", { name: "Second result" })).toHaveFocus();
});

it("leaves focus on the pagination control when activated by pointer", () => {
  const { rerender } = render(<EvidenceFixture received={false} />);
  const button = screen.getByRole("button", { name: "Next results" });
  button.focus();
  fireEvent.click(button);
  rerender(<EvidenceFixture received />);
  expect(button).toHaveFocus();
});
