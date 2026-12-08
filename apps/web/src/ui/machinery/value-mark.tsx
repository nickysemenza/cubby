import {
  fieldDecisionOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  FIELD_STALE_LABEL,
  FIELD_WAITING_LABEL,
} from "@cubby/schemas/field-envelope-presentation";
import { ArrowsClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowsClockwise";
import { ClockIcon } from "@phosphor-icons/react/dist/csr/Clock";
import { cn } from "cn";
import type { ReactNode } from "react";

import { useDenseCell } from "~/ui/data-ink/stacked-value";

/** Static missing-value element for detail and expanded surfaces. */
export const WAITING_VALUE_NODE = (
  <span
    title={FIELD_WAITING_LABEL}
    className="min-w-0 truncate font-sans text-muted-foreground"
  >
    {FIELD_WAITING_LABEL}
  </span>
);

/** Compact missing-value icon for dense table cells so pending columns stay narrow. */
export const DENSE_WAITING_VALUE_NODE = (
  <span
    title={FIELD_WAITING_LABEL}
    className="inline-flex items-center text-muted-foreground/65"
  >
    <ClockIcon aria-hidden className="size-3.5 shrink-0" />
    <span className="sr-only">{FIELD_WAITING_LABEL}</span>
  </span>
);

/** Compact stale-value icon for dense table cells. */
export const DENSE_STALE_BADGE_NODE = (
  <span
    title={FIELD_STALE_LABEL}
    className="inline-flex shrink-0 items-center text-muted-foreground/70"
  >
    <ArrowsClockwiseIcon aria-hidden className="size-3 shrink-0" />
    <span className="sr-only"> ({FIELD_STALE_LABEL})</span>
  </span>
);

/** Marks stay in the value flow, independent of hover-only cell controls. */
export function FieldValueMark({
  envelope,
  children,
}: {
  envelope?: ReadableFieldEnvelope;
  children: ReactNode;
}) {
  const dense = useDenseCell();
  const provenance = envelope
    ? fieldDecisionOf(envelope)?.provenance
    : undefined;
  const inherited = provenance?.kind === "inherited";
  const stale =
    envelope?.result.kind === "cached" && envelope.result.freshness === "stale";
  const missing = envelope?.result.kind === "missing";
  if (!inherited && !stale && !missing) return children;

  return (
    <span
      data-slot="derived-value"
      className={cn(
        "inline-flex max-w-full min-w-0 items-center gap-1",
        inherited && "text-muted-foreground",
      )}
    >
      {inherited ? (
        <>
          <span
            title="Inherited from another record"
            className="w-3 shrink-0 font-semibold text-info"
            aria-hidden="true"
          >
            ↳
          </span>
          <span className="sr-only">Inherited, </span>
        </>
      ) : null}
      <span className="min-w-0 truncate">
        {missing
          ? dense
            ? DENSE_WAITING_VALUE_NODE
            : WAITING_VALUE_NODE
          : children}
      </span>
      {!missing && stale ? (
        dense ? (
          DENSE_STALE_BADGE_NODE
        ) : (
          <span className="shrink-0 font-sans text-xs text-muted-foreground">
            {FIELD_STALE_LABEL}
          </span>
        )
      ) : null}
    </span>
  );
}
