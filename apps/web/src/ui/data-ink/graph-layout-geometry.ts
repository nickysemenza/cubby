/**
 * Rectangle and layer math shared by the two graph layout engines: the
 * dependency graph (`dependency-graph-layout.ts`) and the entity graph map
 * (`entity/relationships/graph-map-layout.ts`). Pure and dependency-free: the
 * graph-map layout runs inside a Web Worker.
 */

export interface LayoutRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Space a group frame keeps around its members (the header sits on top). */
export interface FramePadding {
  top: number;
  side: number;
  bottom: number;
}

const NO_LOCKS: ReadonlySet<string> = new Set();

/** Seeds successive cluster members on a sunflower spiral around a centroid. */
export const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export function rectsOverlap(
  a: LayoutRect,
  b: LayoutRect,
  gap: number,
): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

/**
 * The shift along the axis of least overlap that separates `b` from `a` by
 * `2 * halfGap`, or undefined when they are already apart or both locked.
 * `tieDir` breaks coincident centres deterministically.
 */
export function separatePair(
  a: LayoutRect,
  b: LayoutRect,
  halfGap: number,
  tieDir: number,
  aLocked = false,
  bLocked = false,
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

/**
 * Deterministic AABB overlap resolution in place. Unlocked pairs split the
 * shift; a locked rectangle never moves, so its partner takes all of it.
 */
export function resolveRectCollisions(
  ids: readonly string[],
  positions: Record<string, LayoutRect>,
  gap: number,
  maxIterations: number,
  locked: ReadonlySet<string> = NO_LOCKS,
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
        const sep = separatePair(a, b, halfGap, j - i, aLocked, bLocked);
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

/** The padded frame around a group's placed members, if any are placed. */
export function frameAroundMembers(
  memberIds: readonly string[],
  positions: Record<string, LayoutRect>,
  padding: FramePadding,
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
    x: minX - padding.side,
    y: minY - padding.top,
    width: maxX - minX + padding.side * 2,
    height: maxY - minY + padding.top + padding.bottom,
  };
}

/** Moves `rect` out of `frame` along the shortest exit, keeping `gap`. */
export function pushRectOutOfFrame(
  rect: LayoutRect,
  frame: LayoutRect,
  gap: number,
): void {
  if (!rectsOverlap(rect, frame, gap)) return;
  const left = rect.x + rect.width + gap - frame.x;
  const right = frame.x + frame.width + gap - rect.x;
  const top = rect.y + rect.height + gap - frame.y;
  const bottom = frame.y + frame.height + gap - rect.y;
  const minShift = Math.min(left, right, top, bottom);
  if (minShift === left) rect.x -= left;
  else if (minShift === right) rect.x += right;
  else if (minShift === top) rect.y -= top;
  else rect.y += bottom;
}

/**
 * Pairwise separation of group frames. `translateGroup` moves a group's member
 * rectangles; the frames are shifted here to match. Locked groups and locked
 * obstacles stay put.
 */
export function separateGroupFrames({
  groupIds,
  frames,
  halfGap,
  maxIterations,
  translateGroup,
  groupLocked = NO_LOCKS,
  lockedObstacles = [],
}: {
  groupIds: readonly string[];
  frames: Record<string, LayoutRect>;
  halfGap: number;
  maxIterations: number;
  translateGroup: (groupId: string, dx: number, dy: number) => void;
  groupLocked?: ReadonlySet<string>;
  lockedObstacles?: readonly LayoutRect[];
}): void {
  for (let iter = 0; iter < maxIterations; iter++) {
    let moved = false;
    for (let i = 0; i < groupIds.length; i++) {
      const idA = groupIds[i];
      const a = idA ? frames[idA] : undefined;
      if (!idA || !a) continue;

      if (!groupLocked.has(idA)) {
        for (let k = 0; k < lockedObstacles.length; k++) {
          const obstacle = lockedObstacles[k];
          if (!obstacle) continue;
          const sep = separatePair(obstacle, a, halfGap, i + k + 1, true);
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
        const sep = separatePair(a, b, halfGap, j - i, aLocked, bLocked);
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
 * Undirected neighbours from `pairs`, in insertion order; self-pairs and pairs
 * naming an unknown id are skipped.
 */
export function buildUndirectedAdjacency(
  ids: Iterable<string>,
  pairs: Iterable<readonly [string, string]>,
): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  for (const id of ids) adjacency.set(id, new Set());
  for (const [a, b] of pairs) {
    if (a === b || !adjacency.has(a) || !adjacency.has(b)) continue;
    adjacency.get(a)?.add(b);
    adjacency.get(b)?.add(a);
  }
  return adjacency;
}

/**
 * Three forward/backward barycenter passes over ranked layers to reduce edge
 * crossings; sorts each layer in place, falling back to `tieBreak`.
 */
export function minimizeLayerCrossings(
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

/** The seed centre of the `slot`th member of a cluster around `centroid`. */
export function clusterSeedPoint(
  centroid: { x: number; y: number },
  slot: number,
  cardWidth: number,
  cardHeight: number,
): { x: number; y: number } {
  const ring = 1 + Math.floor(slot / 6);
  const angle = -Math.PI / 2 + slot * GOLDEN_ANGLE;
  return {
    x: centroid.x + Math.cos(angle) * ring * (cardWidth * 0.65),
    y: centroid.y + Math.sin(angle) * ring * (cardHeight * 0.85),
  };
}
