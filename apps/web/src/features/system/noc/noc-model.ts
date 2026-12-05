import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition";
import type { KernelStage } from "@cubby/schemas/kernel/stage";
import type {
  NocTopology,
  NocTopologyData,
} from "@cubby/schemas/observability";
import type { ProgressValue } from "@cubby/schemas/progress";

import { roundTo } from "~/lib/round-to";

export type NocNode = NocTopologyData["nodes"][number];
export type NocEdge = NocTopologyData["edges"][number];
type NocStage = NocTopologyData["stages"][number];
export type NocStageId = NocNode["stageId"];
export type NocVerdict = NocNode["verdict"];
export type NocWindow = NocTopology["meta"]["window"];
export type NocLens = "flow" | "health" | "quality";

export const NOC_LENSES = ["flow", "health", "quality"] as const;
export const NOC_WINDOWS = ["24h", "7d", "30d", "all"] as const;

/** Pinned geometry: every stage is a fixed column, every node a fixed slot. */
export const NOC_NODE_WIDTH = 248;
const NOC_COLUMN_GAP = 104;
const NOC_COLUMN_STEP = NOC_NODE_WIDTH + NOC_COLUMN_GAP;
const NOC_FRAME_PAD = 12;
export const NOC_STAGE_HEADER = 40;
const NOC_SLOT_HEIGHT = 176;
const NOC_SLOT_GAP = 16;
const NOC_SUMMARY_HEIGHT = 44;
/** Handles sit on the title row so edges never move between zoom tiers. */
export const NOC_HANDLE_Y = 22;

export interface NocPlacement {
  x: number;
  y: number;
}

export interface NocFrame {
  stage: NocStage;
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  collapsed: boolean;
  nodes: readonly NocNode[];
}

/**
 * Deterministic left-to-right placement: stage N is column N, a node keeps the
 * slot of its order within its stage. Collapsing a stage shrinks only its own
 * frame; no other column or node moves, and lens, window or vendor changes
 * never move anything.
 */
export function placeNoc(
  data: NocTopologyData,
  collapsed: ReadonlySet<NocStageId>,
): { frames: NocFrame[]; positions: Map<string, NocPlacement> } {
  const positions = new Map<string, NocPlacement>();
  const frames = data.stages.map((stage, index): NocFrame => {
    const nodes = data.nodes.filter((node) => node.stageId === stage.id);
    const x = index * NOC_COLUMN_STEP;
    nodes.forEach((node, slot) => {
      positions.set(node.id, {
        x,
        y: NOC_STAGE_HEADER + slot * (NOC_SLOT_HEIGHT + NOC_SLOT_GAP),
      });
    });
    const isCollapsed = collapsed.has(stage.id);
    const bodyHeight = isCollapsed
      ? NOC_SUMMARY_HEIGHT
      : Math.max(1, nodes.length) * (NOC_SLOT_HEIGHT + NOC_SLOT_GAP);
    return {
      stage,
      index,
      x: x - NOC_FRAME_PAD,
      y: -NOC_FRAME_PAD,
      width: NOC_NODE_WIDTH + NOC_FRAME_PAD * 2,
      height: NOC_STAGE_HEADER + bodyHeight + NOC_FRAME_PAD,
      collapsed: isCollapsed,
      nodes,
    };
  });
  return { frames, positions };
}

/** The frame's id doubles as the collapsed stage's summary endpoint. */
export const stageNodeId = (stage: NocStageId) => `stage:${stage}`;

/** Stage summary handles sit in the middle of the 32px summary pill under the header. */
export const NOC_SUMMARY_HANDLE_Y = NOC_STAGE_HEADER + 16;

/** An edge as drawn: one source edge, or several merged into a collapsed stage. */
export interface NocDrawnEdge {
  id: string;
  source: string;
  target: string;
  volume: number;
  active: boolean;
  funnel: NocEdge["funnel"];
  label: string;
  members: readonly NocEdge[];
}

