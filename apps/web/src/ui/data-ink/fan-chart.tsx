import { cn } from "cn";
import {
  memo,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatPercent } from "~/lib/number-format";
import { patternFill } from "~/ui/data-ink/chart-card";
import { Button } from "~/ui/primitives/button";

import {
  drawnChildren,
  fanColors,
  fanTrail,
  fitLabel,
  type FanNode,
  type FanWedge,
  layoutFan,
  type MeasureText,
  negativeNodes,
} from "./fan-chart-layout";

const WHITE = "rgb(255, 255, 255)";
const BLACK = "rgb(22, 22, 20)";

/** White or near-black, whichever reads better on a resolved `rgb()` fill. */
function inkOn(fill: string): string {
  const [red = 0, green = 0, blue = 0] = (fill.match(/[\d.]+/gu) ?? [])
    .map((part) => Number(part) / 255)
    .map((part) =>
      part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4,
    );
  const light = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  // Where white and near-black have the same contrast ratio.
  return light < 0.185 ? WHITE : BLACK;
}

let measureContext: CanvasRenderingContext2D | null | undefined;

function textMeasure(fontFamily: string): MeasureText {
  measureContext ??= document.createElement("canvas").getContext("2d");
  return (text, size) => {
    if (!measureContext) return text.length * size * 0.56;
    measureContext.font = `500 ${size}px ${fontFamily}`;
    return measureContext.measureText(text).width;
  };
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.floor(entry?.contentRect.width ?? 0)),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

const share = (value: number, whole: number) =>
  whole <= 0
    ? "0%"
    : value / whole < 0.01
      ? "<1%"
      : formatPercent(value / whole, { maximumFractionDigits: 1 });

/** The wedges, drawn once per layout: pointing at one never redraws the rest. */
const Wedges = memo(function Wedges({
  wedges,
  fills,
  hatch,
  outline,
}: {
  wedges: readonly FanWedge[];
  fills: ReadonlyMap<string, string | null>;
  hatch: string;
  outline: string;
}) {
  return wedges.map(({ node, path, thin, label }) => {
    const fill = fills.get(node.id);
    return (
      <g key={node.id}>
        <path
          data-node={node.id}
          d={path}
          fill={fill ?? `url(#${hatch})`}
          stroke={outline}
          strokeWidth={thin ? 0.2 : 1}
          className="cursor-pointer"
        />
        {label ? (
          <text
            transform={`translate(${label.x} ${label.y}) rotate(${label.rotate})`}
            textAnchor="middle"
            dominantBaseline="central"
            fontSize={label.size}
            fontWeight={500}
            fill={fill ? inkOn(fill) : "currentColor"}
            className="pointer-events-none select-none"
          >
            {label.lines.map((line, index) => (
              <tspan
                key={line}
                x={0}
                y={(index - (label.lines.length - 1) / 2) * label.size * 1.18}
              >
                {line}
              </tspan>
            ))}
          </text>
        ) : null}
      </g>
    );
  });
});

