import { z } from "zod";

const pointSchema = z.object({ x: z.number(), y: z.number() });
export const graphMapRectSchema = pointSchema.extend({
  width: z.number(),
  height: z.number(),
});

export const graphMapLayoutModeSchema = z.enum([
  "layered",
  "radial",
  "cluster",
]);

export const graphMapLayoutNodeSchema = z.object({
  id: z.string(),
  anchor: z.string().optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  groupId: z.string().optional(),
  entityKind: z.string().optional(),
});

export const graphMapLayoutEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
});

export const graphMapLayoutInputSchema = z.object({
  revision: z.number(),
  mode: graphMapLayoutModeSchema.optional(),
  nodes: z.array(graphMapLayoutNodeSchema),
  edges: z.array(graphMapLayoutEdgeSchema).optional(),
  pinned: z.array(z.string()).optional(),
  previous: z.record(z.string(), graphMapRectSchema),
});

export const graphMapLayoutOutputSchema = z.object({
  revision: z.number(),
  positions: z.record(z.string(), graphMapRectSchema),
  groupFrames: z.record(z.string(), graphMapRectSchema).optional(),
});

export type GraphMapRect = z.infer<typeof graphMapRectSchema>;
export type GraphMapLayoutMode = z.infer<typeof graphMapLayoutModeSchema>;
export type GraphMapLayoutNode = z.infer<typeof graphMapLayoutNodeSchema>;
export type GraphMapLayoutEdge = z.infer<typeof graphMapLayoutEdgeSchema>;
export type GraphMapLayoutInput = z.infer<typeof graphMapLayoutInputSchema>;
export type GraphMapLayoutOutput = z.infer<typeof graphMapLayoutOutputSchema>;

export const GRAPH_CARD_WIDTH = 248;
export const GRAPH_CARD_HEIGHT = 136;

const DEFAULT_WIDTH = GRAPH_CARD_WIDTH;
const DEFAULT_HEIGHT = GRAPH_CARD_HEIGHT;
const NODE_GAP = 44;
const LAYER_COL_GAP = 104;
const LAYER_ROW_GAP = 40;
const GROUP_PAD_TOP = 44;
const GROUP_PAD_SIDE = 20;
const GROUP_PAD_BOTTOM = 20;
const GROUP_GAP = 32;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

function nodeWidth(node: GraphMapLayoutNode): number {
  return node.width ?? DEFAULT_WIDTH;
}

function nodeHeight(node: GraphMapLayoutNode): number {
  return node.height ?? DEFAULT_HEIGHT;
}

function rectsOverlap(a: GraphMapRect, b: GraphMapRect, gap: number): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

/** Spatial hash grid for fast AABB collision checks on large graphs. */
class SpatialGrid {
  private readonly cellSize: number;
  private readonly cells = new Map<string, GraphMapRect[]>();

  constructor(cellSize = 320) {
    this.cellSize = cellSize;
  }

  private range(min: number, max: number): [number, number] {
    return [Math.floor(min / this.cellSize), Math.floor(max / this.cellSize)];
  }

  insert(rect: GraphMapRect): void {
    const [minCx, maxCx] = this.range(rect.x, rect.x + rect.width);
    const [minCy, maxCy] = this.range(rect.y, rect.y + rect.height);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = `${cx},${cy}`;
        const bucket = this.cells.get(key);
        if (bucket) bucket.push(rect);
        else this.cells.set(key, [rect]);
      }
    }
  }

  overlapsAny(rect: GraphMapRect, gap: number): boolean {
    const [minCx, maxCx] = this.range(rect.x - gap, rect.x + rect.width + gap);
    const [minCy, maxCy] = this.range(rect.y - gap, rect.y + rect.height + gap);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(`${cx},${cy}`);
        if (!bucket) continue;
        for (const other of bucket) {
          if (rectsOverlap(rect, other, gap)) return true;
        }
      }
    }
    return false;
  }
}

function separatePair(
  a: GraphMapRect,
  b: GraphMapRect,
  aLocked: boolean,
  bLocked: boolean,
  halfGap: number,
  tieDir: number,
): { dx: number; dy: number } | undefined {
  if (aLocked && bLocked) return undefined;

  const overlapX =
    Math.min(a.x + a.width + halfGap, b.x + b.width + halfGap) -
    Math.max(a.x - halfGap, b.x - halfGap);
  if (overlapX <= 0) return undefined;

  const overlapY =
    Math.min(a.y + a.height + halfGap, b.y + b.height + halfGap) -
    Math.max(a.y - halfGap, b.y - halfGap);
  if (overlapY <= 0) return undefined;

  const acx = a.x + a.width / 2;
  const acy = a.y + a.height / 2;
  const bcx = b.x + b.width / 2;
  const bcy = b.y + b.height / 2;

  if (overlapX <= overlapY) {
    const dir = bcx > acx || (bcx === acx && tieDir > 0) ? 1 : -1;
    return { dx: dir * (overlapX + 0.5), dy: 0 };
  }
  const dir = bcy > acy || (bcy === acy && tieDir > 0) ? 1 : -1;
  return { dx: 0, dy: dir * (overlapY + 0.5) };
}

