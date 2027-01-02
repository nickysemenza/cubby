import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { StoredRecordPanel } from "./stored-record-panel";

it("shows omitted JSON beside a keyboard-focusable record", () => {
  render(
    <StoredRecordPanel
      entity="shopOrder"
      record={{
        orderStatusToken: "synthetic-order-token",
        total: null,
        rawPayload: { label: "synthetic-raw-order" },
      }}
    />,
  );
  expect(screen.getByText(/Exactly what is saved, with IDs/u)).toBeTruthy();
  expect(screen.getByText(/Raw JSON omitted for/u).textContent).toContain(
    "rawPayload",
  );
  const record = screen.getByLabelText("Stored record");
  expect(record.querySelector("pre")).toBeTruthy();
  expect(record.tabIndex).toBe(0);
  record.focus();
  expect(document.activeElement).toBe(record);
  expect(record.textContent).toBe(
    JSON.stringify({ orderStatusToken: "Recorded", total: null }, null, 2),
  );
});
