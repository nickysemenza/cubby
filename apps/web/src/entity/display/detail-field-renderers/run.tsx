import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { sentenceCase } from "@cubby/schemas/values/text-case";
import { useEffect, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import { RunSentryAction } from "~/entity/entity-detail/report-slot";
import { formatDuration } from "~/lib/format-duration";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatAiCost } from "~/lib/number-format";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyTooltip } from "~/ui/primitives/tooltip";

import type { EntityDetailFieldRenderers } from "./index";

function toMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function LiveWallTime({
  startedAt,
  endedAt,
  fallback,
}: {
  startedAt: Date | string;
  endedAt: Date | string | null;
  fallback: string;
}) {
  const hydrated = useHydrated();
  const active = hydrated && !endedAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  const label = active
    ? formatDuration(Math.max(0, now - toMs(startedAt)))
    : fallback;
  return (
    <span suppressHydrationWarning className="tabular-nums">
      {label}
    </span>
  );
}

export const runDetailFields = {
  "run-ai-cost": (run) => {
    const cost = fieldValueOf(run.fields.chargedCost) ?? 0;
    const unpriced = fieldValueOf(run.fields.chargedUnpricedCount) ?? 0;
    const label =
      fieldValueOf(run.fields.chargedCostLabel) ??
      (cost === 0 && unpriced === 0 ? "$0" : formatAiCost(cost));
    return {
      value: <span className="tabular-nums">{label}</span>,
    };
  },
  "run-purchase": (run) =>
    run.purchaseId
      ? {
          value: (
            <EntityRefLink
              entity="purchase"
              id={run.purchaseId}
              name={fieldValueOf(run.fields.purchaseName) ?? undefined}
            />
          ),
        }
      : { hidden: true, value: null },
  "run-started-by": (run) => ({
    value: run.ledgerPartyId ? (
      <EntityRefLink
        entity="ledgerParty"
        id={run.ledgerPartyId}
        name={run.ledgerPartyName ?? run.actorName}
      />
    ) : (
      <span>{run.actorName}</span>
    ),
  }),
  "run-wall-time": (run) => ({
    value: (
      <LiveWallTime
        startedAt={run.startedAt}
        endedAt={run.endedAt}
        fallback={fieldValueOf(run.fields.wallTime) ?? "In progress"}
      />
    ),
  }),
  // `job_failed` reads "Job failed"; the stored code stays in the tooltip.
  "run-failure-code": (run) =>
    run.failureCode
      ? {
          value: (
            <span title={run.failureCode}>{sentenceCase(run.failureCode)}</span>
          ),
        }
      : { value: <NoneValue /> },
  "run-failure-details": (run) => {
    const error = run.dispatchError;
    if (!error) return { value: <NoneValue /> };
    const [summary] = error.split("\n", 1);
    return {
      value: (
        <div className="w-full min-w-0 text-sm">
          <LazyTooltip content={summary}>
            <button
              type="button"
              data-testid="run-failure-preview"
              className="line-clamp-2 rounded-chip text-left break-words outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {summary}
            </button>
          </LazyTooltip>
          <DetailAction>
            <RunSentryAction error={error} />
          </DetailAction>
        </div>
      ),
    };
  },
} satisfies EntityDetailFieldRenderers<"run">;
