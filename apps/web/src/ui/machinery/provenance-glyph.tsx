import {
  fieldDecisionOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import { ArrowElbowDownRightIcon } from "@phosphor-icons/react/dist/csr/ArrowElbowDownRight";
import { GearSixIcon } from "@phosphor-icons/react/dist/csr/GearSix";
import { PencilSimpleIcon } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import type { Icon } from "@phosphor-icons/react/lib";
import { cn } from "cn";
import type { ComponentPropsWithoutRef } from "react";

/**
 * Where a value came from, as one of Sunroom's four inline provenance chips:
 * `Inherited` (another record decides it), `Cubby` (Cubby's machinery
 * computed it), `Direct` (set on this record) and `Stale` (Cubby's cached
 * answer no longer matches its inputs). `conflict` is the older name for
 * `stale` and renders identically.
 */
export type ProvenanceKind =
  | "inherited"
  | "ai"
  | "direct"
  | "stale"
  | "conflict";

type GlyphKind = Exclude<ProvenanceKind, "conflict">;

const GLYPH: Record<
  GlyphKind,
  { Icon: Icon; label: string; title: string; className: string }
> = {
  inherited: {
    Icon: ArrowElbowDownRightIcon,
    label: "Inherited",
    title: "Inherited from another record",
    className: "bg-info-surface text-info",
  },
  ai: {
    Icon: GearSixIcon,
    label: "Cubby",
    title: "Worked out by Cubby",
    className: "bg-muted text-foreground-secondary",
  },
  direct: {
    Icon: PencilSimpleIcon,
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
  const glyph = GLYPH[resolved];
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