/** Deterministic AABB overlap resolution that keeps locked nodes immovable. */
function resolveNodeCollisions(
  ids: readonly string[],
  positions: Record<string, GraphMapRect>,
  locked: ReadonlySet<string>,
  gap = NODE_GAP,
  maxIterations = 60,
): void {
  const halfGap = gap / 2;
  for (let iter = 0; iter < maxIterations; iter++) {
    let moved = false;
    for (let i = 0; i < ids.length; i++) {
      const idA = ids[i];
      const a = idA ? positions[idA] : undefined;
      if (!idA || !a) continue;
      for (let j = i + 1; j < ids.length; j++) {
        const idB = ids[j];
        const b = idB ? positions[idB] : undefined;
        if (!idB || !b) continue;

        const aLocked = locked.has(idA);
        const bLocked = locked.has(idB);
        const sep = separatePair(a, b, aLocked, bLocked, halfGap, j - i);
        if (!sep) continue;

        moved = true;
        if (aLocked) {
          b.x += sep.dx;
          b.y += sep.dy;
        } else if (bLocked) {
          a.x -= sep.dx;
          a.y -= sep.dy;
        } else {
          a.x -= sep.dx / 2;
          a.y -= sep.dy / 2;
          b.x += sep.dx / 2;
          b.y += sep.dy / 2;
        }
      }
    }
    if (!moved) break;
  }
}

function buildUndirectedAdjacency(
  nodes: readonly GraphMapLayoutNode[],
  edges: readonly GraphMapLayoutEdge[] | undefined,
): Map<string, Set<string>> {
  const validIds = new Set(nodes.map((node) => node.id));
  const adjacency = new Map<string, Set<string>>();
  for (const id of validIds) adjacency.set(id, new Set());

  const connect = (a: string, b: string) => {
    if (a === b || !validIds.has(a) || !validIds.has(b)) return;
    adjacency.get(a)?.add(b);
    adjacency.get(b)?.add(a);
  };

  for (const node of nodes) {
    if (node.anchor) connect(node.anchor, node.id);
  }
  if (edges) {
    for (const edge of edges) connect(edge.source, edge.target);
  }
  return adjacency;
}

// ---------------------------------------------------------------------------
// 1. Enhanced Tidy Radial Layout
// ---------------------------------------------------------------------------

interface RadialWedge {
  angle: number;
  span: number;
}

function buildRadialChildren(
  input: GraphMapLayoutInput,
  rootId: string,
): Map<string, string[]> {
  const nodeMap = new Map(input.nodes.map((node) => [node.id, node]));
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  for (const node of input.nodes) childrenOf.set(node.id, []);

  for (const node of input.nodes) {
    if (
      node.id !== rootId &&
      node.anchor &&
      node.anchor !== node.id &&
      nodeMap.has(node.anchor)
    ) {
      parentOf.set(node.id, node.anchor);
    }
  }

  if (input.edges && input.edges.length > 0) {
    const adjacency = buildUndirectedAdjacency(input.nodes, input.edges);
    const visited = new Set<string>([rootId]);
    const queue: string[] = [rootId];
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      for (const neighbor of adjacency.get(current) ?? []) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        if (!parentOf.has(neighbor)) parentOf.set(neighbor, current);
        queue.push(neighbor);
      }
    }
  }

  for (const node of input.nodes) {
    if (node.id === rootId) continue;
    const parent = parentOf.get(node.id) ?? rootId;
    childrenOf.get(parent)?.push(node.id);
  }
  return childrenOf;
}

function computeSubtreeWeights(
  nodes: readonly GraphMapLayoutNode[],
  childrenOf: ReadonlyMap<string, string[]>,
): Map<string, number> {
  const weights = new Map<string, number>();
  const visiting = new Set<string>();
  const compute = (id: string): number => {
    const cached = weights.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 1;
    visiting.add(id);
    let total = 1;
    for (const child of childrenOf.get(id) ?? []) total += compute(child);
    visiting.delete(id);
    weights.set(id, total);
    return total;
  };
  for (const node of nodes) compute(node.id);
  return weights;
}

function allocateRadialWedges(
  rootId: string,
  childrenOf: ReadonlyMap<string, string[]>,
  weights: ReadonlyMap<string, number>,
): Map<string, RadialWedge> {
  const wedges = new Map<string, RadialWedge>();
  const rootChildren = childrenOf.get(rootId) ?? [];
  const hasSubtreeDepth = rootChildren.some(
    (child) => (weights.get(child) ?? 1) > 1,
  );
  if (
    rootChildren.length === 0 ||
    (rootChildren.length > 10 && !hasSubtreeDepth)
  ) {
    return wedges;
  }

  const totalWeight = rootChildren.reduce(
    (sum, id) => sum + Math.max(1, weights.get(id) ?? 1),
    0,
  );
  let cursor = -Math.PI / 2;
  for (const childId of rootChildren) {
    const w = Math.max(1, weights.get(childId) ?? 1);
    const span = (w / totalWeight) * Math.PI * 2;
    wedges.set(childId, { angle: cursor + span / 2, span });
    cursor += span;
  }

  const bfs = [...rootChildren];
  const seen = new Set<string>([rootId, ...rootChildren]);
  while (bfs.length > 0) {
    const current = bfs.shift();
    if (!current) continue;
    const parentWedge = wedges.get(current);
    const kids = (childrenOf.get(current) ?? []).filter((id) => !seen.has(id));
    if (!parentWedge || kids.length === 0) continue;

    const usableSpan = Math.min(parentWedge.span, Math.PI * 0.9);
    const kidTotal = kids.reduce(
      (sum, id) => sum + Math.max(1, weights.get(id) ?? 1),
      0,
    );
    let childCursor = parentWedge.angle - usableSpan / 2;
    for (const kidId of kids) {
      seen.add(kidId);
      const kw = Math.max(1, weights.get(kidId) ?? 1);
      const kSpan = (kw / kidTotal) * usableSpan;
      wedges.set(kidId, { angle: childCursor + kSpan / 2, span: kSpan });
      childCursor += kSpan;
      bfs.push(kidId);
    }
  }
  return wedges;
}

