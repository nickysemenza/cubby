import { cn } from "cn";
import type { EChartsCoreOption } from "echarts/core";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { orchardBaseOption, useChartTokens } from "~/lib/chart-theme";
import { formatPercent } from "~/lib/number-format";
import { patternFill } from "~/ui/data-ink/chart-card";
import { Button } from "~/ui/primitives/button";

import { EChart, type EChartClickEvent } from "./echarts";
import {
  branchColors,
  drawnChildren,
  drawnDepth,
  negativeNodes,
  type RollupNode,
  rollupTrail,
  type Slice,
  slicesOf,
} from "./rollup-tree";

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

/** The focused node's branches as rows: the legend, and the way in by keyboard. */
function BranchList({
  focus,
  fills,
  onPick,
  canPick,
  formatValue,
  ownLabel,
}: {
  focus: RollupNode;
  fills: ReadonlyMap<string, string | null>;
  onPick: (node: RollupNode) => void;
  canPick: (node: RollupNode) => boolean;
  formatValue: (value: number) => string;
  ownLabel: string;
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
      className="divide-y divide-hairline-soft self-start border-t border-border text-sm"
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

/** What the pointer is on: its path, its value and its share of the chart. */
function Readout({
  trail,
  focus,
  formatValue,
}: {
  trail: readonly RollupNode[];
  focus: RollupNode;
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

/** The hole and the outer edge, as shares of half the chart's width. */
const HOLE = 0.18;
const EDGE = 0.98;
const LABEL_SIZE = 12;

/** A fill for a shade nobody knows; the sunburst ignores ECharts decals. */
function hatch(ground: string, line: string) {
  const image = document.createElement("canvas");
  image.width = image.height = 7;
  const context = image.getContext("2d");
  if (!context) return ground;
  context.fillStyle = ground;
  context.fillRect(0, 0, 7, 7);
  context.strokeStyle = line;
  context.beginPath();
  // The corner strokes finish the line where the next tile begins.
  for (const shift of [-7, 0, 7]) {
    context.moveTo(shift - 1, 8);
    context.lineTo(shift + 8, -1);
  }
  context.stroke();
  return { image, repeat: "repeat" };
}

const idOf = (event: EChartClickEvent | null): string | undefined => {
  const data: unknown = event?.data;
  return data && typeof data === "object" && "id" in data
    ? String(data.id)
    : undefined;
};

/**
 * A tree as a sunburst: the focused node in the middle and one ring per level
 * outward. Picking a branch zooms into it, picking an end slice opens it, and
 * the middle goes back up. The list beside or below it holds the same branches
 * for a small screen, a keyboard or a screen reader.
 */
export function SunburstChart({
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
  root: RollupNode;
  focusId: string | undefined;
  /** Zoom to a node; undefined returns to the whole tree. */
  onFocus: (id: string | undefined) => void;
  /** Open an end node. Only called for a linked node. */
  onOpen: (node: RollupNode) => void;
  formatValue: (value: number) => string;
  /** A link to the record the chart is zoomed into. */
  focusLink?: (node: RollupNode) => ReactNode;
  /** Names what a node holds itself, outside its children. */
  ownLabel?: string;
  equal?: boolean;
  /** Two unlabeled rings with the list beside them, for a card. */
  compact?: boolean;
}) {
  const tokens = useChartTokens();
  const [ref, width] = useWidth();
  const [pointed, setPointed] = useState<string>();
  const trail = useMemo(() => rollupTrail(root, focusId), [root, focusId]);
  const focus = trail.at(-1) ?? root;
  const parent = trail.at(-2);
  const fills = useMemo(
    () =>
      new Map(
        [...branchColors(root)].map(([id, color]) => [
          id,
          color && tokens.resolveColor(color),
        ]),
      ),
    [root, tokens],
  );
  const option = useMemo((): EChartsCoreOption => {
    // A third ring on a phone would leave no room for names.
    const maxRings = compact || width < 480 ? 2 : 3;
    const slices = slicesOf(focus, { equal, maxRings });
    const own = focus.own > 0 && slices.length ? (equal ? 1 : focus.own) : 0;
    const whole = slices.reduce((sum, { value }) => sum + value, own);
    const rings = Math.max(1, Math.min(maxRings, drawnDepth(focus)));
    const radius = width / 2;
    const thickness = (radius * (EDGE - HOLE)) / rings;
    const room = thickness - 12;
    const unknown = hatch(tokens.card, tokens.resolveColor("var(--chart-gap)"));
    const shades = (root.children ?? []).some(
      ({ shade }) => shade !== undefined,
    );
    const toData = ({ node, value, children }: Slice): object => {
      const fill = fills.get(node.id);
      // An outline would hide a slice only a few pixels wide.
      const thin = (value / whole) * 2 * Math.PI * radius < 3;
      return {
        id: node.id,
        name: node.name,
        value,
        itemStyle: {
          color: fill ?? unknown,
          ...(thin && { borderWidth: 0.2 }),
        },
        label: {
          color: fill ? inkOn(fill) : tokens.foreground,
          // The list has every name, so one cut past half only adds noise.
          ...(node.name.length * LABEL_SIZE * 0.5 > 1.8 * room && {
            show: false,
          }),
        },
        children: children.map(toData),
      };
    };
    return {
      ...orchardBaseOption(tokens),
      tooltip: { show: false },
      series: [
        {
          type: "sunburst",
          radius: [`${HOLE * 100}%`, `${EDGE * 100}%`],
          nodeClick: false,
          // The slices arrive largest first, with the parent's own part last.
          sort: null,
          itemStyle: {
            borderColor: shades
              ? tokens.resolveColor("var(--hairline-strong)")
              : tokens.card,
            borderWidth: 1,
          },
          label: {
            show: !compact,
            rotate: "radial",
            fontFamily: tokens.fontSans,
            fontSize: LABEL_SIZE,
            overflow: "truncate",
            width: room,
          },
          levels: [
            {},
            ...Array.from({ length: rings }, (_, ring) => {
              const middle = radius * HOLE + (ring + 0.5) * thickness;
              // The angle at which one line of text fits across the slice.
              return {
                label: {
                  minAngle: ((LABEL_SIZE + 2) / middle) * (180 / Math.PI),
                },
              };
            }),
          ],
          emphasis: { focus: "relative" },
          blur: { itemStyle: { opacity: 0.35 }, label: { opacity: 0.35 } },
          data: [
            ...slices.map(toData),
            ...(own
              ? [
                  {
                    name: ownLabel,
                    value: own,
                    itemStyle: { color: tokens.resolveColor("var(--well)") },
                    label: { color: tokens.mutedForeground },
                  },
                ]
              : []),
          ],
        },
      ],
    };
  }, [compact, equal, fills, focus, ownLabel, root, tokens, width]);

  const canPick = (node: RollupNode) =>
    drawnChildren(node).length > 0 || node.linked;
  const goTo = (node: RollupNode | undefined) =>
    onFocus(!node || node === root ? undefined : node.id);
  const pick = (node: RollupNode) => {
    setPointed(undefined);
    if (drawnChildren(node).length > 0) goTo(node);
    else if (node.linked) onOpen(node);
  };
  const point = useCallback(
    (event: EChartClickEvent | null) => setPointed(idOf(event)),
    [],
  );
  const missing = negativeNodes(focus);

  return (
    <div className="@container min-w-0">
      <div
        className={cn(
          "grid gap-x-6 gap-y-3",
          compact
            ? "items-center @md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]"
            : "@4xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]",
        )}
      >
        <div className="grid min-w-0 gap-2">
          <div className="flex min-h-9 flex-wrap items-start justify-between gap-x-3 gap-y-2 text-sm">
            <div className="min-w-0 flex-1 basis-48">
              <Readout
                trail={pointed ? rollupTrail(focus, pointed) : [focus]}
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
          <div
            ref={ref}
            className={cn(
              "relative mx-auto aspect-square w-full",
              compact ? "max-w-60" : "max-w-170",
            )}
          >
            <EChart
              option={option}
              ariaLabel={`${focus.name} sunburst chart. The list after it has the same branches.`}
              interactive
              onMarkHover={point}
              onClick={(event) => {
                const id = idOf(event);
                const node = id ? rollupTrail(focus, id).at(-1) : undefined;
                if (node && node !== focus) pick(node);
              }}
            />
            {parent ? (
              // The same action as the labeled Back button, for a pointer.
              <button
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                onClick={() => goTo(parent)}
                className="absolute inset-[42%] grid place-items-center rounded-full text-muted-foreground hover:bg-fill-2"
              >
                ↑
              </button>
            ) : null}
          </div>
        </div>
        <BranchList
          focus={focus}
          fills={fills}
          onPick={pick}
          canPick={canPick}
          formatValue={formatValue}
          ownLabel={ownLabel}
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
