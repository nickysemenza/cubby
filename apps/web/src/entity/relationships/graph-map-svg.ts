import { Position } from "@xyflow/react";

import { parallelEdgeGeometry } from "~/ui/data-ink/graph-flow-primitives";

import type { GraphCanvasFlowNode } from "./flow/graph-node-cards";
import type { GraphFlowEdge } from "./flow/graph-relationship-edge";

function svgElement(
  name: string,
  attributes: Record<string, string | number>,
  text?: string,
) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) {
    element.setAttribute(key, String(value));
  }
  if (text !== undefined) element.textContent = text;
  return element;
}

function attachment(node: GraphCanvasFlowNode, handle?: string | null) {
  const { x, y } = node.position;
  const width = node.width ?? 0;
  const height = node.height ?? 0;
  switch (handle?.split("-").at(-1)) {
    case Position.Top:
      return { x: x + width / 2, y, side: Position.Top };
    case Position.Bottom:
      return { x: x + width / 2, y: y + height, side: Position.Bottom };
    case Position.Left:
      return { x, y: y + height / 2, side: Position.Left };
    default:
      return { x: x + width, y: y + height / 2, side: Position.Right };
  }
}

/** Export the laid-out map in full, including nodes outside the live viewport. */
export function graphMapSvg(
  nodes: readonly GraphCanvasFlowNode[],
  edges: readonly GraphFlowEdge[],
): string {
  if (!nodes.length) throw new Error("Wait for the graph layout to finish");

  const margin = 48;
  const left = Math.min(...nodes.map((node) => node.position.x)) - margin;
  const top = Math.min(...nodes.map((node) => node.position.y)) - margin;
  const right =
    Math.max(...nodes.map((node) => node.position.x + (node.width ?? 0))) +
    margin;
  const bottom =
    Math.max(...nodes.map((node) => node.position.y + (node.height ?? 0))) +
    margin;
  const svg = svgElement("svg", {
    viewBox: [left, top, right - left, bottom - top].join(" "),
    width: right - left,
    height: bottom - top,
    role: "img",
    "aria-label": "Relationship graph",
    "font-family": "system-ui, sans-serif",
  });
  svg.append(
    svgElement("rect", {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
      fill: "#fff",
    }),
  );

  const marker = svgElement("marker", {
    id: "graph-arrow",
    viewBox: "0 0 10 10",
    refX: 9,
    refY: 5,
    markerWidth: 6,
    markerHeight: 6,
    orient: "auto",
  });
  marker.append(
    svgElement("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: "#64748b" }),
  );
  const defs = svgElement("defs", {});
  defs.append(marker);
  svg.append(defs);

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const labels = svgElement("g", {});
  const cards = svgElement("g", {});
  for (const node of nodes) {
    const { x, y } = node.position;
    const width = node.width ?? 0;
    const height = node.height ?? 0;
    const label =
      node.type === "record"
        ? node.data.record.label
        : node.type === "branch"
          ? node.data.branch.label
          : node.data.label;
    const parent = node.type === "group" ? svg : cards;
    const frame = svgElement("svg", { x, y, width, height });
    frame.append(
      svgElement("title", {}, label),
      svgElement("rect", {
        x: 1,
        y: 1,
        width: Math.max(0, width - 2),
        height: Math.max(0, height - 2),
        rx: 10,
        fill: node.type === "record" ? "#fff" : "#f1f5f9",
        stroke: node.selected ? "#4f46e5" : "#94a3b8",
      }),
      svgElement(
        "text",
        { x: 12, y: 23, fill: "#0f172a", "font-size": 13 },
        label,
      ),
    );
    parent.append(frame);
  }

  for (const edge of edges) {
    const source = nodeById.get(edge.source);
    const target = nodeById.get(edge.target);
    if (!source || !target) continue;
    const from = attachment(source, edge.sourceHandle);
    const to = attachment(target, edge.targetHandle);
    const { edgePath, labelX, labelY } = parallelEdgeGeometry({
      sourceX: from.x,
      sourceY: from.y,
      targetX: to.x,
      targetY: to.y,
      sourcePosition: from.side,
      targetPosition: to.side,
      parallelIndex: edge.data?.parallelIndex ?? 0,
      parallelCount: edge.data?.parallelCount ?? 1,
      offsetPx: 28,
    });
    const stem = edge.data?.isStem;
    svg.append(
      svgElement("path", {
        d: edgePath,
        fill: "none",
        stroke: edge.data?.pathStep ? "#4f46e5" : "#64748b",
        "stroke-width": 1.5,
        ...(stem ? {} : { "marker-end": "url(#graph-arrow)" }),
      }),
    );
    if (!stem && edge.data?.label) {
      labels.append(
        svgElement(
          "text",
          {
            x: labelX,
            y: labelY - 4,
            "text-anchor": "middle",
            "font-size": 11,
            fill: "#334155",
            stroke: "#fff",
            "stroke-width": 3,
            "paint-order": "stroke",
          },
          edge.data.label,
        ),
      );
    }
  }
  svg.append(labels, cards);
  return new XMLSerializer().serializeToString(svg);
}