function findRadialSlot(
  parent: GraphMapRect,
  width: number,
  height: number,
  baseAngle: number,
  grid: SpatialGrid,
): GraphMapRect {
  const px = parent.x + parent.width / 2;
  const py = parent.y + parent.height / 2;
  const stepX = (parent.width + width) / 2 + NODE_GAP;
  const stepY = (parent.height + height) / 2 + NODE_GAP;
  const angleOffsets = [0, 0.14, -0.14, 0.28, -0.28];

  for (let radius = 1; radius < 80; radius += 0.25) {
    for (const delta of angleOffsets) {
      const angle = baseAngle + delta / Math.max(1, radius * 0.6);
      const candidate: GraphMapRect = {
        x: px + Math.cos(angle) * radius * stepX - width / 2,
        y: py + Math.sin(angle) * radius * stepY - height / 2,
        width,
        height,
      };
      if (!grid.overlapsAny(candidate, NODE_GAP)) return candidate;
    }
  }
  return {
    x: px + Math.cos(baseAngle) * 80 * stepX - width / 2,
    y: py + Math.sin(baseAngle) * 80 * stepY - height / 2,
    width,
    height,
  };
}

function radialAngleForChild(
  parent: GraphMapRect,
  slotIndex: number,
  assignedWedge: RadialWedge | undefined,
): number {
  if (assignedWedge) return assignedWedge.angle;
  const px = parent.x + parent.width / 2;
  const py = parent.y + parent.height / 2;
  if (Math.hypot(px, py) < 1) {
    return -Math.PI / 2 + slotIndex * GOLDEN_ANGLE;
  }
  const outward = Math.atan2(py, px);
  const fanOffset =
    slotIndex === 0
      ? 0
      : (slotIndex % 2 === 1 ? 1 : -1) * Math.ceil(slotIndex / 2);
  return outward + (fanOffset % 7) * (Math.PI / 7);
}

/**
 * Enhanced tidy radial layout:
 * - Root stays centered at (-w/2, -h/2).
 * - Preserves all `previous` positions for incremental stability.
 * - Uses subtree-weighted angular wedges for fresh trees and golden-angle
 *   concentric rings with spatial-grid collision avoidance for dense fans.
 */
function placeRadial(input: GraphMapLayoutInput): Record<string, GraphMapRect> {
  const positions: Record<string, GraphMapRect> = { ...input.previous };
  if (input.nodes.length === 0) return positions;

  const grid = new SpatialGrid(320);
  for (const rect of Object.values(positions)) grid.insert(rect);

  const rootId = input.nodes[0]?.id ?? "";
  const childrenOf = buildRadialChildren(input, rootId);
  const weights = computeSubtreeWeights(input.nodes, childrenOf);
  const wedges =
    Object.keys(input.previous).length === 0
      ? allocateRadialWedges(rootId, childrenOf, weights)
      : new Map<string, RadialWedge>();

  const slots = new Map<string, number>();
  const pending = [...input.nodes];

  while (pending.length > 0) {
    const readyIndex = pending.findIndex(
      (node) => !node.anchor || positions[node.anchor] !== undefined,
    );
    const node = pending.splice(Math.max(0, readyIndex), 1)[0];
    if (!node) break;

    const anchorKey = node.anchor ?? "";
    const slotIndex = slots.get(anchorKey) ?? 0;
    slots.set(anchorKey, slotIndex + 1);
    if (positions[node.id]) continue;

    const width = nodeWidth(node);
    const height = nodeHeight(node);
    const parentId = node.anchor ?? (node.id !== rootId ? rootId : undefined);
    const parent = parentId ? positions[parentId] : undefined;

    const placed = parent
      ? findRadialSlot(
          parent,
          width,
          height,
          radialAngleForChild(parent, slotIndex, wedges.get(node.id)),
          grid,
        )
      : { x: -width / 2, y: -height / 2, width, height };

    positions[node.id] = placed;
    grid.insert(placed);
  }

  return positions;
}

// ---------------------------------------------------------------------------
// 2. Sugiyama-Style Left-to-Right Layered Layout
// ---------------------------------------------------------------------------

