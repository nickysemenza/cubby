import { act, fireEvent, render, screen } from "@testing-library/react";
import { Suspense, use, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { QuerySection } from "~/ui/primitives/query-section";

import { Visualization, visualizationState } from "./visualization";

function Engine() {
  const [selection, setSelection] = useState("none");
  return (
    <button type="button" onClick={() => setSelection("selected")}>
      {selection}
    </button>
  );
}

describe("Visualization query presentation", () => {
  it("keeps the renderer and selection mounted through refresh failure and retry", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <Visualization state={{ status: "ready" }}>
        <Engine />
      </Visualization>,
    );
    fireEvent.click(screen.getByRole("button", { name: "none" }));
    const engine = screen.getByRole("button", { name: "selected" });
    rerender(
      <Visualization
        state={{
          status: "ready",
          refreshError: new Error("SQLSTATE 08006 synthetic refresh"),
          onRetry,
        }}
      >
        <Engine />
      </Visualization>,
    );
    expect(screen.getByRole("button", { name: "selected" })).toBe(engine);
    expect(screen.getByRole("status")).toHaveTextContent(
      "SQLSTATE 08006 synthetic refresh",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
    rerender(
      <Visualization state={{ status: "ready" }}>
        <Engine />
      </Visualization>,
    );
    expect(screen.getByRole("button", { name: "selected" })).toBe(engine);
  });

  it("shows initial errors and retry instead of loading, and never retains another scope", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <Visualization state={{ status: "ready" }}>
        <Engine />
      </Visualization>,
    );
    rerender(
      <Visualization
        state={visualizationState({
          data: undefined,
          isLoading: false,
          error: new Error("SQLSTATE 23514 synthetic scope"),
          onRetry,
          empty: false,
        })}
      >
        <Engine />
      </Visualization>,
    );
    expect(screen.queryByRole("button", { name: "none" })).toBeNull();
    expect(screen.queryByText("Loading visualization…")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "SQLSTATE 23514 synthetic scope",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("distinguishes successful empty results from loading and refresh errors", () => {
    const onRetry = vi.fn();
    expect(
      visualizationState({
        data: [],
        isLoading: false,
        error: null,
        empty: true,
        onRetry,
      }).status,
    ).toBe("empty");
    expect(
      visualizationState({
        data: undefined,
        isLoading: true,
        error: null,
        empty: false,
        onRetry,
      }).status,
    ).toBe("loading");
    const error = new Error("synthetic refresh");
    expect(
      visualizationState({
        data: [],
        isLoading: false,
        error,
        empty: true,
        onRetry,
      }),
    ).toMatchObject({ status: "empty", refreshError: error, onRetry });
  });
});

it("animates only the content of each section when siblings reveal together", async () => {
  const arrival = Promise.withResolvers<void>();
  const first = vi.fn();
  const second = vi.fn();
  const unrelated = vi.fn();

  function Content({ label, animate }: { label: string; animate: () => void }) {
    use(arrival.promise);
    return (
      <div
        ref={(node) => {
          if (node)
            Object.defineProperty(node, "animate", {
              value: animate,
              configurable: true,
            });
        }}
      >
        {label}
      </div>
    );
  }

  await act(async () => {
    render(
      <section data-testid="arrival-sections">
        <QuerySection title="First" fallback={<span>Loading first</span>}>
          <Content label="First" animate={first} />
        </QuerySection>
        <QuerySection title="Second" fallback={<span>Loading second</span>}>
          <Content label="Second" animate={second} />
        </QuerySection>
        <Suspense fallback={null}>
          <Content label="Unrelated" animate={unrelated} />
        </Suspense>
      </section>,
    );
  });
  expect(screen.getByText("Loading first")).toBeInTheDocument();
  expect(screen.getByText("Loading second")).toBeInTheDocument();

  await act(async () => arrival.resolve());

  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(unrelated).not.toHaveBeenCalled();
  expect(
    screen.getByTestId("arrival-sections").querySelectorAll("[hidden]"),
  ).toHaveLength(0);
});
