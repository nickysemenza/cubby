import type { GraphNode, PreparedGraph } from "./dependency-graph-model";

export const CARD_WIDTH = 248;
export const CARD_HEIGHT = 136;
const LAYER_COL_GAP = 104;
const LAYER_ROW_GAP = 36;
const NODE_GAP = 40;
const GROUP_PAD_TOP = 44;
const GROUP_PAD_SIDE = 20;
const GROUP_PAD_BOTTOM = 20;
const GROUP_GAP = 32;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export type LayoutMode = "layered" | "radial" | "cluster";

export interface LayoutRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const KIND_ACCENT: Record<string, string> = {
  project: "var(--chart-4)",
  task: "var(--chart-3)",
  recipe: "var(--chart-5)",
};

export function kindAccent(kind?: string): string {
  return (kind ? KIND_ACCENT[kind] : undefined) ?? "var(--slate)";
}

interface GroupMeta {
  id: string;
  label: string;
  accent: string;
  memberIds: string[];
}

export function buildGroupAssignments(
  nodes: readonly GraphNode[],
  grouped: boolean,
  groupByLocation: boolean,
): {
  groupByNodeId: Map<string, string>;
  groups: Map<string, GroupMeta>;
} {
  const groupByNodeId = new Map<string, string>();
  const groups = new Map<string, GroupMeta>();
  if (!grouped && !groupByLocation) return { groupByNodeId, groups };

  const nodeById = new Map(nodes.map((node) => [node.id, node]));

  for (const node of nodes) {
    let groupId: string | undefined;
    let label = "";
    let accent = kindAccent(node.kind);

    if (groupByLocation) {
      const location = node.locations?.[0]?.trim();
      groupId = location
        ? `group:location:${location}`
        : "group:location:__none__";
      label = location || "No location";
      accent = "var(--slate)";
    } else if (node.parentId != null) {
      groupId = `group:parent:${node.parentId}`;
      const parent = nodeById.get(node.parentId);
      label =
        parent?.name ?? node.parentName ?? node.metadata?.[0] ?? node.parentId;
      accent = kindAccent(parent?.kind ?? node.kind);
    }

    if (!groupId) continue;
    groupByNodeId.set(node.id, groupId);
    const existing = groups.get(groupId);
    if (existing) {
      existing.memberIds.push(node.id);
    } else {
      groups.set(groupId, {
        id: groupId,
        label,
        accent,
        memberIds: [node.id],
      });
    }
  }

  return { groupByNodeId, groups };
}

