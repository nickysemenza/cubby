import type {
  ProvenanceFactCandidate,
  ProvenanceFactRow,
  ProvenanceLayerKey,
  ProvenanceLayerTier,
  ProvenanceTierRing,
} from "@cubby/schemas/field-explanation";

import { roundTo } from "~/lib/round-to";

export type ProvenanceSupportedEntity =
  | "product"
  | "purchase"
  | "expense"
  | "inventory";

export function isProvenanceSupportedEntity(
  entity: string,
): entity is ProvenanceSupportedEntity {
  return (
    entity === "product" ||
    entity === "purchase" ||
    entity === "expense" ||
    entity === "inventory"
  );
}

export const TIER_VISUALS: Record<
  ProvenanceLayerTier,
  {
    color: string;
    dotClass: string;
    shortLabel: string;
    description: string;
  }
> = {
  member_override: {
    color: "var(--chart-5, #ec4899)",
    dotClass: "bg-[var(--chart-5,#ec4899)]",
    shortLabel: "Overrides",
    description: "Explicit member overrides, pins, and confirmed assignments.",
  },
  primary_evidence: {
    color: "var(--chart-1, #3b82f6)",
    dotClass: "bg-[var(--chart-1,#3b82f6)]",
    shortLabel: "Evidence",
    description: "Orders, receipts, wardrobe photos, and tag evidence.",
  },
  bank_settlement: {
    color: "var(--chart-4, #8b5cf6)",
    dotClass: "bg-[var(--chart-4,#8b5cf6)]",
    shortLabel: "Bank",
    description: "Posted bank charges, payment cards, and settlement splits.",
  },
  derived_rule: {
    color: "var(--chart-3, #f59e0b)",
    dotClass: "bg-[var(--chart-3,#f59e0b)]",
    shortLabel: "Rules",
    description: "Category inheritance, vendor policy, and computed defaults.",
  },
};

export const LAYER_VISUALS: Record<
  ProvenanceLayerKey,
  { dotClass: string; color: string }
> = {
  manual: {
    dotClass: "bg-[var(--chart-5,#ec4899)]",
    color: "var(--chart-5, #ec4899)",
  },
  photo: {
    dotClass: "bg-[var(--chart-2,#10b981)]",
    color: "var(--chart-2, #10b981)",
  },
  order: {
    dotClass: "bg-[var(--chart-1,#3b82f6)]",
    color: "var(--chart-1, #3b82f6)",
  },
  bank: {
    dotClass: "bg-[var(--chart-4,#8b5cf6)]",
    color: "var(--chart-4, #8b5cf6)",
  },
  policy: {
    dotClass: "bg-[var(--chart-3,#f59e0b)]",
    color: "var(--chart-3, #f59e0b)",
  },
};

/**
 * Given a fact row and the set of peeled layers, compute which candidate
 * would win once upper peeled layers are removed.
 */
export function resolvePeeledFact(
  fact: ProvenanceFactRow,
  peeledLayers: ReadonlySet<ProvenanceLayerKey>,
): {
  effectiveCandidate: ProvenanceFactCandidate | null;
  effectiveValue: string | null;
  changedByPeel: boolean;
} {
  const originalWinner =
    fact.candidates.find((candidate) => candidate.status === "won") ?? null;
  if (peeledLayers.size === 0) {
    return {
      effectiveCandidate: originalWinner,
      effectiveValue: originalWinner?.value ?? fact.effectiveValue,
      changedByPeel: false,
    };
  }
  const eligible = fact.candidates.filter(
    (candidate) =>
      !peeledLayers.has(candidate.layerKey) &&
      candidate.status !== "unset" &&
      candidate.status !== "blocked",
  );
  const nextWinner =
    eligible.find((candidate) => candidate.status === "won") ??
    eligible[0] ??
    null;
  const changedByPeel = originalWinner?.id !== nextWinner?.id;
  return {
    effectiveCandidate: nextWinner,
    effectiveValue: nextWinner ? nextWinner.value : null,
    changedByPeel,
  };
}

export function factMatchesTier(
  fact: ProvenanceFactRow,
  selectedTier: ProvenanceLayerTier | null,
): boolean {
  if (!selectedTier) return true;
  const activeWinningTier =
    fact.candidates.find((candidate) => candidate.status === "won")?.tier ??
    fact.winningTier;
  if (activeWinningTier === selectedTier) return true;
  return fact.candidates.some(
    (candidate) =>
      candidate.tier === selectedTier &&
      candidate.status !== "unset" &&
      candidate.status !== "blocked",
  );
}

