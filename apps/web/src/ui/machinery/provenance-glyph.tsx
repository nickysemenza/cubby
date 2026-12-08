import {
  fieldDecisionOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import { cn } from "cn";
import type { ComponentPropsWithoutRef } from "react";

/**
 * Where a value came from, as one of Sunroom's four inline provenance glyphs:
 * `↳ Inherited` (another record decides it), `✦ AI` (Cubby's machinery
 * decided it), `◆ Direct` (set on this record) and `⚠ Stale` (Cubby's cached
 * answer no longer matches its inputs).
 */
export type ProvenanceKind = "inherited" | "ai" | "direct" | "conflict";

const GLYPH: Record<
  ProvenanceKind,
  { mark: string; label: string; title: string; className: string }
> = {
  inherited: {
    mark: "↳",
    label: "Inherited",
    title: "Inherited from another record",
    className: "bg-info-surface text-info",
  },
  ai: {
    mark: "✦",
    label: "AI",
    title: "Decided by Cubby",
    className: "bg-link-surface text-link",
  },
  direct: {
    mark: "◆",
    label: "Direct",
    title: "Set on this record",
    className: "bg-positive-surface text-positive",
  },
  conflict: {
    mark: "⚠",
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
    return "conflict";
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
  const glyph = GLYPH[kind];
  return (
    <span
      data-slot="provenance-glyph"
      data-provenance={kind}
      title={glyph.title}
      className={cn(
        "inline-flex h-4.5 shrink-0 items-center gap-1 rounded-chip px-1.5 text-2xs leading-none font-semibold whitespace-nowrap",
        glyph.className,
        className,
      )}
      {...props}
    >
      <span aria-hidden="true">{glyph.mark}</span>
      {glyph.label}
    </span>
  );
}