/** The focused node's branches as rows: the legend, and the way in by keyboard. */
function BranchList({
  focus,
  fills,
  onPick,
  canPick,
  formatValue,
  ownLabel,
  compact,
}: {
  focus: FanNode;
  fills: ReadonlyMap<string, string | null>;
  onPick: (node: FanNode) => void;
  canPick: (node: FanNode) => boolean;
  formatValue: (value: number) => string;
  ownLabel: string;
  compact: boolean;
}) {
  const row = (name: string, value: number, swatch: ReactNode) => (
    <>
      {swatch}
      <span className="min-w-0 flex-1 text-left wrap-anywhere">{name}</span>
      <span className="font-mono text-xs tabular-nums">
        {formatValue(value)}{" "}
        <span className="font-sans text-muted-foreground">
          ({share(value, focus.total)})
        </span>
      </span>
    </>
  );
  const line =
    "flex min-h-11 w-full min-w-0 items-center gap-2 py-1 sm:min-h-7";
  return (
    <ul
      aria-label={`${focus.name} by branch`}
      className={cn(
        "text-sm",
        compact
          ? "divide-y divide-hairline-soft border-t border-border"
          : "grid grid-cols-[repeat(auto-fill,minmax(min(100%,17rem),1fr))] gap-x-6",
      )}
    >
      {drawnChildren(focus).map((node) => {
        const fill = fills.get(node.id);
        const content = row(
          node.name,
          node.total,
          <span
            aria-hidden="true"
            className="size-2.5 shrink-0 rounded-[3px] ring-1 ring-hairline-strong"
            style={
              fill
                ? { backgroundColor: fill }
                : patternFill("var(--chart-gap)", "hatch")
            }
          />,
        );
        return (
          <li key={node.id} className="min-w-0">
            {canPick(node) ? (
              <button
                type="button"
                onClick={() => onPick(node)}
                className={cn(
                  line,
                  "rounded-xs transition-colors hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                )}
              >
                {content}
              </button>
            ) : (
              <div className={line}>{content}</div>
            )}
          </li>
        );
      })}
      {focus.own > 0 && focus.children?.length ? (
        <li className="min-w-0">
          <div className={line}>
            {row(
              ownLabel,
              focus.own,
              <span
                aria-hidden="true"
                className="size-2.5 shrink-0 rounded-[3px] bg-well ring-1 ring-hairline-strong"
              />,
            )}
          </div>
        </li>
      ) : null}
    </ul>
  );
}

/** What the pointer is on: its path, its value and its share of the fan. */
function Readout({
  trail,
  focus,
  formatValue,
}: {
  trail: readonly FanNode[];
  focus: FanNode;
  formatValue: (value: number) => string;
}) {
  const node = trail.at(-1) ?? focus;
  const names = trail.length > 1 ? trail.slice(1) : trail;
  return (
    <>
      <span className="block truncate font-medium text-foreground-strong">
        {names.map(({ name }) => name).join(" › ")}
      </span>
      <span className="block truncate text-xs text-muted-foreground">
        <span className="font-mono text-foreground tabular-nums">
          {formatValue(node.total)}
        </span>
        {node === focus
          ? null
          : ` · ${share(node.total, focus.total)} of ${focus.name}`}
        {node.children?.length && node.own > 0
          ? ` · ${formatValue(node.own)} directly here`
          : null}
      </span>
    </>
  );
}

/**
 * A tree as a half-circle fan: the focused node in the middle and one ring per
 * level outward. Picking a branch zooms into it, picking an end wedge opens it,
 * and the middle goes back up. The list beside or below it holds the same
 * branches for a small screen, a keyboard or a screen reader.
 */
export function FanChart({
  root,
  focusId,
  onFocus,
  onOpen,
  formatValue,
  focusLink,
  ownLabel = "Directly here",
  equal = false,
  compact = false,
}: {
  root: FanNode;
  focusId: string | undefined;
  /** Zoom to a node; undefined returns to the whole tree. */
  onFocus: (id: string | undefined) => void;
  /** Open an end node. Only called for a linked node. */
  onOpen: (node: FanNode) => void;
  formatValue: (value: number) => string;
  /** A link to the record the fan is zoomed into. */
  focusLink?: (node: FanNode) => ReactNode;
  /** Names what a node holds itself, outside its children. */
  ownLabel?: string;
  equal?: boolean;
  /** Two rings with the list beside them, for a card. */
  compact?: boolean;
}) {
  const tokens = useChartTokens();
  const hatch = useId();
  const [ref, width] = useWidth();
  const [pointed, setPointed] = useState<string>();
  const trail = useMemo(() => fanTrail(root, focusId), [root, focusId]);
  const focus = trail.at(-1) ?? root;
  const parent = trail.at(-2);
  const fills = useMemo(
    () =>
      new Map(
        [...fanColors(root)].map(([id, color]) => [
          id,
          color && tokens.resolveColor(color),
        ]),
      ),
    [root, tokens],
  );
  const measure = useMemo(
    () => (width > 0 ? textMeasure(tokens.fontSans) : null),
    [width, tokens.fontSans],
  );
  const layout = useMemo(
    () =>
      measure &&
      layoutFan({ focus, width, equal, maxRings: compact ? 2 : 3, measure }),
    [compact, equal, focus, measure, width],
  );
  const shades = useMemo(
    () => (root.children ?? []).some(({ shade }) => shade !== undefined),
    [root],
  );
  const outline = shades
    ? tokens.resolveColor("var(--hairline-strong)")
    : tokens.card;
  const pointedTrail = pointed ? fanTrail(focus, pointed) : [focus];
  // The pointed wedge with everything above and below it stays at full color.
  const lit = useMemo(() => {
    if (!pointed || !layout) return [];
    const path = fanTrail(focus, pointed);
    const related = new Set(path.map(({ id }) => id));
    const addBelow = (node: FanNode) => {
      related.add(node.id);
      node.children?.forEach(addBelow);
    };
    addBelow(path.at(-1) ?? focus);
    return layout.wedges.filter(({ node }) => related.has(node.id));
  }, [focus, layout, pointed]);

  const canPick = (node: FanNode) =>
    drawnChildren(node).length > 0 || node.linked;
  const goTo = (node: FanNode | undefined) =>
    onFocus(!node || node === root ? undefined : node.id);
  const pick = (node: FanNode) => {
    setPointed(undefined);
    if (drawnChildren(node).length > 0) goTo(node);
    else if (node.linked) onOpen(node);
  };
  const nodeAt = (target: EventTarget) =>
    target instanceof SVGElement ? target.dataset.node : undefined;
  const missing = negativeNodes(focus);
  const fitted =
    layout && measure
      ? fitLabel(focus.name, layout.hole * 1.8, 40, measure)
      : null;
  // The readout has the whole name, so a cut one adds nothing here.
  const title = fitted?.lines.some((line) => line.endsWith("…"))
    ? null
    : fitted;

  return (
    <div className="@container min-w-0">
      <div
        className={cn(
          "grid gap-3",
          compact &&
            "items-center @md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]",
        )}
      >
        <div className="grid min-w-0 gap-2">
          <div className="flex min-h-9 flex-wrap items-start justify-between gap-x-3 gap-y-2 text-sm">
            <div className="min-w-0 flex-1 basis-48">
              <Readout
                trail={pointedTrail}
                focus={focus}
                formatValue={formatValue}
              />
            </div>
            {parent ? (
              <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
                {focus.linked ? focusLink?.(focus) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="max-w-full"
                  onClick={() => goTo(parent)}
                >
                  <span className="truncate">← Back to {parent.name}</span>
                </Button>
              </div>
            ) : null}
          </div>
          <div ref={ref} className="min-w-0">
            {layout ? (
              // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- the branch list after it is the same action by keyboard.
              <svg
                role="img"
                aria-label={`${focus.name} fan chart. The list after it has the same branches.`}
                width={layout.width}
                height={layout.height}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
                className="block max-w-full text-foreground"
                onPointerOver={(event) => setPointed(nodeAt(event.target))}
                onPointerLeave={() => setPointed(undefined)}
                onClick={(event) => {
                  const id = nodeAt(event.target);
                  const node = id ? fanTrail(focus, id).at(-1) : undefined;
                  if (node) pick(node);
                }}
              >
                <defs>
                  <pattern
                    id={hatch}
                    width={6}
                    height={6}
                    patternUnits="userSpaceOnUse"
                    patternTransform="rotate(45)"
                  >
                    <rect width={6} height={6} fill={tokens.card} />
                    <path d="M0 0V6" stroke={tokens.border} strokeWidth={3} />
                  </pattern>
                </defs>
                {layout.tracks.map((track) => (
                  <path key={track} d={track} className="fill-well" />
                ))}
                <g
                  opacity={pointed ? 0.35 : 1}
                  className="transition-opacity duration-(--brand-motion-fast) motion-reduce:transition-none"
                >
                  <Wedges
                    wedges={layout.wedges}
                    fills={fills}
                    hatch={hatch}
                    outline={outline}
                  />
                </g>
                {/* A copy on top, so a press always starts and ends on the wedge below it. */}
                <g className="pointer-events-none">
                  <Wedges
                    wedges={lit}
                    fills={fills}
                    hatch={hatch}
                    outline={outline}
                  />
                </g>
                <g
                  onClick={parent ? () => goTo(parent) : undefined}
                  className={parent && "cursor-pointer"}
                >
                  <circle
                    cx={layout.center.x}
                    cy={layout.center.y}
                    r={Math.max(0, layout.hole - 3)}
                    className="fill-card stroke-border"
                  />
                  {title?.lines.map((line, index) => (
                    <text
                      key={line}
                      x={layout.center.x}
                      y={
                        layout.center.y +
                        (index - (title.lines.length - 1) / 2) * 15 -
                        (parent && !compact ? 8 : 0)
                      }
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={title.size}
                      fontWeight={600}
                      fill="currentColor"
                      className="pointer-events-none"
                    >
                      {line}
                    </text>
                  ))}
                  {parent && !compact ? (
                    <text
                      x={layout.center.x}
                      // Under the name's last line, or in the middle without one.
                      y={
                        layout.center.y +
                        (title ? 1.5 + title.lines.length * 7.5 : 0)
                      }
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={11}
                      className="pointer-events-none fill-muted-foreground"
                    >
                      ↑ Back
                    </text>
                  ) : null}
                </g>
              </svg>
            ) : (
              <div className="aspect-[1.7]" />
            )}
          </div>
        </div>
        <BranchList
          focus={focus}
          fills={fills}
          onPick={pick}
          canPick={canPick}
          formatValue={formatValue}
          ownLabel={ownLabel}
          compact={compact}
        />
      </div>
      {missing.length ? (
        <p className="pt-3 text-xs text-muted-foreground">
          Not drawn because credits outweigh spending:{" "}
          {missing
            .map(({ name, total }) => `${name} ${formatValue(total)}`)
            .join(", ")}
        </p>
      ) : null}
    </div>
  );
}