/**
 * Polar-to-Cartesian SVG arc path for an annular ring segment (Option A).
 * Angles are in degrees clockwise from 12 o'clock.
 */
function describeRingArc(input: {
  cx: number;
  cy: number;
  innerRadius: number;
  outerRadius: number;
  startAngle: number;
  endAngle: number;
}): string {
  const { cx, cy, innerRadius, outerRadius } = input;
  const clampedSweep = Math.min(
    359.5,
    Math.max(2, input.endAngle - input.startAngle),
  );
  const startRad = ((input.startAngle - 90) * Math.PI) / 180;
  const endRad = ((input.startAngle + clampedSweep - 90) * Math.PI) / 180;
  const largeArc = clampedSweep > 180 ? 1 : 0;

  const x1 = roundTo(cx + outerRadius * Math.cos(startRad), 2);
  const y1 = roundTo(cy + outerRadius * Math.sin(startRad), 2);
  const x2 = roundTo(cx + outerRadius * Math.cos(endRad), 2);
  const y2 = roundTo(cy + outerRadius * Math.sin(endRad), 2);
  const x3 = roundTo(cx + innerRadius * Math.cos(endRad), 2);
  const y3 = roundTo(cy + innerRadius * Math.sin(endRad), 2);
  const x4 = roundTo(cx + innerRadius * Math.cos(startRad), 2);
  const y4 = roundTo(cy + innerRadius * Math.sin(startRad), 2);

  return [
    `M ${x1} ${y1}`,
    `A ${outerRadius} ${outerRadius} 0 ${largeArc} 1 ${x2} ${y2}`,
    `L ${x3} ${y3}`,
    `A ${innerRadius} ${innerRadius} 0 ${largeArc} 0 ${x4} ${y4}`,
    "Z",
  ].join(" ");
}

export type RingGeometrySegment = {
  tier: ProvenanceLayerTier;
  label: string;
  path: string;
  fill: string;
  opacity: number;
  ringIndex: number;
  ring: ProvenanceTierRing;
};

/**
 * Compute concentric ring SVG geometries for Option A:
 * Outer ring (r=112..136) = proportional source weights across tiers;
 * Middle ring (r=80..104) = winning vs fallback coverage per tier;
 * Inner ring (r=52..72) = active authority depth.
 */
export function buildConcentricRingSegments(
  tiers: readonly ProvenanceTierRing[],
): RingGeometrySegment[] {
  const activeTiers = tiers.filter(
    (ring) =>
      ring.winningCount > 0 || ring.fallbackCount > 0 || ring.sourceCount > 0,
  );
  if (activeTiers.length === 0) return [];

  const totalWeight = activeTiers.reduce(
    (sum, ring) => sum + Math.max(0.08, ring.weight),
    0,
  );
  const gapDeg = activeTiers.length > 1 ? 3 : 0;
  const usableDeg = 360 - gapDeg * activeTiers.length;

  const segments: RingGeometrySegment[] = [];
  let cursor = 0;

  for (const ring of activeTiers) {
    const share = Math.max(0.08, ring.weight) / totalWeight;
    const sweep = Math.max(12, share * usableDeg);
    const startAngle = cursor;
    const endAngle = cursor + sweep;
    const visual = TIER_VISUALS[ring.tier];

    // Outer ring: contributing sources by tier
    segments.push({
      tier: ring.tier,
      label: ring.label,
      path: describeRingArc({
        cx: 150,
        cy: 150,
        innerRadius: 110,
        outerRadius: 136,
        startAngle,
        endAngle,
      }),
      fill: visual.color,
      opacity: 0.92,
      ringIndex: 0,
      ring,
    });

    // Middle ring: resolved facts attributed to this tier
    if (ring.winningCount > 0) {
      segments.push({
        tier: ring.tier,
        label: ring.label,
        path: describeRingArc({
          cx: 150,
          cy: 150,
          innerRadius: 78,
          outerRadius: 102,
          startAngle,
          endAngle,
        }),
        fill: visual.color,
        opacity: 0.65,
        ringIndex: 1,
        ring,
      });
    }

    // Inner ring: active overrides or fallback depth
    if (ring.fallbackCount > 0 || ring.tier === "member_override") {
      segments.push({
        tier: ring.tier,
        label: ring.label,
        path: describeRingArc({
          cx: 150,
          cy: 150,
          innerRadius: 50,
          outerRadius: 70,
          startAngle,
          endAngle,
        }),
        fill: visual.color,
        opacity: 0.42,
        ringIndex: 2,
        ring,
      });
    }

    cursor = endAngle + gapDeg;
  }

  return segments;
}
