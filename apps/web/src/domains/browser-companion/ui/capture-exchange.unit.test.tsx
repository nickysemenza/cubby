import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { Unfolded } from "~/ui/surfaces/disclosure";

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
  "omits legacy photo groups without positions while keeping raw saved reports inspectable in %s",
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
    expect(screen.queryByText("Photos by order")).toBeNull();
    expect(screen.queryByText("Photos in page order")).toBeNull();
    fireEvent.click(screen.getByText("From Chrome · saved report"));
    expect(screen.getByText(/"imageRefs"/)).toBeTruthy();
    expect(screen.getByText(/"SYN-110"/)).toBeTruthy();
    expect(screen.getByText(/"Tea cup"/)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  },
);

it.each(["Corpus", "Run history"])(
  "shows photos in page order with repeats and order link markers in %s",
  (source) => {
    const { container } = render(
      <CaptureExchange
        source={source}
        data={{
          request: null,
          response: {
            observation: {
              visibleOrders: [
                {
                  orderId: "SYN-110",
                  linkRef: "l1",
                  ...(source === "Run history" && { imageRefs: ["i2"] }),
                },
              ],
              links: [
                {
                  ref: "l1",
                  kind: "order",
                  label: "View order",
                  href: "https://shop.example/orders/110",
                },
                {
                  ref: "l2",
                  kind: "order",
                  label: "Older order",
                  href: "https://shop.example/orders/100",
                },
                {
                  ref: "l3",
                  kind: "other",
                  label: "Help",
                  href: "https://shop.example/help",
                },
              ],
              images: [
                {
                  ref: "i1",
                  alt: "Tea cup",
                  width: 200,
                  height: 200,
                  src: "https://shop.example/cup.jpg",
                },
                {
                  ref: "i2",
                  alt: "",
                  width: 200,
                  height: 200,
                  src: "https://shop.example/bowl.jpg",
                },
              ],
              positions: [
                { ref: "l2", offset: 40 },
                { ref: "l1", offset: 0 },
                { ref: "i1", offset: 10 },
                { ref: "l3", offset: 15 },
                { ref: "i1", offset: 20 },
                { ref: "i2", offset: 30 },
              ],
            },
          },
        }}
      />,
    );
    fireEvent.click(screen.getByText("Photos in page order"));
    expect(screen.queryByText("Photos by order")).toBeNull();
    expect(
      screen.getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual([
      "l1 Order SYN-110",
      "i1 Tea cup",
      "i1 Tea cup",
      "i2 Unlabelled photo",
      "l2 Order link",
    ]);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).not.toContain("shop.example");
  },
);

it("shows the recorded durations once for either report shape and keeps old samples readable", () => {
  const old = { load: 10, settle: 350, read: 40, images: 100 };
  const captureMs = {
    ...old,
    imagePhases: { fetch: 0, encode: 20, reserve: 30, upload: 70 },
  };
  const view = (response: Record<string, unknown>, showTimings = true) => (
    <CaptureExchange
      source="synthetic"
      data={{ request: null, response }}
      showTimings={showTimings}
    />
  );
  const { rerender } = render(view({ captureMs: old }));
  expect(screen.getByText(/100ms staging images/)).toBeTruthy();
  expect(screen.queryByText(/Longest image/)).toBeNull();
  for (const response of [
    { captureMs },
    { observation: { captureMs } },
    { captureMs: old, observation: { captureMs } },
  ]) {
    rerender(view(response));
    expect(
      screen.getByText(/0ms fetch · 20ms encode · 30ms reserve · 70ms upload/),
    ).toBeTruthy();
    expect(screen.getAllByText(/On device/)).toHaveLength(1);
  }
  rerender(view({ captureMs }, false));
  expect(screen.queryByText(/On device/)).toBeNull();
  rerender(view({ captureMs: { ...old, images: -1 } }));
  expect(screen.queryByText(/On device/)).toBeNull();
});

it.each(["Corpus", "Run history"])(
  "discloses collapsed items as inert plain-text rows distinct from visible evidence in %s",
  (source) => {
    const items = [
      "Saucer Qty: 1 $5.00",
      "Saucer Qty: 1 $5.00",
      '<a href="https://shop.example/item">Kettle</a> <img src="https://shop.example/kettle.png">',
    ];
    render(
      <Unfolded>
        <CaptureExchange
          source={source}
          data={{
            request: null,
            response: {
              observation: {
                text: "Order total $15.00",
                collapsedItems: items,
              },
            },
          }}
        />
      </Unfolded>,
    );

    const trigger = screen.getByRole("button", {
      name: "Collapsed items",
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(
      trigger.closest("[data-slot='disclosure-summary']")?.textContent,
    ).toContain("3");
    expect(screen.queryByText(/Saucer/)).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen.getByText(/only visible text can support a quote/i),
    ).toBeTruthy();

    const list = screen.getByRole("list", { name: "Collapsed items" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(items);
    expect(
      list.querySelector(
        "a, button, img, [role='button'], [role='link'], [tabindex]",
      ),
    ).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list", { name: "Collapsed items" })).toBeNull();
  },
);

it("omits the collapsed items disclosure on old or empty reports", () => {
  const view = (response: Record<string, unknown> | null) => (
    <CaptureExchange source="Run history" data={{ request: null, response }} />
  );
  const { rerender } = render(view(null));
  expect(screen.queryByRole("button", { name: /Collapsed items/i })).toBeNull();

  for (const response of [
    { status: "completed" },
    { observation: { text: "Order total $15.00" } },
    { observation: { collapsedItems: [] } },
    { observation: { collapsedItems: [""] } },
  ]) {
    rerender(view(response));
    expect(
      screen.queryByRole("button", { name: /Collapsed items/i }),
    ).toBeNull();
  }
});
