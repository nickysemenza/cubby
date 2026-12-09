import { CreditCardIcon } from "@phosphor-icons/react/dist/csr/CreditCard";
import { EnvelopeIcon } from "@phosphor-icons/react/dist/csr/Envelope";
import { ShoppingBagIcon } from "@phosphor-icons/react/dist/csr/ShoppingBag";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { householdLocalDate } from "~/lib/household-date";
import { formatCount } from "~/lib/number-format";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Section } from "~/ui/surfaces/section";

import { HomeCard } from "./home-list";
import { type PulseData, useHouseholdPulse } from "./household-pulse";

type Arrival = PulseData["arriving"][number];

const EVIDENCE_CHIPS = [
  { key: "hasEmail", label: "Email", Icon: EnvelopeIcon },
  { key: "hasShop", label: "Shop", Icon: ShoppingBagIcon },
  { key: "hasCharge", label: "Charge", Icon: CreditCardIcon },
] as const;

const STATUS_LABELS: Record<string, string> = {
  out_for_delivery: "Out for delivery",
  in_transit: "In transit",
  carrier_possession: "With carrier",
  vendor_shipped: "Shipped",
  label_created: "Label created",
  delivery_attempt: "Delivery attempt",
  delayed: "Delayed",
};

const STALE_AFTER_DAYS = 7;

