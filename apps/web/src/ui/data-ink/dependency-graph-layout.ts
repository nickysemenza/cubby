import type { GraphNode, PreparedGraph } from "./dependency-graph-model";
import {
  buildUndirectedAdjacency,
  type FramePadding,
  frameAroundMembers,
  type LayoutRect,
  minimizeLayerCrossings,
  nextClusterSeed,
  pushRectOutOfFrame,
  resolveRectCollisions,
} from "./graph-layout-geometry";

export const CARD_WIDTH = 248;
export const CARD_HEIGHT = 136;
const LAYER_COL_GAP = 104;
const LAYER_ROW_GAP = 36;
const GRID_COL_GAP = 36;
const MAX_LAYER_ROWS = 6;
const MAX_GRID_COLS = 8;
const NODE_GAP = 40;
export const GROUP_PADDING: FramePadding = { top: 44, side: 20, bottom: 20 };
const GROUP_GAP = 40;

export type LayoutMode = "layered" | "radial" | "cluster";

export type { LayoutRect };

const KIND_ACCENT: Record<string, string> = {
  project: "var(--chart-4)",
  task: "var(--chart-3)",
  recipe: "var(--brand-domain-cook)",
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

function adjacencyOf(graph: PreparedGraph): Map<string, Set<string>> {
  return buildUndirectedAdjacency(
    graph.nodes.map((node) => node.id),
    graph.edges.map((edge) => [edge.source, edge.target] as const),
  );
}

interface PlacedBlock {
  positions: Record<string, LayoutRect>;
  width: number;
  height: number;
}

function placeSubgraphLayered(
  nodes: readonly GraphNode[],
  edges: readonly PreparedGraph["edges"][number][],
  levels: Readonly<Record<string, number>>,
  tieBreak: (a: string, b: string) => number,
): PlacedBlock {
  if (nodes.length === 0) return { positions: {}, width: 0, height: 0 };

  const nodeIds = new Set(nodes.map((node) => node.id));
  const internalEdges = edges.filter(
    (edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target),
  );
  const connectedIds = new Set<string>();
  for (const edge of internalEdges) {
    connectedIds.add(edge.source);
    connectedIds.add(edge.target);
  }

  const connectedNodes = nodes.filter((node) => connectedIds.has(node.id));
  const isolatedNodes = nodes.filter((node) => !connectedIds.has(node.id));
  const positions: Record<string, LayoutRect> = {};

  let maxConnectedRightX = 0;

  if (connectedNodes.length > 0) {
    const rawLevels = [
      ...new Set(connectedNodes.map((node) => levels[node.id] ?? 0)),
    ].sort((a, b) => a - b);
    const rankOfLevel = new Map(
      rawLevels.map((level, index) => [level, index]),
    );
    const rankById = new Map<string, number>();
    const layers: string[][] = Array.from(
      { length: rawLevels.length },
      () => [],
    );

    for (const node of connectedNodes) {
      const rank = rankOfLevel.get(levels[node.id] ?? 0) ?? 0;
      rankById.set(node.id, rank);
      layers[rank]?.push(node.id);
    }

    for (const layer of layers) layer.sort(tieBreak);

    const internalAdj = buildUndirectedAdjacency(
      connectedNodes.map((node) => node.id),
      internalEdges.map((edge) => [edge.source, edge.target] as const),
    );
    minimizeLayerCrossings(layers, rankById, internalAdj, tieBreak);

    let cursorX = 0;
    for (let r = 0; r < layers.length; r++) {
      const layer = layers[r];
      if (!layer || layer.length === 0) continue;

      const subCols = Math.max(1, Math.ceil(layer.length / MAX_LAYER_ROWS));
      const rowsPerCol = Math.ceil(layer.length / subCols);
      const colHeight =
        rowsPerCol * CARD_HEIGHT + Math.max(0, rowsPerCol - 1) * LAYER_ROW_GAP;
      const startY = -colHeight / 2;

      for (let i = 0; i < layer.length; i++) {
        const id = layer[i];
        if (!id) continue;
        const subCol = Math.floor(i / rowsPerCol);
        const subRow = i % rowsPerCol;
        const x = cursorX + subCol * (CARD_WIDTH + GRID_COL_GAP);
        const y = startY + subRow * (CARD_HEIGHT + LAYER_ROW_GAP);
        positions[id] = { x, y, width: CARD_WIDTH, height: CARD_HEIGHT };
        maxConnectedRightX = Math.max(maxConnectedRightX, x + CARD_WIDTH);
      }

      cursorX = maxConnectedRightX + LAYER_COL_GAP;
    }
  }

  // Pack zero-degree nodes into a balanced multi-column grid rather than a tall single sliver.
  if (isolatedNodes.length > 0) {
    const sortedIsolated = isolatedNodes
      .map((node) => node.id)
      .toSorted(tieBreak);
    const cols = Math.min(
      MAX_GRID_COLS,
      Math.max(
        sortedIsolated.length >= 2 ? 2 : 1,
        Math.ceil(Math.sqrt(sortedIsolated.length * 1.4)),
      ),
    );
    const rows = Math.ceil(sortedIsolated.length / cols);
    const gridHeight =
      rows * CARD_HEIGHT + Math.max(0, rows - 1) * LAYER_ROW_GAP;
    const originX =
      connectedNodes.length > 0 ? maxConnectedRightX + LAYER_COL_GAP : 0;
    const originY = -gridHeight / 2;

    for (let i = 0; i < sortedIsolated.length; i++) {
      const id = sortedIsolated[i];
      if (!id) continue;
      const col = i % cols;
      const row = Math.floor(i / cols);
      positions[id] = {
        x: originX + col * (CARD_WIDTH + GRID_COL_GAP),
        y: originY + row * (CARD_HEIGHT + LAYER_ROW_GAP),
        width: CARD_WIDTH,
        height: CARD_HEIGHT,
      };
    }
  }

  // Normalize block so its top-left corner starts at (0, 0).
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const rect of Object.values(positions)) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.width);
    maxY = Math.max(maxY, rect.y + rect.height);
  }
  if (Number.isFinite(minX) && Number.isFinite(minY)) {
    for (const rect of Object.values(positions)) {
      rect.x -= minX;
      rect.y -= minY;
    }
    return { positions, width: maxX - minX, height: maxY - minY };
  }
  return { positions, width: 0, height: 0 };
}