function assignLayeredRanks(
  input: GraphMapLayoutInput,
  adjacency: ReadonlyMap<string, Set<string>>,
  nodeIndex: ReadonlyMap<string, number>,
): Map<string, number> {
  const nodeIds = new Set(input.nodes.map((node) => node.id));
  const bfsRank = new Map<string, number>();

  const bfsFrom = (startId: string) => {
    if (bfsRank.has(startId)) return;
    bfsRank.set(startId, 0);
    const queue: string[] = [startId];
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      const depth = bfsRank.get(current) ?? 0;
      const neighbors = [...(adjacency.get(current) ?? [])].sort(
        (a, b) => (nodeIndex.get(a) ?? 0) - (nodeIndex.get(b) ?? 0),
      );
      for (const neighbor of neighbors) {
        if (bfsRank.has(neighbor)) continue;
        bfsRank.set(neighbor, depth + 1);
        queue.push(neighbor);
      }
    }
  };

  for (const node of input.nodes) {
    if (!bfsRank.has(node.id)) bfsFrom(node.id);
  }

  // DAG longest-path refinement along forward edges (strictly increasing BFS rank).
  const rank = new Map<string, number>(bfsRank);
  const outgoing = new Map<string, string[]>();
  const edgeSeen = new Set<string>();

  const addForward = (u: string, v: string) => {
    if (u === v || !nodeIds.has(u) || !nodeIds.has(v)) return;
    const ru = bfsRank.get(u) ?? 0;
    const rv = bfsRank.get(v) ?? 0;
    if (ru === rv) return;
    const [src, dst] = ru < rv ? [u, v] : [v, u];
    const key = `${src}->${dst}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    const list = outgoing.get(src);
    if (list) list.push(dst);
    else outgoing.set(src, [dst]);
  };

  for (const node of input.nodes) {
    if (node.anchor) addForward(node.anchor, node.id);
  }
  for (const edge of input.edges ?? []) addForward(edge.source, edge.target);

  const orderedByBfs = [...input.nodes].sort(
    (a, b) =>
      (bfsRank.get(a.id) ?? 0) - (bfsRank.get(b.id) ?? 0) ||
      (nodeIndex.get(a.id) ?? 0) - (nodeIndex.get(b.id) ?? 0),
  );
  for (const node of orderedByBfs) {
    const r = rank.get(node.id) ?? 0;
    for (const target of outgoing.get(node.id) ?? []) {
      if (r + 1 > (rank.get(target) ?? 0)) rank.set(target, r + 1);
    }
  }
  return rank;
}

function minimizeLayerCrossings(
  layers: string[][],
  rank: ReadonlyMap<string, number>,
  adjacency: ReadonlyMap<string, Set<string>>,
  tieBreak: (a: string, b: string) => number,
): void {
  const positionInLayer = new Map<string, number>();
  const syncLayer = (layer: readonly string[]) => {
    for (let i = 0; i < layer.length; i++) {
      const id = layer[i];
      if (id) positionInLayer.set(id, i);
    }
  };
  for (const layer of layers) syncLayer(layer);

  const sortLayer = (layerRank: number, direction: "prev" | "next") => {
    const layer = layers[layerRank];
    if (!layer || layer.length <= 1) return;

    const scores = new Map<string, number>();
    for (let i = 0; i < layer.length; i++) {
      const id = layer[i];
      if (!id) continue;
      let weightedSum = 0;
      let totalWeight = 0;
      for (const neighbor of adjacency.get(id) ?? []) {
        const nr = rank.get(neighbor) ?? 0;
        const matches = direction === "prev" ? nr < layerRank : nr > layerRank;
        if (!matches) continue;
        const weight = 1 / Math.abs(layerRank - nr);
        weightedSum += (positionInLayer.get(neighbor) ?? 0) * weight;
        totalWeight += weight;
      }
      scores.set(id, totalWeight > 0 ? weightedSum / totalWeight : i);
    }

    layer.sort((a, b) => {
      const diff = (scores.get(a) ?? 0) - (scores.get(b) ?? 0);
      return Math.abs(diff) > 1e-6 ? diff : tieBreak(a, b);
    });
    syncLayer(layer);
  };

  const maxRank = layers.length - 1;
  for (let pass = 0; pass < 3; pass++) {
    for (let r = 1; r <= maxRank; r++) sortLayer(r, "prev");
    for (let r = maxRank - 1; r >= 0; r--) sortLayer(r, "next");
  }
}

function stackLayeredColumns(
  layers: readonly string[][],
  nodeMap: ReadonlyMap<string, GraphMapLayoutNode>,
): Record<string, GraphMapRect> {
  const positions: Record<string, GraphMapRect> = {};
  const colWidths = layers.map((layer) =>
    layer.reduce((maxW, id) => {
      const node = nodeMap.get(id);
      return Math.max(maxW, node ? nodeWidth(node) : DEFAULT_WIDTH);
    }, DEFAULT_WIDTH),
  );

  const colX: number[] = [];
  for (let r = 0; r < layers.length; r++) {
    if (r === 0) {
      colX.push(-(colWidths[0] ?? DEFAULT_WIDTH) / 2);
    } else {
      colX.push(
        (colX[r - 1] ?? 0) +
          (colWidths[r - 1] ?? DEFAULT_WIDTH) +
          LAYER_COL_GAP,
      );
    }
  }

  for (let r = 0; r < layers.length; r++) {
    const layer = layers[r];
    if (!layer || layer.length === 0) continue;
    const cw = colWidths[r] ?? DEFAULT_WIDTH;
    const cx = colX[r] ?? 0;

    const rowGapAt = (idx: number): number => {
      if (idx === 0) return 0;
      const cur = nodeMap.get(layer[idx] ?? "");
      const prev = nodeMap.get(layer[idx - 1] ?? "");
      const crossGroup =
        cur?.groupId !== undefined &&
        prev?.groupId !== undefined &&
        cur.groupId !== prev.groupId;
      return LAYER_ROW_GAP + (crossGroup ? 28 : 0);
    };

    let totalHeight = 0;
    for (let i = 0; i < layer.length; i++) {
      const node = nodeMap.get(layer[i] ?? "");
      if (node) totalHeight += nodeHeight(node) + rowGapAt(i);
    }

    let y = -totalHeight / 2;
    for (let i = 0; i < layer.length; i++) {
      const id = layer[i];
      const node = id ? nodeMap.get(id) : undefined;
      if (!id || !node) continue;
      y += rowGapAt(i);
      const w = nodeWidth(node);
      const h = nodeHeight(node);
      positions[id] = { x: cx + (cw - w) / 2, y, width: w, height: h };
      y += h;
    }
  }

  return positions;
}

/**
 * Sugiyama-style left-to-right layered hierarchical layout:
 * - Assigns ranks via BFS distance + DAG longest-path refinement.
 * - Runs 3 forward/backward passes of barycenter crossing minimization.
 * - Stacks nodes vertically per column with variable sizes and generous gutters.
 * - Respects pinned positions and resolves collisions deterministically.
 */
function placeLayered(
  input: GraphMapLayoutInput,
  pinned: ReadonlySet<string>,
): Record<string, GraphMapRect> {
  if (input.nodes.length === 0) return {};

  const nodeMap = new Map(input.nodes.map((node) => [node.id, node]));
  const nodeIndex = new Map(input.nodes.map((node, i) => [node.id, i]));
  const adjacency = buildUndirectedAdjacency(input.nodes, input.edges);
  const rank = assignLayeredRanks(input, adjacency, nodeIndex);

  let maxRank = 0;
  for (const value of rank.values()) {
    if (value > maxRank) maxRank = value;
  }
  const layers: string[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const node of input.nodes) layers[rank.get(node.id) ?? 0]?.push(node.id);

  const tieBreak = (a: string, b: string): number => {
    const na = nodeMap.get(a);
    const nb = nodeMap.get(b);
    const groupCmp = (na?.groupId ?? "").localeCompare(nb?.groupId ?? "");
    if (groupCmp !== 0) return groupCmp;
    const kindCmp = (na?.entityKind ?? "").localeCompare(nb?.entityKind ?? "");
    if (kindCmp !== 0) return kindCmp;
    return (nodeIndex.get(a) ?? 0) - (nodeIndex.get(b) ?? 0);
  };
  for (const layer of layers) layer.sort(tieBreak);

  minimizeLayerCrossings(layers, rank, adjacency, tieBreak);
  const positions = stackLayeredColumns(layers, nodeMap);

  const locked = new Set<string>();
  for (const id of pinned) {
    const prev = input.previous[id];
    if (prev && positions[id]) {
      positions[id] = { ...prev };
      locked.add(id);
    }
  }

  if (locked.size > 0) {
    resolveNodeCollisions(
      input.nodes.map((node) => node.id),
      positions,
      locked,
      LAYER_ROW_GAP,
    );
  }

  return positions;
}

// ---------------------------------------------------------------------------
// 3. Organic Force-Directed Cluster Layout
// ---------------------------------------------------------------------------

interface ClusterSimState {
  cx: Float64Array;
  cy: Float64Array;
  widths: Float64Array;
  heights: Float64Array;
  fx: Float64Array;
  fy: Float64Array;
  locked: Set<string>;
  centroids: Map<string, { x: number; y: number }>;
  springEdges: Array<[number, number]>;
}

function buildClusterCentroids(
  nodes: readonly GraphMapLayoutNode[],
): Map<string, { x: number; y: number }> {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    const key = node.groupId ?? node.entityKind ?? "default";
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }

  const centroids = new Map<string, { x: number; y: number }>();
  const orbit =
    keys.length <= 1 ? 0 : Math.max(360, Math.sqrt(nodes.length) * 145);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!key) continue;
    if (keys.length === 1) {
      centroids.set(key, { x: 0, y: 0 });
    } else {
      const angle = -Math.PI / 2 + (i * Math.PI * 2) / keys.length;
      centroids.set(key, {
        x: Math.cos(angle) * orbit,
        y: Math.sin(angle) * orbit * 0.78,
      });
    }
  }
  return centroids;
}

function buildSpringEdges(
  nodes: readonly GraphMapLayoutNode[],
  edges: readonly GraphMapLayoutEdge[] | undefined,
): Array<[number, number]> {
  const idToIndex = new Map(nodes.map((node, i) => [node.id, i]));
  const result: Array<[number, number]> = [];
  const seen = new Set<string>();

  const add = (aId: string, bId: string) => {
    const ai = idToIndex.get(aId);
    const bi = idToIndex.get(bId);
    if (ai === undefined || bi === undefined || ai === bi) return;
    const lo = Math.min(ai, bi);
    const hi = Math.max(ai, bi);
    const key = `${lo}:${hi}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push([lo, hi]);
  };

  for (const node of nodes) {
    if (node.anchor) add(node.anchor, node.id);
  }
  for (const edge of edges ?? []) add(edge.source, edge.target);
  return result;
}

