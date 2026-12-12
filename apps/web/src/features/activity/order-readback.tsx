import type { CaptureConvergenceInput } from "@cubby/schemas/retailer-capture";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";

export function OrderReadback(
  props:
    | { runId: NonNullable<CaptureConvergenceInput["runId"]> }
    | { amazonOrder: string },
) {
  const order = "amazonOrder" in props ? props.amazonOrder : null;
  const input =
    "runId" in props
      ? { runId: props.runId }
      : { externalKeys: [`amazon:${props.amazonOrder}`] };
  const read = useQuery({
    ...work.captureConvergence.queryOptions({ ...input, includeItems: true }),
    refetchOnWindowFocus: "always",
    refetchOnMount: "always",
  });
  if (read.isError)
    return (
      <ErrorDisplay
        title="order outcomes"
        error={read.error}
        onRetry={() => void read.refetch()}
      />
    );
  const rows = read.data?.items;
  if (order && read.data && !rows?.length) return null;
  return (
    <div className="grid gap-2 text-sm">
      <div className="flex items-center gap-2">
        <strong>
          {order
            ? read.data
              ? "Amazon order received"
              : "Checking Amazon order…"
            : "Current order outcomes"}
        </strong>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={read.isFetching}
          onClick={() => void read.refetch()}
        >
          {read.isFetching ? "Checking…" : "Check again"}
        </Button>
      </div>
      {!read.data ? null : !rows?.length ? (
        <p>
          No order observations found for this run. Outcomes are unverified.
        </p>
      ) : (
        rows.map((row) => (
          <div
            key={row.externalKey + row.checksum + row.purchaseId}
            className="flex flex-wrap items-center gap-2"
          >
            {row.purchaseId ? (
              <EntityRefLink entity="purchase" id={row.purchaseId} />
            ) : order ? (
              <Link
                to="/orders/amazon/$orderId"
                params={{ orderId: order }}
                className="underline underline-offset-4"
              >
                View order
              </Link>
            ) : (
              <span>{row.orderId ?? "Order"}</span>
            )}
            {row.status === "cancelled_zero_net" ? (
              <span>Cancelled · zero net</span>
            ) : (
              <>
                {row.status === "needs_review" ? (
                  <span>Review extraction</span>
                ) : row.status === "pending_reconcile" ? (
                  <span>Waiting for a Purchase link</span>
                ) : null}
                {row.purchaseId && (
                  <span>{row.itemized ? "Itemized" : "Awaiting items"}</span>
                )}
                {row.itemLines > 0 ? (
                  <span>
                    {row.linkedProductLines} of {row.itemLines} lines linked ·{" "}
                    {row.identifiedLines} with a verified identifier or model
                  </span>
                ) : null}
                <span>
                  {row.paymentSettled
                    ? "Payment settled"
                    : "Payment unconfirmed"}
                </span>
              </>
            )}
          </div>
        ))
      )}
    </div>
  );
}