export function computeFrameFromMembers(
  memberIds: readonly string[],
  positions: Record<string, LayoutRect>,
): LayoutRect | undefined {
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

function rectsOverlap(a: LayoutRect, b: LayoutRect, gap: number): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

function separatePair(
  a: LayoutRect,
  b: LayoutRect,
  halfGap: number,
  tieDir: number,
): { dx: number; dy: number } | undefined {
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

function resolveRectCollisions(
  ids: readonly string[],
  positions: Record<string, LayoutRect>,
  gap = NODE_GAP,
  maxIterations = 48,
): void {
  const halfGap = gap / 2;
  for (let iter = 0; iter < maxIterations; iter++) {
    let moved = false;
    for (let i = 0; i < ids.length; i++) {
      const idA = ids[i];
      const a = idA ? positions[idA] : undefined;
      if (!a) continue;
      for (let j = i + 1; j < ids.length; j++) {
        const idB = ids[j];
        const b = idB ? positions[idB] : undefined;
        if (!b) continue;
        const sep = separatePair(a, b, halfGap, j - i);
        if (!sep) continue;
        moved = true;
        a.x -= sep.dx / 2;
        a.y -= sep.dy / 2;
        b.x += sep.dx / 2;
        b.y += sep.dy / 2;
      }
    }
    if (!moved) break;
  }
}

function buildUndirectedMap(graph: PreparedGraph): Map<string, Set<string>> {
  const valid = new Set(graph.nodes.map((node) => node.id));
  const map = new Map<string, Set<string>>();
  for (const id of valid) map.set(id, new Set());
  for (const edge of graph.edges) {
    if (
      edge.source === edge.target ||
      !valid.has(edge.source) ||
      !valid.has(edge.target)
    ) {
      continue;
    }
    map.get(edge.source)?.add(edge.target);
    map.get(edge.target)?.add(edge.source);
  }
  return map;
}

function placeLayeredGraph(
  graph: PreparedGraph,
  groupByNodeId: ReadonlyMap<string, string>,
): Record<string, LayoutRect> {
  if (graph.nodes.length === 0) return {};

  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]));
  const indexMap = new Map(graph.nodes.map((node, index) => [node.id, index]));
  const rawLevels = [
    ...new Set(graph.nodes.map((node) => graph.levels[node.id] ?? 0)),
  ].sort((a, b) => a - b);
  const rankOfLevel = new Map(rawLevels.map((level, index) => [level, index]));
  const rankById = new Map<string, number>();
  const layers: string[][] = Array.from({ length: rawLevels.length }, () => []);

  for (const node of graph.nodes) {
    const rank = rankOfLevel.get(graph.levels[node.id] ?? 0) ?? 0;
    rankById.set(node.id, rank);
    layers[rank]?.push(node.id);
  }

  const tieBreak = (a: string, b: string): number => {
    const groupCmp = (groupByNodeId.get(a) ?? "").localeCompare(
      groupByNodeId.get(b) ?? "",
    );
    if (groupCmp !== 0) return groupCmp;
    const kindCmp = (nodeMap.get(a)?.kind ?? "").localeCompare(
      nodeMap.get(b)?.kind ?? "",
    );
    if (kindCmp !== 0) return kindCmp;
    return (indexMap.get(a) ?? 0) - (indexMap.get(b) ?? 0);
  };
  for (const layer of layers) layer.sort(tieBreak);

  // 3 forward/backward barycenter passes to reduce edge crossings.
  const adjacency = buildUndirectedMap(graph);
  const posInLayer = new Map<string, number>();
  const syncLayer = (layer: readonly string[]) => {
    for (let i = 0; i < layer.length; i++) {
      const id = layer[i];
      if (id) posInLayer.set(id, i);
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
      let weighted = 0;
      let total = 0;
      for (const neighbor of adjacency.get(id) ?? []) {
        const nr = rankById.get(neighbor) ?? 0;
        if (direction === "prev" ? nr >= layerRank : nr <= layerRank) continue;
        const weight = 1 / Math.abs(layerRank - nr);
        weighted += (posInLayer.get(neighbor) ?? 0) * weight;
        total += weight;
      }
      scores.set(id, total > 0 ? weighted / total : i);
    }
    layer.sort((a, b) => {
      const diff = (scores.get(a) ?? 0) - (scores.get(b) ?? 0);
      return Math.abs(diff) > 1e-6 ? diff : tieBreak(a, b);
    });
    syncLayer(layer);
  };

  for (let pass = 0; pass < 3; pass++) {
    for (let r = 1; r < layers.length; r++) sortLayer(r, "prev");
    for (let r = layers.length - 2; r >= 0; r--) sortLayer(r, "next");
  }

  const positions: Record<string, LayoutRect> = {};
  const colStep = CARD_WIDTH + LAYER_COL_GAP;

  for (let r = 0; r < layers.length; r++) {
    const layer = layers[r];
    if (!layer || layer.length === 0) continue;
    const x = r * colStep - CARD_WIDTH / 2;

    const gapAt = (idx: number): number => {
      if (idx === 0) return 0;
      const curG = groupByNodeId.get(layer[idx] ?? "");
      const prevG = groupByNodeId.get(layer[idx - 1] ?? "");
      return (
        LAYER_ROW_GAP +
        (curG !== undefined && prevG !== undefined && curG !== prevG ? 24 : 0)
      );
    };

    let totalHeight = 0;
    for (let i = 0; i < layer.length; i++)
      totalHeight += CARD_HEIGHT + gapAt(i);

    let y = -totalHeight / 2;
    for (let i = 0; i < layer.length; i++) {
      const id = layer[i];
      if (!id) continue;
      y += gapAt(i);
      positions[id] = { x, y, width: CARD_WIDTH, height: CARD_HEIGHT };
      y += CARD_HEIGHT;
    }
  }

  return positions;
}

