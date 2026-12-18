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
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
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
  fireEvent.click(await view.findByText("2026-02-03"));
  expect(selected).toEqual(["2026-02-03", "2026-02-03"]);
  expect(errors).toEqual([]);
});
