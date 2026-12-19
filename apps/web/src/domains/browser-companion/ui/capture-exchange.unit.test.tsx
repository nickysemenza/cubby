import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { CaptureExchange } from "./capture-exchange";

it("opens each side independently and keeps remote markup inert", () => {
  const { container } = render(
    <CaptureExchange
      source="synthetic"
      data={{
        request: { sectionHint: "Order history" },
        response: {
          observation: { text: '<img src="https://shop.example/remote.png">' },
        },
      }}
    />,
  );
  expect(screen.queryByText(/Order history/)).toBeNull();
  fireEvent.click(screen.getByText("To Chrome · request"));
  expect(screen.getByText(/Order history/)).toBeTruthy();
  expect(screen.queryByText(/remote.png/)).toBeNull();
  fireEvent.click(screen.getByText("From Chrome · saved report"));
  expect(screen.getByText(/remote.png/)).toBeTruthy();
  expect(container.querySelector("img")).toBeNull();
});
it("distinguishes seeded pages from missing requests and unfinished reads", () => {
  const { rerender } = render(
    <CaptureExchange
      source="Run history"
      data={{ seed: true, request: null, response: { status: "completed" } }}
    />,
  );
  expect(screen.getByText(/No command was sent/)).toBeTruthy();
  rerender(
    <CaptureExchange
      source="production"
      data={{ request: null, response: null }}
    />,
  );
  expect(screen.getByText(/Request unavailable/)).toBeTruthy();
  expect(screen.getByText(/No report was recorded/)).toBeTruthy();
});