function placeRadialGraph(
  graph: PreparedGraph,
  focus?: string,
): Record<string, LayoutRect> {
  if (graph.nodes.length === 0) return {};

  const adjacency = buildUndirectedMap(graph);
  const rootId =
    (focus && graph.nodes.some((node) => node.id === focus)
      ? focus
      : undefined) ??
    graph.nodes.find((node) => (graph.levels[node.id] ?? 0) === 0)?.id ??
    graph.nodes[0]?.id ??
    "";

  const depth = new Map<string, number>([[rootId, 0]]);
  const queue = [rootId];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (!current) continue;
    const d = depth.get(current) ?? 0;
    for (const neighbor of adjacency.get(current) ?? []) {
      if (depth.has(neighbor)) continue;
      depth.set(neighbor, d + 1);
      queue.push(neighbor);
    }
  }

  let maxConnectedDepth = 0;
  for (const value of depth.values()) {
    if (value > maxConnectedDepth) maxConnectedDepth = value;
  }
  const outerRing = maxConnectedDepth + 1;
  const rings = new Map<number, string[]>();
  for (const node of graph.nodes) {
    const ring = depth.get(node.id) ?? outerRing;
    const list = rings.get(ring);
    if (list) list.push(node.id);
    else rings.set(ring, [node.id]);
  }

  const positions: Record<string, LayoutRect> = {};
  for (const [ring, ids] of rings.entries()) {
    if (ring === 0) {
      const id = ids[0];
      if (id) {
        positions[id] = {
          x: -CARD_WIDTH / 2,
          y: -CARD_HEIGHT / 2,
          width: CARD_WIDTH,
          height: CARD_HEIGHT,
        };
      }
      continue;
    }
    const rx = Math.max(
      ring * (CARD_WIDTH + 96),
      (ids.length * (CARD_WIDTH + 48)) / (Math.PI * 2),
    );
    const ry = Math.max(
      ring * (CARD_HEIGHT + 92),
      (ids.length * (CARD_HEIGHT + 44)) / (Math.PI * 2),
    );
    ids.forEach((id, index) => {
      const angle = -Math.PI / 2 + (index * Math.PI * 2) / ids.length;
      positions[id] = {
        x: Math.cos(angle) * rx - CARD_WIDTH / 2,
        y: Math.sin(angle) * ry - CARD_HEIGHT / 2,
        width: CARD_WIDTH,
        height: CARD_HEIGHT,
      };
    });
  }

  resolveRectCollisions(
    graph.nodes.map((node) => node.id),
    positions,
    NODE_GAP,
  );
  return positions;
}

