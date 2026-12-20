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

it.each(["synthetic", "Run history"])(
  "shows saved photo groups without fetching images in %s",
  (source) => {
    const { container } = render(
      <CaptureExchange
        source={source}
        data={{
          request: null,
          response: {
            observation: {
              visibleOrders: [
                { orderId: "SYN-110", linkRef: "l1", imageRefs: ["i1", "i2"] },
                { orderId: "SYN-220", linkRef: "l2" },
              ],
              images: [
                {
                  ref: "i1",
                  alt: "Tea cup",
                  width: 200,
                  height: 200,
                  src: "https://shop.example/cup.jpg",
                },
              ],
            },
          },
        }}
      />,
    );
    fireEvent.click(screen.getByText("Photos by order"));
    expect(screen.getByText("Order SYN-110")).toBeTruthy();
    expect(screen.getByText(/Tea cup/)).toBeTruthy();
    expect(screen.getByText(/Photo unavailable/)).toBeTruthy();
    expect(screen.queryByText(/SYN-220/)).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  },
);
