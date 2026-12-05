import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { entityDetailParams } from "~/entity/entities";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Section } from "~/ui/layout/section";
import { RecordList, RecordRow } from "~/ui/records/record-list";

import { HomeCard } from "./home-list";
import { type PulseData, useHouseholdPulse } from "./household-pulse";

type Arrival = PulseData["arriving"][number];

const TICKS = [
  ["hasEmail", "Email"],
  ["hasShop", "Shop"],
  ["hasCharge", "Charge"],
  ["delivered", "Delivered"],
] as const;

/** "Email ✓ · Shop ✓ · Charge · Delivered": which evidence has converged. */
function Convergence({ convergence }: { convergence: Arrival["convergence"] }) {
  return (
    <span
      data-testid="convergence"
      className="inline-flex items-center text-xs whitespace-nowrap"
    >
      {TICKS.map(([key, label], index) => (
        <span key={key} className="inline-flex items-center">
          {index > 0 ? (
            <span className="whitespace-pre text-muted-foreground"> · </span>
          ) : null}
          <span
            className={cn(
              convergence[key] ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {label}
            {convergence[key] ? (
              <>
                {" "}
                <span aria-hidden>✓</span>
                <span className="sr-only"> (seen)</span>
              </>
            ) : (
              <span className="sr-only"> (not yet)</span>
            )}
          </span>
        </span>
      ))}
    </span>
  );
}

function arrivalSecondary(arrival: Arrival) {
  const eta = arrival.etaDate
    ? `ETA ${formatCalendarDay(arrival.etaDate, "weekdayMonthDay")}`
    : null;
  return [
    arrival.itemSummary,
    arrival.outForDelivery ? "Out for delivery" : null,
    arrival.carrier,
    eta,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Packages on the way: vendor, carrier and ETA, with which of the order
 * email, Shop order, card charge and delivery Cubby has matched so far.
 * Hidden when nothing is in transit.
 */
export function Arriving() {
  const pulse = useHouseholdPulse();
  const arriving = pulse.data?.data?.arriving ?? [];
  if (arriving.length === 0) return null;
  return (
    <HomeCard>
      <Section
        headingAs="h2"
        title="Arriving"
        count={formatCount(arriving.length)}
        actions={<Link to="/shipments">All shipments</Link>}
      >
        <RecordList aria-label="Arriving">
          {arriving.map((arrival) => (
            <RecordRow
              key={arrival.shipmentShortcode}
              primary={
                <Link
                  to="/shipments/$shortcode"
                  params={entityDetailParams(arrival.shipmentShortcode)}
                  className="text-foreground hover:underline"
                >
                  {arrival.vendorName}
                </Link>
              }
              secondary={arrivalSecondary(arrival) || undefined}
              trailing={<Convergence convergence={arrival.convergence} />}
            />
          ))}
        </RecordList>
      </Section>
    </HomeCard>
  );
}