function placeClusterGraph(
  graph: PreparedGraph,
  groupByNodeId: ReadonlyMap<string, string>,
  focus?: string,
): Record<string, LayoutRect> {
  const count = graph.nodes.length;
  if (count === 0) return {};

  const idToIndex = new Map(graph.nodes.map((node, index) => [node.id, index]));
  const clusterKeys: string[] = [];
  const seenKeys = new Set<string>();
  const clusterKeyFor = (node: GraphNode) =>
    groupByNodeId.get(node.id) ?? node.kind ?? "default";

  for (const node of graph.nodes) {
    const key = clusterKeyFor(node);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      clusterKeys.push(key);
    }
  }

  const centroids = new Map<string, { x: number; y: number }>();
  const orbit =
    clusterKeys.length <= 1 ? 0 : Math.max(320, Math.sqrt(count) * 140);
  clusterKeys.forEach((key, index) => {
    if (clusterKeys.length === 1) {
      centroids.set(key, { x: 0, y: 0 });
    } else {
      const angle = -Math.PI / 2 + (index * Math.PI * 2) / clusterKeys.length;
      centroids.set(key, {
        x: Math.cos(angle) * orbit,
        y: Math.sin(angle) * orbit * 0.78,
      });
    }
  });

  const cx = new Float64Array(count);
  const cy = new Float64Array(count);
  const fx = new Float64Array(count);
  const fy = new Float64Array(count);
  const slotByCluster = new Map<string, number>();

  graph.nodes.forEach((node, index) => {
    if (focus && node.id === focus) return;
    const key = clusterKeyFor(node);
    const centroid = centroids.get(key) ?? { x: 0, y: 0 };
    const slot = slotByCluster.get(key) ?? 0;
    slotByCluster.set(key, slot + 1);
    const ring = 1 + Math.floor(slot / 6);
    const angle = -Math.PI / 2 + slot * GOLDEN_ANGLE;
    cx[index] = centroid.x + Math.cos(angle) * ring * (CARD_WIDTH * 0.65);
    cy[index] = centroid.y + Math.sin(angle) * ring * (CARD_HEIGHT * 0.85);
  });

  const springEdges: Array<[number, number]> = [];
  for (const edge of graph.edges) {
    const a = idToIndex.get(edge.source);
    const b = idToIndex.get(edge.target);
    if (a !== undefined && b !== undefined && a !== b) springEdges.push([a, b]);
  }

  const desired = Math.hypot(CARD_WIDTH + NODE_GAP, CARD_HEIGHT + NODE_GAP);
  const iterations = 48;
  for (let iter = 0; iter < iterations; iter++) {
    fx.fill(0);
    fy.fill(0);
    const maxStep = 200 * (1 - (iter / iterations) * 0.9);

    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        let dx = (cx[j] ?? 0) - (cx[i] ?? 0);
        let dy = (cy[j] ?? 0) - (cy[i] ?? 0);
        let dist = Math.hypot(dx, dy);
        if (dist < 1e-3) {
          dx = 1;
          dy = 0;
          dist = 1;
        }
        if (dist < desired * 2.2) {
          const push = Math.min(
            ((desired * desired) / Math.max(dist * dist, 1600)) * 24,
            160,
          );
          const ux = dx / dist;
          const uy = dy / dist;
          fx[i] = (fx[i] ?? 0) - ux * push;
          fy[i] = (fy[i] ?? 0) - uy * push;
          fx[j] = (fx[j] ?? 0) + ux * push;
          fy[j] = (fy[j] ?? 0) + uy * push;
        }
      }
    }

    for (const [a, b] of springEdges) {
      const dx = (cx[b] ?? 0) - (cx[a] ?? 0);
      const dy = (cy[b] ?? 0) - (cy[a] ?? 0);
      const dist = Math.hypot(dx, dy) || 1;
      const force = (dist - desired) * 0.08;
      const ux = dx / dist;
      const uy = dy / dist;
      fx[a] = (fx[a] ?? 0) + ux * force;
      fy[a] = (fy[a] ?? 0) + uy * force;
      fx[b] = (fx[b] ?? 0) - ux * force;
      fy[b] = (fy[b] ?? 0) - uy * force;
    }

    for (let i = 0; i < count; i++) {
      const node = graph.nodes[i];
      if (!node) continue;
      const centroid = centroids.get(clusterKeyFor(node)) ?? { x: 0, y: 0 };
      const pull = groupByNodeId.has(node.id) ? 0.14 : 0.06;
      const dx = (fx[i] ?? 0) + (centroid.x - (cx[i] ?? 0)) * pull;
      const dy = (fy[i] ?? 0) + (centroid.y - (cy[i] ?? 0)) * pull;
      const mag = Math.hypot(dx, dy);
      if (mag > 1e-4) {
        const step = Math.min(mag, maxStep);
        cx[i] = (cx[i] ?? 0) + (dx / mag) * step;
        cy[i] = (cy[i] ?? 0) + (dy / mag) * step;
      }
    }
  }

  const positions: Record<string, LayoutRect> = {};
  graph.nodes.forEach((node, index) => {
    positions[node.id] = {
      x: (cx[index] ?? 0) - CARD_WIDTH / 2,
      y: (cy[index] ?? 0) - CARD_HEIGHT / 2,
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
    };
  });

  resolveRectCollisions(
    graph.nodes.map((node) => node.id),
    positions,
    NODE_GAP,
  );
  return positions;
}

