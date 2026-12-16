import type { ListSlotId } from "@cubby/schemas/entity-manifest";
import { lazy, Suspense } from "react";

import { entityCalendar } from "~/domains/calendar/ui/entity-calendar";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";
import { Skeleton } from "~/ui/primitives/skeleton";

// The analytics view is entirely Nivo charts and its tab is unmounted until
// selected — lazy so the chart stack stays out of the default Ledger view.
const ExpenseAnalyticsView = lazy(() =>
  import("./expense-analytics-view").then((m) => ({
    default: m.ExpenseAnalyticsView,
  })),
);

const ExpenseAnalyticsSlot: ListSlotComponent = () => (
  <Suspense fallback={<Skeleton className="h-[400px] w-full" />}>
    <ExpenseAnalyticsView />
  </Suspense>
);

export const expenseListSlots = {
  calendar: entityCalendar("expense"),
  analytics: ExpenseAnalyticsSlot,
} satisfies Record<ListSlotId<"expense">, ListSlotComponent>;
