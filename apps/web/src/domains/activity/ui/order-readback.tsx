import type { CaptureConvergenceInput } from "@cubby/schemas/retailer-capture";
import { useQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";
import { formatCount } from "~/lib/number-format";
import { StateBadge } from "~/ui/domain/state-badge";
import { Button } from "~/ui/primitives/button";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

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
  if (read.isError) return <QueryError query={read} title="order outcomes" />;
  const rows = read.data?.items;
  if (order && read.data && !rows?.length) return null;
  return (
    <div className="grid gap-2 text-sm">
      <div className="flex items-center gap-2">
        {!read.data && order ? (
          <LoadingLine label="Checking Amazon order…" />
        ) : (
          <strong>
            {order ? "Amazon order received" : "Current order outcomes"}
          </strong>
        )}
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
      {!read.data ? (
        order ? null : (
          <LoadingLine label="Reading order outcomes…" />
        )
      ) : !rows?.length ? (
        <p>
          No order observations found for this run. Outcomes are unverified.
        </p>
      ) : (
        rows.map((row) => (
          <div
            key={JSON.stringify([
              row.externalKey,
              row.checksum,
              row.purchaseId,
            ])}
            className="flex flex-wrap items-center gap-2"
          >
            {row.purchaseId ? (
              <EntityRefLink entity="purchase" id={row.purchaseId} />
            ) : (
              <span>{row.orderId ?? "Order"}</span>
            )}
            {row.status === "cancelled_zero_net" ? (
              <StateBadge
                option={{ label: "Cancelled · zero net", stage: "ended" }}
                phase="finished"
              />
            ) : (
              <>
                {row.status === "needs_review" ? (
                  <StateBadge
                    option={{ label: "Review extraction", stage: "needs_you" }}
                    phase="needs"
                  />
                ) : row.status === "pending_reconcile" ? (
                  <StateBadge
                    option={{
                      label: "Waiting for a Purchase link",
                      stage: "waiting",
                    }}
                    phase="active"
                  />
                ) : null}
                {row.purchaseId && (
                  <StateBadge
                    option={{
                      label: row.itemized ? "Itemized" : "Awaiting items",
                      stage: row.itemized ? "done" : "waiting",
                    }}
                    phase={row.itemized ? "finished" : "active"}
                  />
                )}
                {row.itemLines > 0 ? (
                  <span className="tabular-nums">
                    {formatCount(row.linkedProductLines)} of{" "}
                    {formatCount(row.itemLines)} lines linked ·{" "}
                    {formatCount(row.identifiedLines)} with a verified
                    identifier or model
                  </span>
                ) : null}
                <StateBadge
                  option={{
                    label: row.paymentSettled
                      ? "Payment settled"
                      : "Payment unconfirmed",
                    stage: row.paymentSettled ? "done" : "waiting",
                  }}
                  phase={row.paymentSettled ? "finished" : "active"}
                />
              </>
            )}
          </div>
        ))
      )}
    </div>
  );
}