function pushRectOutsideFrame(rect: LayoutRect, frame: LayoutRect): void {
  if (!rectsOverlap(rect, frame, GROUP_GAP)) return;
  const left = rect.x + rect.width + GROUP_GAP - frame.x;
  const right = frame.x + frame.width + GROUP_GAP - rect.x;
  const top = rect.y + rect.height + GROUP_GAP - frame.y;
  const bottom = frame.y + frame.height + GROUP_GAP - rect.y;
  const minShift = Math.min(left, right, top, bottom);
  if (minShift === left) rect.x -= left;
  else if (minShift === right) rect.x += right;
  else if (minShift === top) rect.y -= top;
  else rect.y += bottom;
}

function layoutDependencyGroupFrames(
  nodes: readonly GraphNode[],
  groups: ReadonlyMap<string, GroupMeta>,
  groupByNodeId: ReadonlyMap<string, string>,
  positions: Record<string, LayoutRect>,
): Record<string, LayoutRect> {
  if (groups.size === 0) return {};

  const groupIds = [...groups.keys()].sort();
  const ungroupedIds = nodes
    .filter((node) => !groupByNodeId.has(node.id))
    .map((node) => node.id);

  const translateGroup = (groupId: string, dx: number, dy: number) => {
    for (const memberId of groups.get(groupId)?.memberIds ?? []) {
      const rect = positions[memberId];
      if (!rect) continue;
      rect.x += dx;
      rect.y += dy;
    }
  };

  const frames: Record<string, LayoutRect> = {};
  const recompute = () => {
    for (const groupId of groupIds) {
      const frame = computeFrameFromMembers(
        groups.get(groupId)?.memberIds ?? [],
        positions,
      );
      if (frame) frames[groupId] = frame;
    }
  };

  for (let round = 0; round < 3; round++) {
    recompute();
    for (let iter = 0; iter < 30; iter++) {
      let moved = false;
      for (let i = 0; i < groupIds.length; i++) {
        const idA = groupIds[i];
        const a = idA ? frames[idA] : undefined;
        if (!idA || !a) continue;
        for (let j = i + 1; j < groupIds.length; j++) {
          const idB = groupIds[j];
          const b = idB ? frames[idB] : undefined;
          if (!idB || !b) continue;
          const sep = separatePair(a, b, GROUP_GAP / 2, j - i);
          if (!sep) continue;
          moved = true;
          translateGroup(idA, -sep.dx / 2, -sep.dy / 2);
          translateGroup(idB, sep.dx / 2, sep.dy / 2);
          a.x -= sep.dx / 2;
          a.y -= sep.dy / 2;
          b.x += sep.dx / 2;
          b.y += sep.dy / 2;
        }
      }
      if (!moved) break;
    }

    for (const id of ungroupedIds) {
      const rect = positions[id];
      if (!rect) continue;
      for (const groupId of groupIds) {
        const frame = frames[groupId];
        if (frame) pushRectOutsideFrame(rect, frame);
      }
    }
    if (ungroupedIds.length > 1) {
      resolveRectCollisions(ungroupedIds, positions, NODE_GAP, 20);
    }
  }

  recompute();
  return frames;
}

export function placeDependencyGraph(
  graph: PreparedGraph,
  mode: LayoutMode,
  groupByNodeId: ReadonlyMap<string, string>,
  groups: ReadonlyMap<string, GroupMeta>,
  focus?: string,
): {
  positions: Record<string, LayoutRect>;
  groupFrames: Record<string, LayoutRect>;
} {
  const positions =
    mode === "radial"
      ? placeRadialGraph(graph, focus)
      : mode === "cluster"
        ? placeClusterGraph(graph, groupByNodeId, focus)
        : placeLayeredGraph(graph, groupByNodeId);

  const groupFrames = layoutDependencyGroupFrames(
    graph.nodes,
    groups,
    groupByNodeId,
    positions,
  );
  return { positions, groupFrames };
}