function initClusterState(
  input: GraphMapLayoutInput,
  pinned: ReadonlySet<string>,
): ClusterSimState {
  const count = input.nodes.length;
  const rootId = input.nodes[0]?.id ?? "";
  const centroids = buildClusterCentroids(input.nodes);
  const cx = new Float64Array(count);
  const cy = new Float64Array(count);
  const widths = new Float64Array(count);
  const heights = new Float64Array(count);
  const locked = new Set<string>();
  const slotByCluster = new Map<string, number>();

  for (let i = 0; i < count; i++) {
    const node = input.nodes[i];
    if (!node) continue;
    const prev = pinned.has(node.id) ? input.previous[node.id] : undefined;
    if (prev) {
      cx[i] = prev.x + prev.width / 2;
      cy[i] = prev.y + prev.height / 2;
      widths[i] = prev.width;
      heights[i] = prev.height;
      locked.add(node.id);
      continue;
    }

    widths[i] = nodeWidth(node);
    heights[i] = nodeHeight(node);
    if (node.id === rootId) continue;

    const key = node.groupId ?? node.entityKind ?? "default";
    const centroid = centroids.get(key) ?? { x: 0, y: 0 };
    const slot = slotByCluster.get(key) ?? 0;
    slotByCluster.set(key, slot + 1);
    const ring = 1 + Math.floor(slot / 6);
    const angle = -Math.PI / 2 + slot * GOLDEN_ANGLE;
    cx[i] = centroid.x + Math.cos(angle) * ring * (DEFAULT_WIDTH * 0.65);
    cy[i] = centroid.y + Math.sin(angle) * ring * (DEFAULT_HEIGHT * 0.85);
  }

  return {
    cx,
    cy,
    widths,
    heights,
    fx: new Float64Array(count),
    fy: new Float64Array(count),
    locked,
    centroids,
    springEdges: buildSpringEdges(input.nodes, input.edges),
  };
}