function sumFunnels(edges: readonly NocEdge[]): NocEdge["funnel"] {
  const funnels = edges.flatMap((edge) => (edge.funnel ? [edge.funnel] : []));
  if (!funnels.length) return null;
  return funnels.reduce(
    (total, funnel) => ({
      kept: total.kept + funnel.kept,
      disregarded: total.disregarded + funnel.disregarded,
      failed: total.failed + funnel.failed,
    }),
    { kept: 0, disregarded: 0, failed: 0 },
  );
}

/**
 * Reroutes edges touching a collapsed stage to that stage's summary and merges
 * the ones that land on the same pair; edges inside one collapsed stage vanish.
 */
export function drawnEdges(
  data: NocTopologyData,
  collapsed: ReadonlySet<NocStageId>,
): NocDrawnEdge[] {
  const stageOf = new Map(data.nodes.map((node) => [node.id, node.stageId]));
  const endpoint = (id: string) => {
    const stage = stageOf.get(id);
    return stage && collapsed.has(stage) ? stageNodeId(stage) : id;
  };
  const groups = new Map<string, NocEdge[]>();
  for (const edge of data.edges) {
    const source = endpoint(edge.source);
    const target = endpoint(edge.target);
    if (source === target) continue;
    const key = `${source}->${target}`;
    groups.set(key, [...(groups.get(key) ?? []), edge]);
  }
  return [...groups].map(([key, members]): NocDrawnEdge => {
    const [first] = members;
    if (members.length === 1 && first && !key.includes("stage:"))
      return { ...first, members };
    const [source = "", target = ""] = key.split("->");
    return {
      id: `merged:${key}`,
      source,
      target,
      volume: members.reduce((total, edge) => total + edge.volume, 0),
      active: members.some((edge) => edge.active),
      funnel: sumFunnels(members),
      label: `${members.length} flows`,
      members,
    };
  });
}

