import type { CalendarItem } from "@cubby/schemas/calendar";
import { expect, it } from "vite-plus/test";

import { completedTaskCount } from "./calendar-agenda";

const task = (id: string, status: string) =>
  ({
    kind: "task",
    id,
    status,
    startDate: "2030-01-01",
    endDateExclusive: "2030-01-04",
  }) as unknown as CalendarItem;

it("counts a completed task once however many days it covers", () => {
  const done = task("TSK-2222", "done");
  const open = task("TSK-3333", "in_progress");
  expect(
    completedTaskCount([
      { items: [done, open] },
      { items: [done] },
      { items: [done, task("TSK-4444", "done")] },
    ]),
  ).toBe(2);
});