function applyPairRepulsion(
  i: number,
  j: number,
  state: ClusterSimState,
): void {
  let dx = (state.cx[j] ?? 0) - (state.cx[i] ?? 0);
  let dy = (state.cy[j] ?? 0) - (state.cy[i] ?? 0);
  let dist = Math.hypot(dx, dy);
  if (dist < 1e-3) {
    const angle = ((i * 73 + j * 37) % 360) * (Math.PI / 180);
    dx = Math.cos(angle);
    dy = Math.sin(angle);
    dist = 1;
  }
  const minX =
    ((state.widths[i] ?? DEFAULT_WIDTH) + (state.widths[j] ?? DEFAULT_WIDTH)) /
      2 +
    NODE_GAP;
  const minY =
    ((state.heights[i] ?? DEFAULT_HEIGHT) +
      (state.heights[j] ?? DEFAULT_HEIGHT)) /
      2 +
    NODE_GAP;
  const desired = Math.hypot(minX, minY) * 0.85;

  if (dist < desired * 2.4) {
    const push = Math.min(
      ((desired * desired) / Math.max(dist * dist, 1600)) * 28,
      180,
    );
    const ux = dx / dist;
    const uy = dy / dist;
    state.fx[i] = (state.fx[i] ?? 0) - ux * push;
    state.fy[i] = (state.fy[i] ?? 0) - uy * push;
    state.fx[j] = (state.fx[j] ?? 0) + ux * push;
    state.fy[j] = (state.fy[j] ?? 0) + uy * push;
  }
}

