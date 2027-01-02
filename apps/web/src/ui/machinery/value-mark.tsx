import {
  fieldDecisionOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  FIELD_STALE_LABEL,
  FIELD_WAITING_LABEL,
} from "@cubby/schemas/field-envelope-presentation";
import { cn } from "cn";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

import { useDenseCell } from "~/ui/data-ink/stacked-value";
import type { Icon } from "~/ui/icon";
import { ComputedIcon } from "~/ui/icons/computed.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { InheritedIcon } from "~/ui/icons/inherited.gen";
import { TimeIcon } from "~/ui/icons/time.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";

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
    className="inline-flex items-center text-muted-foreground"
  >
    <TimeIcon aria-hidden className="size-3.5 shrink-0" />
    <span className="sr-only">{FIELD_WAITING_LABEL}</span>
  </span>
);

/** Compact stale-value icon for dense table cells. */
export const DENSE_STALE_BADGE_NODE = (
  <span
    title={FIELD_STALE_LABEL}
    className="inline-flex shrink-0 items-center text-muted-foreground"
  >
    <ComputedIcon aria-hidden className="size-3 shrink-0" />
    <span className="sr-only"> ({FIELD_STALE_LABEL})</span>
  </span>
);

/** Marks stay in the value flow, independent of hover-only cell controls. */
export function FieldValueMark({
  envelope,
  editor = false,
  children,
}: {
  envelope?: ReadableFieldEnvelope;
  /** `children` hold the field's editor, which must stay reachable while the value waits. */
  editor?: boolean;
  children: ReactNode;
}) {
  const dense = useDenseCell();
  const provenance = envelope
    ? fieldDecisionOf(envelope)?.provenance
    : undefined;
  const inherited = provenance?.kind === "inherited";
  const stale =
    envelope?.result.kind === "cached" && envelope.result.freshness === "stale";
  const missing = envelope?.result.kind === "missing" && !editor;
  const plain = !inherited && !stale && !missing;
  // An editor keeps its place in one tree, so a save that turns its value
  // inherited does not close what the member has open.
  if (plain && !editor) return children;

  return (
    <span
      data-slot={plain ? undefined : "derived-value"}
      className={cn(
        plain
          ? "contents"
          : "inline-flex max-w-full min-w-0 items-center gap-1",
        inherited && "text-muted-foreground",
      )}
    >
      {inherited ? (
        <>
          <span
            title="Inherited from another record"
            className="inline-flex shrink-0 items-center text-info"
            aria-hidden="true"
          >
            <InheritedIcon aria-hidden="true" className="size-3 shrink-0" />
          </span>
          <span className="sr-only">Inherited, </span>
        </>
      ) : null}
      <span className={plain ? "contents" : "min-w-0 truncate"}>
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
            <span aria-hidden="true">· </span>
            {FIELD_STALE_LABEL}
          </span>
        )
      ) : null}
    </span>
  );
}

/**
 * Where a value came from, as one of four inline provenance chips:
 * `Inherited`, `Cubby`, `Direct` and `Stale` (`conflict` aliases `stale`).
 */
type ProvenanceKind = "inherited" | "ai" | "direct" | "stale" | "conflict";

type GlyphKind = Exclude<ProvenanceKind, "conflict">;

const PROVENANCE_GLYPH: Record<
  GlyphKind,
  { Icon: Icon; label: string; title: string; className: string }
> = {
  inherited: {
    Icon: InheritedIcon,
    label: "Inherited",
    title: "Inherited from another record",
    className: "bg-info-surface text-info",
  },
  ai: {
    Icon: ComputedIcon,
    label: "Cubby",
    title: "Worked out by Cubby",
    className: "bg-fill-2 text-foreground-secondary",
  },
  direct: {
    Icon: EditIcon,
    label: "Direct",
    title: "Set on this record",
    className: "bg-positive-surface text-positive",
  },
  stale: {
    Icon: WarningIcon,
    label: "Stale",
    title: "Cubby's answer is out of date",
    className: "bg-warning-surface text-warning-ink",
  },
};

/**
 * The glyph a field envelope earns, read from the server's decision; null
 * while the value is still waiting. Clients never rerun precedence.
 */
export function provenanceKindOf(
  envelope: ReadableFieldEnvelope | null | undefined,
): ProvenanceKind | null {
  if (!envelope || envelope.result.kind === "missing") return null;
  if (
    envelope.result.kind === "cached" &&
    envelope.result.freshness === "stale"
  )
    return "stale";
  switch (fieldDecisionOf(envelope)?.provenance?.kind) {
    case "own":
      return "direct";
    case "inherited":
    case "default":
      return "inherited";
    case "computed":
    case "allocated":
      return "ai";
    default:
      return null;
  }
}

/** One crisp provenance chip; callers make it the What-If trigger. */
export function ProvenanceGlyph({
  kind,
  className,
  ...props
}: ComponentPropsWithoutRef<"span"> & { kind: ProvenanceKind }) {
  const resolved: GlyphKind = kind === "conflict" ? "stale" : kind;
  const glyph = PROVENANCE_GLYPH[resolved];
  return (
    <span
      data-slot="provenance-glyph"
      data-provenance={resolved}
      title={glyph.title}
      className={cn(
        "inline-flex h-4.5 shrink-0 items-center gap-1 rounded-chip px-1.5 text-2xs leading-none font-medium whitespace-nowrap",
        glyph.className,
        className,
      )}
      {...props}
    >
      <glyph.Icon aria-hidden="true" className="size-3 shrink-0" />
      {glyph.label}
    </span>
  );
}
