import { fireEvent, render } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { expect, it, vi, onTestFinished } from "vite-plus/test";

import { ActivityCalendarCard } from "./activity-calendar-card";

it("renders the heatmap before hydration, including days without activity", () => {
  const html = renderToString(
    <ActivityCalendarCard
      rowsLabel="Daily runs"
      days={[{ date: "2026-02-02", count: 4 }]}
      from="2026-02-01"
      to="2026-02-03"
    />,
  );
  expect(html).toContain('data-date="2026-02-01"');
  expect(html).toContain('data-date="2026-02-02"');
  expect(html).toContain('data-date="2026-02-03"');
  expect(html).toContain('fill="var(--chart-seq-');
});

it("hydrates calendar days and keeps the date drill when tooltip code loads", async () => {
  stubMatchMedia();
  const selected: string[] = [];
  const errors: unknown[] = [];
  const calendar = (
    <ActivityCalendarCard
      rowsLabel="Daily runs"
      from="2026-02-01"
      to="2026-02-04"
      days={[{ date: "2026-02-03", count: 2 }]}
      onSelectDay={(date) => selected.push(date)}
    />
  );
  const host = document.createElement("div");
  host.innerHTML = renderToString(calendar);
  document.body.append(host);
  const view = render(calendar, {
    hydrate: true,
    container: host,
    onRecoverableError: (error) => errors.push(error),
  });
  const day = host.querySelector('[data-date="2026-02-03"]');
  if (!day) throw Error("Day not found");
  fireEvent.click(day);
  expect(selected).toEqual(["2026-02-03"]);
  fireEvent.click(view.getByRole("button", { name: "Rows" }));
  fireEvent.click(await view.findByText("Feb 3, 2026"));
  expect(selected).toEqual(["2026-02-03", "2026-02-03"]);
  expect(errors).toEqual([]);
});

function stubMatchMedia() {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

it("distinguishes missing days from observed zero in blocks, legend, and rows", async () => {
  stubMatchMedia();
  const view = render(
    <ActivityCalendarCard
      rowsLabel="Daily observations"
      from="2026-02-01"
      to="2026-02-04"
      days={[
        { date: "2026-02-01", count: 0 },
        { date: "2026-02-02", count: 5 },
      ]}
      missingDates={["2026-02-03"]}
      dayStates={{ "2026-02-04": "partial" }}
      missingLabel="No import"
    />,
  );

  const observedZero = view.container.querySelector('[data-date="2026-02-01"]');
  const observedPos = view.container.querySelector('[data-date="2026-02-02"]');
  const missingDay = view.container.querySelector('[data-date="2026-02-03"]');
  const partialDay = view.container.querySelector('[data-date="2026-02-04"]');

  expect(observedZero?.getAttribute("data-state")).toBe("observed");
  expect(observedZero?.getAttribute("fill")).toBe("var(--secondary)");
  expect(observedZero?.getAttribute("aria-label")).toBe("Feb 1, 2026 · 0");

  expect(observedPos?.getAttribute("data-state")).toBe("observed");
  expect(observedPos?.getAttribute("aria-label")).toBe("Feb 2, 2026 · 5");

  expect(missingDay?.getAttribute("data-state")).toBe("missing");
  expect(missingDay?.getAttribute("fill")).toBe("transparent");
  expect(missingDay?.getAttribute("stroke")).toBe("var(--input-border)");
  expect(missingDay?.getAttribute("role")).toBeNull();
  expect(missingDay?.getAttribute("aria-label")).toBe(
    "Feb 3, 2026 · No import",
  );

  expect(partialDay?.getAttribute("data-state")).toBe("partial");
  expect(partialDay?.getAttribute("aria-label")).toBe(
    "Feb 4, 2026 · 0 · partial",
  );

  expect(
    view.container.querySelector(
      '[data-slot="activity-calendar-missing-legend"]',
    )?.textContent,
  ).toContain("No import");

  fireEvent.click(view.getByRole("button", { name: "Rows" }));
  expect(await view.findByText("Feb 3, 2026")).toBeTruthy();
  expect(view.getByText("—")).toBeTruthy();
});

it("marks unlisted dates as missing when treatUnlistedAsMissing is enabled", () => {
  stubMatchMedia();
  const view = render(
    <ActivityCalendarCard
      rowsLabel="Attendance"
      from="2026-02-01"
      to="2026-02-03"
      days={[{ date: "2026-02-02", count: 0 }]}
      treatUnlistedAsMissing
    />,
  );
  expect(
    view.container
      .querySelector('[data-date="2026-02-01"]')
      ?.getAttribute("data-state"),
  ).toBe("missing");
  expect(
    view.container
      .querySelector('[data-date="2026-02-02"]')
      ?.getAttribute("data-state"),
  ).toBe("observed");
  expect(
    view.container
      .querySelector('[data-date="2026-02-03"]')
      ?.getAttribute("data-state"),
  ).toBe("missing");
});

it("supports roving-tabindex keyboard navigation and Enter/Space selection", () => {
  stubMatchMedia();
  const selected: string[] = [];
  const view = render(
    <ActivityCalendarCard
      rowsLabel="Daily runs"
      from="2026-02-01"
      to="2026-02-10"
      days={[{ date: "2026-02-02", count: 3 }]}
      onSelectDay={(date) => selected.push(date)}
      weekStart={1}
    />,
  );

  const feb01 = view.container.querySelector<SVGRectElement>(
    '[data-date="2026-02-01"]',
  )!;
  const feb02 = view.container.querySelector<SVGRectElement>(
    '[data-date="2026-02-02"]',
  )!;
  const feb03 = view.container.querySelector<SVGRectElement>(
    '[data-date="2026-02-03"]',
  )!;
  const feb09 = view.container.querySelector<SVGRectElement>(
    '[data-date="2026-02-09"]',
  )!;
  const feb10 = view.container.querySelector<SVGRectElement>(
    '[data-date="2026-02-10"]',
  )!;

  expect(feb02.getAttribute("tabindex")).toBe("0");
  expect(feb01.getAttribute("tabindex")).toBe("-1");

  feb02.focus();
  fireEvent.keyDown(feb02, { key: "ArrowRight" });
  expect(document.activeElement).toBe(feb09);
  fireEvent.keyDown(feb09, { key: "ArrowDown" });
  expect(document.activeElement).toBe(feb10);
  fireEvent.keyDown(feb10, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(feb03);
  expect(feb03.getAttribute("tabindex")).toBe("0");

  fireEvent.keyDown(feb03, { key: "Enter" });
  fireEvent.keyDown(feb03, { key: "End" });
  expect(document.activeElement).toBe(feb10);

  fireEvent.keyDown(feb10, { key: "Home" });
  expect(document.activeElement).toBe(feb01);

  fireEvent.keyDown(feb01, { key: " " });
  expect(selected).toEqual(["2026-02-03", "2026-02-01"]);
});