function applyAllRepulsion(count: number, state: ClusterSimState): void {
  if (count <= 60) {
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) applyPairRepulsion(i, j, state);
    }
    return;
  }

  const CELL_SIZE = 440;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const key = `${Math.floor((state.cx[i] ?? 0) / CELL_SIZE)},${Math.floor((state.cy[i] ?? 0) / CELL_SIZE)}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }

  for (let i = 0; i < count; i++) {
    const gx = Math.floor((state.cx[i] ?? 0) / CELL_SIZE);
    const gy = Math.floor((state.cy[i] ?? 0) / CELL_SIZE);
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        const bucket = grid.get(`${gx + ox},${gy + oy}`);
        if (!bucket) continue;
        for (const j of bucket) {
          if (j > i) applyPairRepulsion(i, j, state);
        }
      }
    }
  }
}

function stepClusterSimulation(
  nodes: readonly GraphMapLayoutNode[],
  rootId: string,
  state: ClusterSimState,
  maxStep: number,
): void {
  const count = nodes.length;
  state.fx.fill(0);
  state.fy.fill(0);

  applyAllRepulsion(count, state);

  for (const [i, j] of state.springEdges) {
    const dx = (state.cx[j] ?? 0) - (state.cx[i] ?? 0);
    const dy = (state.cy[j] ?? 0) - (state.cy[i] ?? 0);
    const dist = Math.hypot(dx, dy) || 1;
    const ideal =
      Math.hypot(
        ((state.widths[i] ?? DEFAULT_WIDTH) +
          (state.widths[j] ?? DEFAULT_WIDTH)) /
          2,
        ((state.heights[i] ?? DEFAULT_HEIGHT) +
          (state.heights[j] ?? DEFAULT_HEIGHT)) /
          2,
      ) + 72;
    const force = (dist - ideal) * 0.08;
    const ux = dx / dist;
    const uy = dy / dist;
    state.fx[i] = (state.fx[i] ?? 0) + ux * force;
    state.fy[i] = (state.fy[i] ?? 0) + uy * force;
    state.fx[j] = (state.fx[j] ?? 0) - ux * force;
    state.fy[j] = (state.fy[j] ?? 0) - uy * force;
  }

  for (let i = 0; i < count; i++) {
    const node = nodes[i];
    if (!node || state.locked.has(node.id)) continue;

    if (node.id === rootId) {
      state.fx[i] = (state.fx[i] ?? 0) - (state.cx[i] ?? 0) * 0.35;
      state.fy[i] = (state.fy[i] ?? 0) - (state.cy[i] ?? 0) * 0.35;
    } else {
      const key = node.groupId ?? node.entityKind ?? "default";
      const centroid = state.centroids.get(key) ?? { x: 0, y: 0 };
      const pull = node.groupId ? 0.14 : 0.06;
      state.fx[i] =
        (state.fx[i] ?? 0) +
        (centroid.x - (state.cx[i] ?? 0)) * pull -
        (state.cx[i] ?? 0) * 0.015;
      state.fy[i] =
        (state.fy[i] ?? 0) +
        (centroid.y - (state.cy[i] ?? 0)) * pull -
        (state.cy[i] ?? 0) * 0.015;
    }

    const dx = state.fx[i] ?? 0;
    const dy = state.fy[i] ?? 0;
    const mag = Math.hypot(dx, dy);
    if (mag > 1e-4) {
      const step = Math.min(mag, maxStep);
      state.cx[i] = (state.cx[i] ?? 0) + (dx / mag) * step;
      state.cy[i] = (state.cy[i] ?? 0) + (dy / mag) * step;
    }
  }
}

/**
 * Organic force-directed cluster layout:
 * - Deterministic 64-iteration simulation: spring attraction along edges,
 *   spatial-grid repulsion, gentle gravity toward groupId/entityKind cluster
 *   centroids, root anchored near origin, pinned positions locked, and AABB
 *   overlap resolution.
 */
function placeCluster(
  input: GraphMapLayoutInput,
  pinned: ReadonlySet<string>,
): Record<string, GraphMapRect> {
  const positions: Record<string, GraphMapRect> = {};
  if (input.nodes.length === 0) return positions;

  const rootId = input.nodes[0]?.id ?? "";
  const state = initClusterState(input, pinned);
  const ITERATIONS = 64;

  for (let iter = 0; iter < ITERATIONS; iter++) {
    const maxStep = 220 * (1 - (iter / ITERATIONS) * 0.92);
    stepClusterSimulation(input.nodes, rootId, state, maxStep);
  }

  for (let i = 0; i < input.nodes.length; i++) {
    const node = input.nodes[i];
    if (!node) continue;
    const prev = state.locked.has(node.id)
      ? input.previous[node.id]
      : undefined;
    if (prev) {
      positions[node.id] = { ...prev };
    } else {
      const w = state.widths[i] ?? DEFAULT_WIDTH;
      const h = state.heights[i] ?? DEFAULT_HEIGHT;
      positions[node.id] = {
        x: (state.cx[i] ?? 0) - w / 2,
        y: (state.cy[i] ?? 0) - h / 2,
        width: w,
        height: h,
      };
    }
  }

  resolveNodeCollisions(
    input.nodes.map((node) => node.id),
    positions,
    state.locked,
    NODE_GAP,
  );

  return positions;
}

// ---------------------------------------------------------------------------
// Group Frames & Separation
// ---------------------------------------------------------------------------

function computeGroupFrame(
  memberIds: readonly string[],
  positions: Record<string, GraphMapRect>,
): GraphMapRect | undefined {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const id of memberIds) {
    const rect = positions[id];
    if (!rect) continue;
    if (rect.x < minX) minX = rect.x;
    if (rect.y < minY) minY = rect.y;
    if (rect.x + rect.width > maxX) maxX = rect.x + rect.width;
    if (rect.y + rect.height > maxY) maxY = rect.y + rect.height;
  }

  if (!Number.isFinite(minX)) return undefined;
  return {
    x: minX - GROUP_PAD_SIDE,
    y: minY - GROUP_PAD_TOP,
    width: maxX - minX + GROUP_PAD_SIDE * 2,
    height: maxY - minY + GROUP_PAD_TOP + GROUP_PAD_BOTTOM,
  };
}

function pushRectOutOfFrame(rect: GraphMapRect, frame: GraphMapRect): void {
  if (!rectsOverlap(rect, frame, GROUP_GAP)) return;
  const overlapLeft = rect.x + rect.width + GROUP_GAP - frame.x;
  const overlapRight = frame.x + frame.width + GROUP_GAP - rect.x;
  const overlapTop = rect.y + rect.height + GROUP_GAP - frame.y;
  const overlapBottom = frame.y + frame.height + GROUP_GAP - rect.y;
  const minShift = Math.min(
    overlapLeft,
    overlapRight,
    overlapTop,
    overlapBottom,
  );
  if (minShift === overlapLeft) rect.x -= overlapLeft;
  else if (minShift === overlapRight) rect.x += overlapRight;
  else if (minShift === overlapTop) rect.y -= overlapTop;
  else rect.y += overlapBottom;
}

function separateDistinctGroupFrames(
  groupIds: readonly string[],
  frames: Record<string, GraphMapRect>,
  groupLocked: ReadonlySet<string>,
  lockedObstacles: readonly GraphMapRect[],
  translateGroup: (groupId: string, dx: number, dy: number) => void,
): void {
  const halfGap = GROUP_GAP / 2;
  for (let iter = 0; iter < 40; iter++) {
    let moved = false;
    for (let i = 0; i < groupIds.length; i++) {
      const idA = groupIds[i];
      const a = idA ? frames[idA] : undefined;
      if (!idA || !a) continue;

      if (!groupLocked.has(idA)) {
        for (let k = 0; k < lockedObstacles.length; k++) {
          const obstacle = lockedObstacles[k];
          if (!obstacle) continue;
          const sep = separatePair(
            obstacle,
            a,
            true,
            false,
            halfGap,
            i + k + 1,
          );
          if (!sep) continue;
          moved = true;
          translateGroup(idA, sep.dx, sep.dy);
          a.x += sep.dx;
          a.y += sep.dy;
        }
      }

      for (let j = i + 1; j < groupIds.length; j++) {
        const idB = groupIds[j];
        const b = idB ? frames[idB] : undefined;
        if (!idB || !b) continue;

        const aLocked = groupLocked.has(idA);
        const bLocked = groupLocked.has(idB);
        const sep = separatePair(a, b, aLocked, bLocked, halfGap, j - i);
        if (!sep) continue;

        moved = true;
        if (aLocked) {
          translateGroup(idB, sep.dx, sep.dy);
          b.x += sep.dx;
          b.y += sep.dy;
        } else if (bLocked) {
          translateGroup(idA, -sep.dx, -sep.dy);
          a.x -= sep.dx;
          a.y -= sep.dy;
        } else {
          translateGroup(idA, -sep.dx / 2, -sep.dy / 2);
          translateGroup(idB, sep.dx / 2, sep.dy / 2);
          a.x -= sep.dx / 2;
          a.y -= sep.dy / 2;
          b.x += sep.dx / 2;
          b.y += sep.dy / 2;
        }
      }
    }
    if (!moved) break;
  }
}

/**
 * Compute padded group container rectangles around members sharing `groupId`,
 * and separate distinct groups (and ungrouped nodes) so no group frames overlap.
 */
function layoutGroupFrames(
  nodes: readonly GraphMapLayoutNode[],
  positions: Record<string, GraphMapRect>,
  lockedNodes: ReadonlySet<string>,
): Record<string, GraphMapRect> | undefined {
  const membersByGroup = new Map<string, string[]>();
  const ungroupedIds: string[] = [];

  for (const node of nodes) {
    if (node.groupId) {
      const list = membersByGroup.get(node.groupId);
      if (list) list.push(node.id);
      else membersByGroup.set(node.groupId, [node.id]);
    } else {
      ungroupedIds.push(node.id);
    }
  }

  if (membersByGroup.size === 0) return undefined;

  const groupIds = [...membersByGroup.keys()].sort();
  const groupLocked = new Set<string>(
    groupIds.filter((gid) =>
      (membersByGroup.get(gid) ?? []).some((id) => lockedNodes.has(id)),
    ),
  );

  const translateGroup = (groupId: string, dx: number, dy: number) => {
    for (const id of membersByGroup.get(groupId) ?? []) {
      if (lockedNodes.has(id)) continue;
      const rect = positions[id];
      if (!rect) continue;
      rect.x += dx;
      rect.y += dy;
    }
  };

  const frames: Record<string, GraphMapRect> = {};
  const recomputeFrames = () => {
    for (const groupId of groupIds) {
      const frame = computeGroupFrame(
        membersByGroup.get(groupId) ?? [],
        positions,
      );
      if (frame) frames[groupId] = frame;
    }
  };

  const lockedObstacles: GraphMapRect[] = [];
  for (const ungroupedId of ungroupedIds) {
    if (!lockedNodes.has(ungroupedId)) continue;
    const rect = positions[ungroupedId];
    if (rect) lockedObstacles.push(rect);
  }

  for (let round = 0; round < 3; round++) {
    recomputeFrames();
    separateDistinctGroupFrames(
      groupIds,
      frames,
      groupLocked,
      lockedObstacles,
      translateGroup,
    );

    for (const ungroupedId of ungroupedIds) {
      if (lockedNodes.has(ungroupedId)) continue;
      const nodeRect = positions[ungroupedId];
      if (!nodeRect) continue;
      for (const groupId of groupIds) {
        const frame = frames[groupId];
        if (frame) pushRectOutOfFrame(nodeRect, frame);
      }
    }

    for (const groupId of groupIds) {
      resolveNodeCollisions(
        membersByGroup.get(groupId) ?? [],
        positions,
        lockedNodes,
        NODE_GAP,
        24,
      );
    }
    if (ungroupedIds.length > 1) {
      resolveNodeCollisions(ungroupedIds, positions, lockedNodes, NODE_GAP, 24);
    }
  }

  recomputeFrames();
  return frames;
}

/**
 * Deterministic, zero-overlap layout engine supporting radial, layered, and
 * organic cluster modes, pinned nodes, variable card sizes, and group frames.
 */
export function placeGraphMap(
  input: GraphMapLayoutInput,
): GraphMapLayoutOutput {
  const mode: GraphMapLayoutMode = input.mode ?? "radial";
  const pinned = new Set(input.pinned ?? []);

  let positions: Record<string, GraphMapRect>;
  let lockedForGroups: Set<string>;

  if (mode === "layered") {
    positions = placeLayered(input, pinned);
    lockedForGroups = new Set(
      [...pinned].filter((id) => input.previous[id] !== undefined),
    );
  } else if (mode === "cluster") {
    positions = placeCluster(input, pinned);
    lockedForGroups = new Set(
      [...pinned].filter((id) => input.previous[id] !== undefined),
    );
  } else {
    positions = placeRadial(input);
    lockedForGroups = new Set([
      ...Object.keys(input.previous),
      ...[...pinned].filter((id) => input.previous[id] !== undefined),
    ]);
  }

  const groupFrames = layoutGroupFrames(
    input.nodes,
    positions,
    lockedForGroups,
  );

  return groupFrames
    ? { revision: input.revision, positions, groupFrames }
    : { revision: input.revision, positions };
}
