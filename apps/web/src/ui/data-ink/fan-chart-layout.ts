import { CHART_PALETTE_VARS } from "~/lib/chart-theme";

/** One node of any tree whose values roll up from child to parent. */
export interface FanNode {
  id: string;
  name: string;
  /** The value held by this node alone. */
  own: number;
  /** The value held by this node and every descendant. */
  total: number;
  /** False for a group that names no record of its own. */
  linked: boolean;
  /**
   * The node's real color, such as a paint shade. Null draws a hatch for a
   * shade nobody knows; leave it out to take the hue of the top-level branch.
   */
  shade?: string | null;
  children?: FanNode[];
}

/** A wedge has no width for zero or less, so only these children are drawn. */
export const drawnChildren = (node: FanNode): FanNode[] =>
  (node.children ?? [])
    .filter((child) => child.total > 0)
    .toSorted((a, b) => b.total - a.total);

/** The highest nodes the fan leaves out because credits outweigh the rest. */
export function negativeNodes(node: FanNode): FanNode[] {
  return (node.children ?? []).flatMap((child) =>
    child.total < 0 ? [child] : negativeNodes(child),
  );
}

/** The nodes from the root to `id`, or the root alone when it is not there. */
export function fanTrail(root: FanNode, id: string | undefined): FanNode[] {
  const search = (node: FanNode): FanNode[] | null => {
    if (node.id === id) return [node];
    for (const child of node.children ?? []) {
      const found = search(child);
      if (found) return [node, ...found];
    }
    return null;
  };
  return (id && search(root)) || [root];
}

const TINTS = [100, 78, 58, 44] as const;

/**
 * Each branch below the first fork takes its own hue, paler at every level, so
 * a wedge keeps its color while the fan zooms. Null marks an unknown shade.
 */
export function fanColors(root: FanNode): Map<string, string | null> {
  let fork = root;
  while (fork.children?.length === 1 && fork.children[0])
    fork = fork.children[0];
  const colors = new Map<string, string | null>();
  const paint = (node: FanNode, hue: string, depth: number) => {
    const tint = TINTS[Math.min(depth, TINTS.length - 1)];
    colors.set(
      node.id,
      node.shade === undefined
        ? `color-mix(in oklab, ${hue} ${tint}%, var(--card))`
        : node.shade,
    );
    for (const child of node.children ?? []) paint(child, hue, depth + 1);
  };
  paint(root, "var(--chart-neutral)", 0);
  drawnChildren(fork).forEach((branch, index) =>
    paint(
      branch,
      CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length] ??
        CHART_PALETTE_VARS[0],
      0,
    ),
  );
  return colors;
}

interface FanLabel {
  lines: string[];
  size: number;
  x: number;
  y: number;
  rotate: number;
}

export interface FanWedge {
  node: FanNode;
  path: string;
  /** Under a few pixels wide, where an outline would hide the fill. */
  thin: boolean;
  label: FanLabel | null;
}

interface FanLayout {
  width: number;
  height: number;
  center: { x: number; y: number };
  hole: number;
  /** The empty track behind each ring, so a short branch reads as short. */
  tracks: string[];
  wedges: FanWedge[];
}

export type MeasureText = (text: string, size: number) => number;

/** Degrees the fan dips below the horizontal on each side. */
const DIP = 10;
const START = -90 - DIP;
const END = 90 + DIP;
const HOLE = 0.17;
const LABEL_SIZES = [13, 12, 11] as const;
const LINE = 1.18;
const PAD = 10;

/** Two lines split at the space that leaves the shortest longer half. */
function splitLines(text: string, size: number, measure: MeasureText) {
  const words = text.split(" ");
  let best: { lines: string[]; width: number } | null = null;
  for (let index = 1; index < words.length; index++) {
    const lines = [
      words.slice(0, index).join(" "),
      words.slice(index).join(" "),
    ];
    const width = Math.max(...lines.map((line) => measure(line, size)));
    if (!best || width < best.width) best = { lines, width };
  }
  return best;
}

/** A shortened name, or null when less than half of it would be left. */
function shorten(text: string, room: number, measure: MeasureText) {
  const size = LABEL_SIZES[2];
  let kept = text;
  while (kept && measure(`${kept}…`, size) > room)
    kept = kept.slice(0, -1).trimEnd();
  return kept.length > text.length / 2 ? `${kept}…` : null;
}

/** The largest readable label for a box, never under the 11px floor. */
export function fitLabel(
  text: string,
  length: number,
  thickness: number,
  measure: MeasureText,
): Pick<FanLabel, "lines" | "size"> | null {
  const room = length - PAD;
  for (const size of LABEL_SIZES) {
    if (thickness < size + 2) continue;
    if (measure(text, size) <= room) return { lines: [text], size };
    if (thickness < 2 * size * LINE + 3) continue;
    const split = splitLines(text, size, measure);
    if (split && split.width <= room) return { lines: split.lines, size };
  }
  const size = LABEL_SIZES[2];
  if (thickness < size + 2) return null;
  const short = shorten(text, room, measure);
  return short ? { lines: [short], size } : null;
}