function placeLayeredGraph(
  graph: PreparedGraph,
  groupByNodeId: ReadonlyMap<string, string>,
  groups: ReadonlyMap<string, GroupMeta>,
): Record<string, LayoutRect> {
  if (graph.nodes.length === 0) return {};

  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]));
  const indexMap = new Map(graph.nodes.map((node, index) => [node.id, index]));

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

  if (groups.size === 0) {
    const block = placeSubgraphLayered(
      graph.nodes,
      graph.edges,
      graph.levels,
      tieBreak,
    );
    const offsetX = -block.width / 2;
    const offsetY = -block.height / 2;
    for (const rect of Object.values(block.positions)) {
      rect.x += offsetX;
      rect.y += offsetY;
    }
    return block.positions;
  }

  // Lay out each group independently so group frames stay compact and never
  // stretch across unrelated nodes or stack dozens of children in one column.
  const groupBlocks = [...groups.values()]
    .map((group) => {
      const members = group.memberIds
        .map((id) => nodeMap.get(id))
        .filter((node): node is GraphNode => node !== undefined);
      const block = placeSubgraphLayered(
        members,
        graph.edges,
        graph.levels,
        tieBreak,
      );
      return {
        group,
        block,
        frameWidth: block.width + GROUP_PADDING.side * 2,
        frameHeight: block.height + GROUP_PADDING.top + GROUP_PADDING.bottom,
      };
    })
    .filter((entry) => entry.block.width > 0)
    .toSorted(
      (a, b) =>
        b.frameHeight - a.frameHeight ||
        b.frameWidth - a.frameWidth ||
        a.group.label.localeCompare(b.group.label),
    );

  const totalArea = groupBlocks.reduce(
    (sum, entry) =>
      sum + (entry.frameWidth + GROUP_GAP) * (entry.frameHeight + GROUP_GAP),
    0,
  );
  const widestFrame = Math.max(
    0,
    ...groupBlocks.map((entry) => entry.frameWidth),
  );
  const targetRowWidth = Math.max(
    widestFrame,
    Math.ceil(Math.sqrt(totalArea * 1.35)),
  );

  const positions: Record<string, LayoutRect> = {};
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  let shelfRightX = 0;
  let shelfBottomY = 0;

  for (const entry of groupBlocks) {
    if (cursorX > 0 && cursorX + entry.frameWidth > targetRowWidth) {
      cursorX = 0;
      cursorY += rowHeight + GROUP_GAP;
      rowHeight = 0;
    }
    const contentX = cursorX + GROUP_PADDING.side;
    const contentY = cursorY + GROUP_PADDING.top;
    for (const [id, rect] of Object.entries(entry.block.positions)) {
      positions[id] = {
        x: contentX + rect.x,
        y: contentY + rect.y,
        width: rect.width,
        height: rect.height,
      };
    }
    shelfRightX = Math.max(shelfRightX, cursorX + entry.frameWidth);
    shelfBottomY = Math.max(shelfBottomY, cursorY + entry.frameHeight);
    cursorX += entry.frameWidth + GROUP_GAP;
    rowHeight = Math.max(rowHeight, entry.frameHeight);
  }

  const ungroupedNodes = graph.nodes.filter(
    (node) => !groupByNodeId.has(node.id),
  );
  if (ungroupedNodes.length > 0) {
    const ungrouped = placeSubgraphLayered(
      ungroupedNodes,
      graph.edges,
      graph.levels,
      tieBreak,
    );
    const offsetX = shelfRightX > 0 ? shelfRightX + GROUP_GAP * 2 : 0;
    const offsetY = Math.max(0, (shelfBottomY - ungrouped.height) / 2);
    for (const [id, rect] of Object.entries(ungrouped.positions)) {
      positions[id] = {
        x: offsetX + rect.x,
        y: offsetY + rect.y,
        width: rect.width,
        height: rect.height,
      };
    }
    shelfRightX = Math.max(shelfRightX, offsetX + ungrouped.width);
    shelfBottomY = Math.max(shelfBottomY, offsetY + ungrouped.height);
  }

  // Center the full layout around the origin.
  const shiftX = -shelfRightX / 2;
  const shiftY = -shelfBottomY / 2;
  for (const rect of Object.values(positions)) {
    rect.x += shiftX;
    rect.y += shiftY;
  }

  return positions;
}

