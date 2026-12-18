import { renderToString } from "react-dom/server";
import { expect, it } from "vite-plus/test";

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