function daysBetweenCalendarDates(fromIso: string, toIso: string): number {
  const from = Date.parse(`${fromIso}T00:00:00Z`);
  const to = Date.parse(`${toIso}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.max(0, Math.round((to - from) / 86_400_000));
}

function trackingTail(
  trackingNumber: string | null | undefined,
): string | null {
  const cleaned = trackingNumber?.trim();
  if (!cleaned) return null;
  return cleaned.length > 6 ? `…${cleaned.slice(-5)}` : cleaned;
}

function arrivalIdentity(arrival: Arrival): {
  label: string;
  qualifier: string | null;
  repeatsCarrier: boolean;
} {
  const tail = trackingTail(arrival.trackingNumber);
  if (arrival.purchaseShortcode) {
    return {
      label: arrival.vendorName,
      qualifier: null,
      repeatsCarrier: false,
    };
  }
  const carrier = arrival.carrier?.trim();
  if (carrier) {
    return {
      label: carrier,
      qualifier: tail,
      repeatsCarrier: true,
    };
  }
  const cleanedVendor = arrival.vendorName
    .replace(/\s*·\s*[A-Za-z0-9]{8,}$/u, "")
    .trim();
  return {
    label: cleanedVendor || "Package",
    qualifier: tail,
    repeatsCarrier: false,
  };
}

function arrivalStatusBadge(
  arrival: Arrival,
  referenceDay: string,
): { label: string; tone: "live" | "warn" | "neutral" } {
  if (arrival.outForDelivery) {
    return { label: "Out for delivery", tone: "live" };
  }
  if (arrival.statusDay) {
    const quietDays = daysBetweenCalendarDates(arrival.statusDay, referenceDay);
    if (quietDays >= STALE_AFTER_DAYS) {
      return { label: `Quiet ${formatCount(quietDays)}d`, tone: "warn" };
    }
  }
  const label = STATUS_LABELS[arrival.status] ?? "In transit";
  const tone =
    arrival.status === "delivery_attempt" || arrival.status === "delayed"
      ? "warn"
      : arrival.status === "in_transit" ||
          arrival.status === "carrier_possession"
        ? "live"
        : "neutral";
  return { label, tone };
}

/** Icon + label chips showing which purchase evidence sources have matched so far. */
function Convergence({ convergence }: { convergence: Arrival["convergence"] }) {
  return (
    <span
      data-testid="convergence"
      className="inline-flex items-center gap-1 whitespace-nowrap"
    >
      {EVIDENCE_CHIPS.map(({ key, label, Icon }) => {
        const seen = convergence[key];
        return (
          <span
            key={key}
            data-seen={seen ? "true" : "false"}
            className={cn(
              "inline-flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 text-[11px] leading-tight whitespace-nowrap",
              seen
                ? "border-positive/30 bg-positive/12 text-foreground"
                : "border-dashed border-border text-muted-foreground",
            )}
          >
            <Icon
              aria-hidden
              className={cn(
                "size-3 shrink-0",
                seen ? "text-positive" : "text-muted-foreground",
              )}
            />
            <span>{label}</span>
            <span className="sr-only">{seen ? " (seen)" : " (not yet)"}</span>
          </span>
        );
      })}
    </span>
  );
}

function ArrivalDetails({
  arrival,
  referenceDay,
  repeatsCarrier,
}: {
  arrival: Arrival;
  referenceDay: string;
  repeatsCarrier: boolean;
}) {
  const status = arrivalStatusBadge(arrival, referenceDay);
  const eta = arrival.etaDate
    ? `ETA ${formatCalendarDay(arrival.etaDate, "weekdayMonthDay")}`
    : null;
  const carrier = repeatsCarrier ? null : arrival.carrier;
  const tail = arrival.purchaseShortcode
    ? trackingTail(arrival.trackingNumber)
    : null;

  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {arrival.itemSummary ? (
        <span
          className="truncate text-xs/5 text-foreground"
          title={arrival.itemSummary}
        >
          {arrival.itemSummary}
        </span>
      ) : (
        <span className="truncate text-xs/5 text-muted-foreground">
          Unlinked shipment
        </span>
      )}
      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-tight text-muted-foreground">
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-1.5 py-px whitespace-nowrap",
            status.tone === "live" &&
              "border-positive/35 bg-positive/12 text-positive",
            status.tone === "warn" &&
              "border-warning/40 bg-warning/12 text-warning",
            status.tone === "neutral" && "border-border text-muted-foreground",
          )}
        >
          <span
            aria-hidden
            className="size-1.5 shrink-0 rounded-full bg-current"
          />
          {status.label}
        </span>
        {carrier ? <span>{carrier}</span> : null}
        {eta ? (
          <>
            {carrier ? <span aria-hidden>·</span> : null}
            <span>{eta}</span>
          </>
        ) : null}
        {tail ? (
          <>
            {carrier || eta ? <span aria-hidden>·</span> : null}
            <span
              className="font-mono tabular-nums"
              title={arrival.trackingNumber ?? undefined}
            >
              {tail}
            </span>
          </>
        ) : null}
      </span>
    </div>
  );
}

/**
 * Packages on the way: shipment identity pill, item summary with status badge,
 * and icon+text evidence chips for email, Shop, and card charge convergence.
 * Hidden when nothing is in transit.
 */
export function Arriving() {
  const pulse = useHouseholdPulse();
  const arriving = pulse.data?.data?.arriving ?? [];
  if (arriving.length === 0) return null;
  const referenceDay = pulse.data?.meta.computedAt
    ? householdLocalDate(new Date(pulse.data.meta.computedAt))
    : householdLocalDate(new Date());

  return (
    <HomeCard>
      <Section
        headingAs="h2"
        title="Arriving"
        count={formatCount(arriving.length)}
        actions={<Link to="/shipments">All shipments</Link>}
      >
        <RecordPillHost host="default">
          <RecordList aria-label="Arriving">
            {arriving.map((arrival) => {
              const identity = arrivalIdentity(arrival);
              return (
                <RecordRow
                  key={arrival.shipmentShortcode}
                  clip={false}
                  primary={
                    <EntityRefLink
                      entity="shipment"
                      id={arrival.shipmentShortcode}
                      name={identity.label}
                      qualifier={identity.qualifier}
                      displayImage={
                        arrival.imageUrl ? { url: arrival.imageUrl } : null
                      }
                    />
                  }
                  secondary={
                    <ArrivalDetails
                      arrival={arrival}
                      referenceDay={referenceDay}
                      repeatsCarrier={identity.repeatsCarrier}
                    />
                  }
                  trailing={<Convergence convergence={arrival.convergence} />}
                />
              );
            })}
          </RecordList>
        </RecordPillHost>
      </Section>
    </HomeCard>
  );
}