function placeRadialGraph(
  graph: PreparedGraph,
  focus?: string,
): Record<string, LayoutRect> {
  if (graph.nodes.length === 0) return {};

  const adjacency = adjacencyOf(graph);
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
    48,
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
    const seed = nextClusterSeed(
      key,
      centroids,
      slotByCluster,
      CARD_WIDTH,
      CARD_HEIGHT,
    );
    cx[index] = seed.x;
    cy[index] = seed.y;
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
    48,
  );
  return positions;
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
      const frame = frameAroundMembers(
        groups.get(groupId)?.memberIds ?? [],
        positions,
        GROUP_PADDING,
      );
      if (frame) frames[groupId] = frame;
    }
  };

  for (let round = 0; round < 3; round++) {
    recompute();
    resolveRectCollisions(groupIds, frames, GROUP_GAP, 30, undefined, {
      onMove: translateGroup,
    });

    for (const id of ungroupedIds) {
      const rect = positions[id];
      if (!rect) continue;
      for (const groupId of groupIds) {
        const frame = frames[groupId];
        if (frame) pushRectOutOfFrame(rect, frame, GROUP_GAP);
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
        : placeLayeredGraph(graph, groupByNodeId, groups);

  const groupFrames = layoutDependencyGroupFrames(
    graph.nodes,
    groups,
    groupByNodeId,
    positions,
  );
  return { positions, groupFrames };
}
