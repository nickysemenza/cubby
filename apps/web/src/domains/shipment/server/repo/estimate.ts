import {
  shipmentEstimateBounds,
  type ShipmentEstimateBounds,
  type ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";

import { formatCalendarDay } from "~/lib/date-format";

/** The occurrence key and point date stay compatible with previously retained estimates. */
export function datedDeliveryEstimate(
  from: string | null,
  until: string | null,
) {
  const day = until ?? from;
  if (!day) return null;
  const bounds = shipmentEstimateBounds.safeParse({ from, until });
  return {
    sourceEventKey: `estimate:${day}`,
    kind: "delivered",
    time: { kind: "date", value: day },
    timeBasis: "estimate",
    ...(bounds.success ? { estimateBounds: bounds.data } : {}),
  } as const satisfies Pick<
    ShipmentObservationInput,
    "sourceEventKey" | "kind" | "time" | "timeBasis" | "estimateBounds"
  >;
}

export function formatDeliveryEstimateBounds(
  bounds: ShipmentEstimateBounds | null | undefined,
): string | null {
  if (!bounds) return null;
  const day = (date: string) => formatCalendarDay(date, "monthDay");
  const { from, until } = bounds;
  if (!from) return until ? `By ${day(until)}` : null;
  if (!until) return `From ${day(from)}`;
  return from === until ? null : `${day(from)} – ${day(until)}`;
}
