import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { useRecordKeys } from "./record-chrome";

function Rows({
  onWhy,
  onOpen,
}: {
  onWhy: () => void;
  onOpen: (name: string) => void;
}) {
  const workspace = useRef<HTMLDivElement>(null);
  useRecordKeys(workspace, true);
  return (
    <div ref={workspace}>
      <section data-detail-section="parts">
        <table>
          <tbody>
            {["Elbow", "Tee"].map((name) => (
              <tr key={name} data-slot="table-row">
                <td>
                  <button type="button" onClick={onWhy}>
                    Why this cover
                  </button>
                </td>
                <td>
                  <a
                    href={`#${name}`}
                    onClick={(event) => {
                      event.preventDefault();
                      onOpen(name);
                    }}
                  >
                    {name}
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr data-slot="table-row">
              <td colSpan={2}>2 rows</td>
            </tr>
          </tfoot>
        </table>
      </section>
    </div>
  );
}

it("walks the rows but not the footer, and Enter opens the row's own link", () => {
  const onWhy = vi.fn();
  const onOpen = vi.fn();
  render(<Rows onWhy={onWhy} onOpen={onOpen} />);
  for (const key of ["j", "j", "j", "Enter"])
    fireEvent.keyDown(document.body, { key });
  expect(
    screen.getByRole("link", { name: "Tee" }).closest("tr"),
  ).toHaveAttribute("data-row-cursor");
  expect(onOpen.mock.calls).toEqual([["Tee"]]);
  expect(onWhy).not.toHaveBeenCalled();
});