/** Upstream triggers and downstream projections of one node, by edge direction. */
export function lineageOf(
  edges: readonly NocEdge[],
  rootId: string,
): { nodes: Set<string>; edges: Set<string> } {
  const walk = (forward: boolean) => {
    const seen = new Set<string>();
    const queue = [rootId];
    while (queue.length) {
      const current = queue.shift();
      for (const edge of edges) {
        const from = forward ? edge.source : edge.target;
        const to = forward ? edge.target : edge.source;
        if (from === current && to !== rootId && !seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    return seen;
  };
  const up = walk(false);
  const down = walk(true);
  const lineageEdges = new Set<string>();
  for (const edge of edges) {
    const upstream =
      up.has(edge.source) && (edge.target === rootId || up.has(edge.target));
    const downstream =
      (edge.source === rootId || down.has(edge.source)) &&
      down.has(edge.target);
    if (upstream || downstream) lineageEdges.add(edge.id);
  }
  return { nodes: new Set([rootId, ...up, ...down]), edges: lineageEdges };
}

const VERDICT_TOKENS = new Set<string>([
  "healthy",
  "progressing",
  "waiting",
  "held",
  "stalled",
  "needs_you",
]);

/**
 * Spotlight matching: `is:<verdict>` tokens must all hold, every other word
 * must appear in the title, subtitle, domain or a tag. Null means no spotlight.
 */
export function spotlightMatches(
  nodes: readonly NocNode[],
  query: string,
): Set<string> | null {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  const verdicts = tokens
    .filter((token) => token.startsWith("is:"))
    .map((token) => token.slice(3))
    .filter((token) => VERDICT_TOKENS.has(token));
  const words = tokens.filter((token) => !token.startsWith("is:"));
  return new Set(
    nodes
      .filter((node) => {
        if (verdicts.length && !verdicts.includes(node.verdict)) return false;
        const haystack = [
          node.title,
          node.subtitle,
          node.domain,
          ...node.tags,
          ...node.healthTags,
          ...node.qualityTags,
        ]
          .join(" ")
          .toLowerCase();
        return words.every((word) => haystack.includes(word));
      })
      .map((node) => node.id),
  );
}

/** Stroke width from `log10(volume + 1)`: 1.5px for nothing, 7px at 10k. */
export function edgeStrokeWidth(volume: number): number {
  const scale = Math.min(1, Math.log10(volume + 1) / 4);
  return roundTo(1.5 + 5.5 * scale, 2);
}

export function funnelShares(funnel: NonNullable<NocEdge["funnel"]>): {
  kept: number;
  drop: number;
  failed: number;
} {
  const total = funnel.kept + funnel.disregarded + funnel.failed;
  if (!total) return { kept: 0, drop: 0, failed: 0 };
  const pct = (n: number) => Math.round((100 * n) / total);
  return {
    kept: pct(funnel.kept),
    drop: pct(funnel.disregarded),
    failed: pct(funnel.failed),
  };
}

/** Unhealthy nodes in reading order: stage by stage, top to bottom. */
export function unhealthyOrder(data: NocTopologyData): string[] {
  const stageIndex = new Map(data.stages.map((stage, i) => [stage.id, i]));
  return data.nodes
    .map((node, i) => ({ node, i }))
    .filter(({ node }) => node.verdict !== "healthy")
    .toSorted(
      (a, b) =>
        (stageIndex.get(a.node.stageId) ?? 0) -
          (stageIndex.get(b.node.stageId) ?? 0) || a.i - b.i,
    )
    .map(({ node }) => node.id);
}

const VERDICT_RANK: Record<NocVerdict, number> = {
  healthy: 0,
  progressing: 1,
  waiting: 2,
  held: 3,
  stalled: 4,
  needs_you: 5,
};

export function worstVerdict(nodes: readonly NocNode[]): NocVerdict {
  return nodes.reduce<NocVerdict>(
    (worst, node) =>
      VERDICT_RANK[node.verdict] > VERDICT_RANK[worst] ? node.verdict : worst,
    "healthy",
  );
}

export const VERDICT_STATE = {
  healthy: { option: { label: "Healthy", stage: "done" }, phase: "finished" },
  progressing: {
    option: { label: "Progressing", stage: "working" },
    phase: "active",
  },
  waiting: { option: { label: "Waiting", stage: "waiting" }, phase: "active" },
  held: { option: { label: "Held", stage: "waiting" }, phase: "active" },
  stalled: { option: { label: "Stalled", stage: "stuck" }, phase: "active" },
  needs_you: {
    option: { label: "Needs you", stage: "needs_you" },
    phase: "needs",
  },
} as const satisfies Record<
  NocVerdict,
  { option: { label: string; stage: KernelStage }; phase: EntityPhase }
>;

export const VERDICT_DOT = {
  healthy: "bg-progress-done",
  progressing: "bg-running",
  waiting: "bg-paused",
  held: "bg-paused",
  stalled: "bg-stalled-mark",
  needs_you: "bg-needs",
} as const satisfies Record<NocVerdict, string>;

/** The node meter's shares as a 100-unit progress value; null when empty. */
export function meterProgress(meter: NocNode["meter"]): ProgressValue | null {
  const parts = {
    done: Math.round(meter.done),
    active: Math.round(meter.active),
    stalled: Math.round(meter.warn),
    failed: Math.round(meter.err),
    queued: Math.round(meter.drop),
  };
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  if (!total) return null;
  return { ...parts, total, unit: "%" };
}

export function meterLabel(meter: NocNode["meter"]): string {
  return (
    [
      ["done", meter.done],
      ["active", meter.active],
      ["waiting", meter.warn],
      ["failed", meter.err],
      ["dropped", meter.drop],
    ] as const
  )
    .filter(([, share]) => share > 0)
    .map(([label, share]) => `${Math.round(share)}% ${label}`)
    .join(" · ");
}