const radians = (degrees: number) => (degrees * Math.PI) / 180;

interface Ring {
  inner: number;
  outer: number;
}

/** Zero degrees points up, and angles grow clockwise. */
function pointAt(center: FanLayout["center"], radius: number, angle: number) {
  return {
    x: center.x + radius * Math.sin(radians(angle)),
    y: center.y - radius * Math.cos(radians(angle)),
  };
}

function ringPath(
  center: FanLayout["center"],
  { inner, outer }: Ring,
  start: number,
  end: number,
) {
  const large = end - start > 180 ? 1 : 0;
  const at = (radius: number, angle: number) => {
    const { x, y } = pointAt(center, radius, angle);
    return `${Math.round(x * 100) / 100} ${Math.round(y * 100) / 100}`;
  };
  return `M${at(outer, start)}A${outer} ${outer} 0 ${large} 1 ${at(outer, end)}L${at(inner, end)}A${inner} ${inner} 0 ${large} 0 ${at(inner, start)}Z`;
}

/** Along the ring when the wedge is wide, otherwise outward along its spoke. */
function wedgeLabel(
  name: string,
  center: FanLayout["center"],
  ring: Ring,
  start: number,
  end: number,
  measure: MeasureText,
): FanLabel | null {
  const thickness = ring.outer - ring.inner;
  const radius = (ring.inner + ring.outer) / 2;
  const middle = (start + end) / 2;
  const sweep = radians(end - start);
  const chord = 2 * radius * Math.sin(Math.min(Math.PI, sweep) / 2);
  const at = pointAt(center, radius, middle);
  if (chord > thickness * 1.15) {
    const along = fitLabel(name, chord * 0.86, thickness - 8, measure);
    if (along) {
      const rotate = Math.abs(middle) > 90 ? middle + 180 : middle;
      return { ...along, ...at, rotate };
    }
  }
  const narrow = sweep * (ring.inner + thickness * 0.2);
  const outward = fitLabel(name, thickness - 4, narrow, measure);
  return outward
    ? { ...outward, ...at, rotate: middle < 0 ? middle + 90 : middle - 90 }
    : null;
}

const leafCount = (node: FanNode): number => {
  const children = drawnChildren(node);
  return children.length
    ? children.reduce((sum, child) => sum + leafCount(child), 0)
    : 1;
};

const drawnDepth = (node: FanNode): number =>
  Math.max(0, ...drawnChildren(node).map((child) => 1 + drawnDepth(child)));

/**
 * The half-circle fan for one node: a ring per level below it, each child
 * inside its parent's angle. What a parent holds directly stays an empty gap.
 */
export function layoutFan({
  focus,
  width,
  equal,
  maxRings,
  measure,
}: {
  focus: FanNode;
  width: number;
  /** Give every end node the same width instead of sizing it by value. */
  equal: boolean;
  maxRings: number;
  measure: MeasureText;
}): FanLayout {
  const radius = width / 2 - 1;
  const center = { x: width / 2, y: radius + 1 };
  const height = Math.ceil(center.y + radius * Math.sin(radians(DIP)) + 1);
  const hole = radius * HOLE;
  const rings = Math.max(1, Math.min(maxRings, drawnDepth(focus)));
  const thickness = (radius - hole) / rings;
  const ringAt = (level: number): Ring => ({
    inner: hole + level * thickness,
    outer: hole + (level + 1) * thickness,
  });
  const weigh = (node: FanNode) => (equal ? leafCount(node) : node.total);
  const wedges: FanWedge[] = [];
  const place = (
    parent: FanNode,
    start: number,
    end: number,
    level: number,
  ) => {
    if (level >= rings) return;
    const children = drawnChildren(parent);
    const sum = children.reduce((total, child) => total + weigh(child), 0);
    // A credit beside them can leave the children worth more than their parent.
    const scale = (end - start) / Math.max(weigh(parent), sum);
    const ring = ringAt(level);
    let from = start;
    for (const node of children) {
      const to = from + weigh(node) * scale;
      wedges.push({
        node,
        path: ringPath(center, ring, from, to),
        thin: radians(to - from) * ring.outer < 3,
        label: wedgeLabel(node.name, center, ring, from, to, measure),
      });
      place(node, from, to, level + 1);
      from = to;
    }
  };
  place(focus, START, END, 0);
  return {
    width,
    height,
    center,
    hole,
    tracks: Array.from({ length: rings }, (_, level) =>
      ringPath(center, ringAt(level), START, END),
    ),
    wedges,
  };
}
