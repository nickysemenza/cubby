import { expenseShortcode, productShortcode } from "@cubby/schemas/identifiers";
import {
  SHIPMENT_STATUS_LABELS,
  shipmentStatusLabel,
} from "@cubby/schemas/shipment-fields";
import type { OrderScope } from "@cubby/schemas/values/filter";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";

import { ReceiveExpenseDialog } from "~/domains/expense/ui/receive-expense-dialog";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { OrderScopePicker } from "~/entity/components/order-scope-picker";
import { formatCalendarDay } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { householdLocalDate } from "~/lib/household-date";
import { formatCount, formatUnits } from "~/lib/number-format";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { EmailIcon } from "~/ui/icons/email.gen";
import { FinanceIcon } from "~/ui/icons/finance.gen";
import { PurchasesIcon } from "~/ui/icons/purchases.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Section } from "~/ui/surfaces/section";

import { HomeCard } from "./home-list";
import { type PulseData, useHouseholdPulse } from "./household-pulse";

type Arrival = PulseData["arriving"][number];
type Receivable = Arrival["receivable"][number];

const EVIDENCE_CHIPS = [
  { key: "hasEmail", label: "Email", Icon: EmailIcon },
  { key: "hasShop", label: "Shop", Icon: PurchasesIcon },
  { key: "hasCharge", label: "Charge", Icon: FinanceIcon },
] as const;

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
): { label: string; tone: "live" | "warn" | "neutral" | "done" } {
  if (arrival.convergence.delivered)
    return { label: SHIPMENT_STATUS_LABELS.delivered, tone: "done" };
  if (arrival.delayed)
    return { label: SHIPMENT_STATUS_LABELS.delayed, tone: "warn" };
  if (arrival.outForDelivery) {
    return { label: SHIPMENT_STATUS_LABELS.out_for_delivery, tone: "live" };
  }
  if (arrival.statusDay) {
    const quietDays = daysBetweenCalendarDates(arrival.statusDay, referenceDay);
    if (quietDays >= STALE_AFTER_DAYS) {
      return { label: `Quiet ${formatCount(quietDays)}d`, tone: "warn" };
    }
  }
  const label = shipmentStatusLabel(arrival.status);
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
  const bounds = arrival.etaBounds;
  const dateWindow = bounds && bounds.from !== bounds.until;
  const eta =
    arrival.convergence.delivered || !arrival.etaDate
      ? null
      : dateWindow && arrival.etaWindow
        ? `ETA ${arrival.etaWindow}`
        : [
            `ETA ${formatCalendarDay(arrival.etaDate, "weekdayMonthDay")}`,
            arrival.etaWindow,
          ]
            .filter(Boolean)
            .join(" · ");
  const boxContents =
    arrival.items.length > 1
      ? arrival.items
          .map((item) =>
            item.quantity && item.quantity > 1
              ? `${item.name} ×${formatUnits(item.quantity)}`
              : item.name,
          )
          .join(", ")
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
          {arrival.purchaseShortcode ? "Contents unknown" : "Unlinked shipment"}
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
            status.tone === "done" &&
              "border-positive/35 bg-positive/12 text-foreground",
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
      {boxContents ? (
        <span
          className="truncate text-[11px] leading-tight text-muted-foreground"
          title={boxContents}
        >
          In this box: {boxContents}
        </span>
      ) : null}
    </div>
  );
}

/**
 * One tap from a delivered box to the receive dialog, a line at a time: each stock-tracked line
 * not yet on a shelf opens in turn. Receiving stays an explicit act; nothing moves on delivery.
 */
export function ReceiveArrival({
  receivable,
}: {
  receivable: readonly Receivable[];
}) {
  const [queue, setQueue] = useState<readonly Receivable[]>([]);
  const current = queue[0];
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setQueue(receivable)}
      >
        {receivable.length > 1
          ? `Receive ${formatCount(receivable.length)} items`
          : "Receive into Inventory"}
      </Button>
      {current ? (
        <ReceiveExpenseDialog
          key={current.expenseShortcode}
          open
          onOpenChange={(open) => {
            if (!open) setQueue((rest) => rest.slice(1));
          }}
          productId={productShortcode.parse(current.productShortcode)}
          productName={current.productName}
          expenseName={current.expenseName}
          expenseId={expenseShortcode.parse(current.expenseShortcode)}
        />
      ) : null}
    </>
  );
}

/**
 * Packages on the way and boxes delivered since yesterday: shipment identity
 * pill, the box's items with status badge and ETA window, icon+text evidence
 * chips for email, Shop, and card charge convergence, and Receive into
 * Inventory once a delivered box holds stock-tracked lines. Hidden when
 * nothing is in transit.
 */
export function Arriving() {
  const pulse = useHouseholdPulse();
  const [scope, setScope] = useState<OrderScope>("mine");
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;
  const arriving = pulse.data?.data?.arriving ?? [];
  if (arriving.length === 0) return null;
  const hasOtherArrivals = arriving.some((arrival) => !arrival.mine);
  const visible =
    scope === "everyone"
      ? arriving
      : arriving.filter((arrival) => arrival.mine);
  const referenceDay = householdLocalDate(
    new Date(pulse.data?.meta.computedAt ?? now),
  );

  return (
    <HomeCard>
      <Section
        headingAs="h2"
        title="Arriving"
        count={formatCount(visible.length)}
        actions={
          <>
            {hasOtherArrivals ? (
              <OrderScopePicker value={scope} onValueChange={setScope} />
            ) : null}
            <Link
              to="/shipments"
              search={scope === "everyone" ? { filters: "none" } : undefined}
            >
              All shipments
            </Link>
          </>
        }
      >
        {visible.length === 0 ? (
          <EmptyState size="inline">
            No packages of yours arriving. Switch to Everyone to see the
            household&apos;s.
          </EmptyState>
        ) : (
          <RecordPillHost host="default">
            <RecordList aria-label="Arriving">
              {visible.map((arrival) => {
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
                    trailing={
                      <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        {arrival.convergence.delivered &&
                        arrival.receivable.length > 0 ? (
                          <ReceiveArrival receivable={arrival.receivable} />
                        ) : null}
                        <Convergence convergence={arrival.convergence} />
                      </span>
                    }
                  />
                );
              })}
            </RecordList>
          </RecordPillHost>
        )}
      </Section>
    </HomeCard>
  );
}
