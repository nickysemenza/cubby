import "../../../../../packages/shared/src/captured-order.css";
import type { CapturedOrderDetail } from "@cubby/schemas/retailer-intake";
import { useQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";
import { formatInstant, formatPlainDate } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { ErrorDisplay } from "~/ui/primitives/error-display";

const price = (n: number | null) =>
  n === null ? "Unknown" : formatCurrency(n, 2, { fixedCents: true });
function Amount({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="flex justify-between gap-3 border-t py-2">
      <dt>{label}</dt>
      <dd className="font-mono tabular-nums">{price(value)}</dd>
    </div>
  );
}
export function CapturedOrder({ orderId }: { orderId: string }) {
  const read = useQuery({
    ...work.capturedOrder.queryOptions({ orderId }),
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchInterval: (q) =>
      q.state.data && !q.state.data.receipt && q.state.dataUpdateCount < 6
        ? 5000
        : false,
  });
  if (read.isError)
    return (
      <ErrorDisplay
        title="order details"
        error={read.error}
        onRetry={() => void read.refetch()}
      />
    );
  if (read.isPending) return <output>Checking order details…</output>;
  if (!read.data)
    return (
      <p>
        No order evidence found for this account. Visit the order on Amazon with
        capture enabled.
      </p>
    );
  const { receipt, summary, outcome, emails, shipments } = read.data;
  const date = receipt?.orderedAt ?? summary?.orderedAt;
  const gift = receipt?.giftCardApplied ?? 0;
  const tenderReview =
    receipt?.giftHold || receipt?.refunds.some((r) => !r.posted);
  const review =
    tenderReview || receipt?.legacyGift || outcome?.status === "needs_review";
  const orderPath = originalOrderPath(read.data);
  const status = orderStatus(read.data, !!review);
  const items = receipt?.lines.filter((l) => l.kind === "principal") ?? [];
  const total = receipt ? receipt.total : summary?.total;
  return (
    <article className="max-w-5xl space-y-6 text-sm">
      <header className="space-y-2">
        <div className="captured-order__heading">
          <h2 className="captured-order__title">
            {receipt?.merchant ?? summary?.kind} order
          </h2>
          {total != null && !receipt?.legacyGift && (
            <span className="captured-order__amount">{price(total)}</span>
          )}
        </div>
        <div className="captured-order__meta">
          <span className="font-mono">{orderId}</span>
          {date && (
            <time dateTime={date.slice(0, 10)}>
              {formatPlainDate(date.slice(0, 10))}
            </time>
          )}
          <a
            target="_blank"
            rel="noreferrer"
            className="captured-order__link"
            href={`https://www.amazon.com${orderPath}?orderID=${encodeURIComponent(orderId)}`}
          >
            Open original ↗
          </a>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <strong>{status}</strong>
          {outcome?.purchaseId && (
            <EntityRefLink entity="purchase" id={outcome.purchaseId} />
          )}
        </div>
        {receipt?.legacyGift ? (
          <p>
            The earlier capture counted a gift card as a discount. A new receipt
            is needed to verify the split.
          </p>
        ) : !receipt ? (
          <p>
            Cubby saved the order list. The receipt is still missing. This
            summary cannot confirm a payment.
          </p>
        ) : tenderReview ? (
          <p>
            {receipt.giftHold === "no_stored_value_account"
              ? "No matching gift card account. The receipt is saved for review."
              : receipt.giftHold === "ambiguous_stored_value_account"
                ? "Several gift card accounts match. Check which one paid for this order."
                : "Check the gift card activity against the original receipt before relying on the payment total."}
          </p>
        ) : review ? (
          <p>
            Cubby couldn’t verify the receipt. Check the original amounts before
            relying on this total.
          </p>
        ) : gift > 0 && receipt.total === gift ? (
          <p>
            The gift card covered this order in full. No bank charge is
            expected.
          </p>
        ) : null}
      </header>
      <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <section>
          <h3 className="mb-2 font-semibold">
            {receipt ? "Items" : "Products on the order list"}
          </h3>
          {receipt ? (
            <ul>
              {items.map((line) => (
                <li key={line.lineId} className="captured-order__item">
                  {line.imageUrl && (
                    <img
                      className="captured-order__thumb"
                      width={48}
                      height={48}
                      alt=""
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      src={line.imageUrl}
                    />
                  )}
                  <div className="captured-order__item-body">
                    {line.productUrl ? (
                      <a
                        href={line.productUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="hover:underline"
                      >
                        {line.title}
                      </a>
                    ) : (
                      line.title
                    )}
                    {line.quantity &&
                    line.quantity > 1 &&
                    !line.title.endsWith(" lb)") ? (
                      <div className="text-xs text-muted-foreground">
                        Qty {line.quantity}
                      </div>
                    ) : null}
                  </div>
                  <span className="captured-order__amount">
                    {price(line.amount)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p>
              {summary?.products.length ?? 0} product links · Item prices
              unverified
            </p>
          )}
          {outcome?.itemized && (
            <p className="text-xs text-muted-foreground">
              {outcome.linkedProductLines} of {outcome.itemLines} lines linked
              to Products
            </p>
          )}
        </section>
        <div className="space-y-6">
          <OrderPayment data={read.data} />
          <section>
            <h3 className="mb-2 font-semibold">Evidence</h3>
            <div className="space-y-2 border-t pt-2">
              {receipt && (
                <p>Receipt · {formatInstant(receipt.receivedAt, "dateTime")}</p>
              )}
              {summary && <p>Order history</p>}
              <PageFacts data={read.data} />
              {emails > 0 && (
                <p>
                  {emails} {emails === 1 ? "email" : "emails"}
                </p>
              )}
              {shipments.map((id) => (
                <EntityRefLink key={id} entity="shipment" id={id} />
              ))}
            </div>
          </section>
        </div>
      </div>
    </article>
  );
}

function PageFacts({ data }: { data: CapturedOrderDetail }) {
  if (!data.pageEvidence?.length) return null;
  return (
    <ul aria-label="Details from approved pages" className="divide-y text-sm">
      {data.pageEvidence.map((fact) => {
        switch (fact.kind) {
          case "product":
            return (
              <li key={fact.asin} className="captured-order__item">
                {fact.imageUrl && (
                  <img
                    className="captured-order__thumb"
                    width={48}
                    height={48}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    alt=""
                    src={fact.imageUrl}
                  />
                )}
                <div className="captured-order__item-body">
                  <a
                    href={`https://www.amazon.com/dp/${fact.asin}`}
                    target="_blank"
                    rel="noreferrer"
                    className="hover:underline"
                  >
                    {fact.title}
                  </a>
                  <p className="text-xs text-muted-foreground">
                    {["Product page", fact.brand, fact.model]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
              </li>
            );
          case "shipment":
            return (
              <li
                className="py-2"
                key={`shipment-${fact.tracking}-${fact.status}`}
              >
                Package · {fact.status.replaceAll("_", " ")}
                <p className="font-mono text-xs break-all text-muted-foreground">
                  {fact.tracking}
                </p>
              </li>
            );
          case "return":
            return (
              <li
                className="py-2"
                key={`return-${fact.reference}-${fact.status}`}
              >
                Return · {fact.status}
                {fact.amount !== undefined && " · " + price(fact.amount)}
              </li>
            );
          case "gift_card":
            return (
              <li className="py-2" key={`activity-${fact.reference}`}>
                Gift card activity · {fact.amount > 0 ? "+" : ""}
                {price(fact.amount)}
                <p className="text-xs text-muted-foreground">
                  {formatPlainDate(fact.occurredAt)} · Account activity
                </p>
              </li>
            );
        }
      })}
    </ul>
  );
}

function OrderPayment({ data }: { data: CapturedOrderDetail }) {
  const { receipt, summary, outcome } = data;
  const gift = receipt?.giftCardApplied ?? 0;
  const postedCredits =
    receipt?.refunds.reduce(
      (sum, row) => sum + (row.posted ? Math.round(row.amount * 100) : 0),
      0,
    ) ?? 0;
  const charges = receipt?.lines.filter((l) => l.kind !== "principal") ?? [];
  return (
    <>
      <section>
        <h3 className="mb-2 font-semibold">Payment</h3>
        <dl>
          {charges
            .filter(
              (l) => !receipt?.legacyGift || !/gift[ -]?card/iu.test(l.title),
            )
            .map((c) => (
              <Amount key={c.lineId} label={c.title} value={c.amount} />
            ))}
          {receipt && !receipt.legacyGift ? (
            <Amount label="Order total" value={receipt.total} />
          ) : (
            <Amount
              label={receipt ? "Printed amount due" : "List total"}
              value={receipt ? receipt.total : (summary?.total ?? null)}
            />
          )}
          {gift > 0 && receipt?.total != null && (
            <>
              <Amount label="Gift card applied" value={gift} />
              <Amount
                label="Remaining after gift card"
                value={receipt.total - gift}
              />
            </>
          )}
          {outcome?.purchaseId && (
            <Amount
              label="Matched payments, net"
              value={outcome.settledAmount}
            />
          )}
        </dl>
      </section>
      {summary?.returnStatus && !receipt?.refunds.length && (
        <p>
          {summary.returnStatus === "refunded"
            ? "Amazon reports a refund. The credit destination is unverified."
            : "Return started. No confirmed credit yet."}
        </p>
      )}
      {receipt?.refunds.length ? (
        <section>
          <h3 className="mb-2 font-semibold">Returns</h3>
          <dl>
            {receipt.refunds.map((r) => (
              <Amount
                key={r.reference}
                label={
                  formatPlainDate(r.creditedAt) +
                  (r.posted
                    ? " · Gift card credit"
                    : " · Gift card credit pending review")
                }
                value={r.amount}
              />
            ))}
            {postedCredits > 0 &&
              receipt.total !== null &&
              !receipt.legacyGift && (
                <Amount
                  label="After gift card credits"
                  value={
                    (Math.round(receipt.total * 100) - postedCredits) / 100
                  }
                />
              )}
          </dl>
        </section>
      ) : null}
    </>
  );
}

function orderStatus(
  { receipt, outcome }: CapturedOrderDetail,
  review: boolean,
) {
  return !receipt
    ? "Summary only"
    : review
      ? "Receipt needs review"
      : outcome?.status === "cancelled_zero_net"
        ? "Cancelled"
        : outcome?.paymentSettled
          ? "Payment settled"
          : outcome?.purchaseId
            ? "Payment pending"
            : "Waiting for a Purchase link";
}

function originalOrderPath({ summary, receipt }: CapturedOrderDetail) {
  const grocery =
    summary?.kind === "Whole Foods" ||
    receipt?.merchant.toLowerCase().includes("whole foods");
  const fresh =
    summary?.kind === "Fresh" || receipt?.merchant === "Amazon Fresh";
  return grocery
    ? "/fopo/order-details"
    : fresh
      ? "/uff/your-account/order-details"
      : "/your-orders/order-details";
}
