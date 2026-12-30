import {
  type ProductColorDrawing,
  type ProductColorFact,
  productColorDrawing,
} from "@cubby/schemas/color";
import { cn } from "cn";
import type { CSSProperties, ReactNode } from "react";

type SwatchSize = "sm" | "md" | "lg";

/** Fixed rainbow palette, clockwise from 12 o'clock. */
const RAINBOW_HEXES = [
  "#D8453E",
  "#E98A35",
  "#EBC53C",
  "#58A65C",
  "#4583C4",
  "#8759B0",
] as const;

const round = (value: number) => Math.round(value * 100) / 100;

/** Scale-independent 6-wedge rainbow fan in a 24x24 viewBox (1deg overlap avoids seams). */
const RAINBOW_WEDGES = RAINBOW_HEXES.map((hex, index) => {
  const start = index * 60 - 90;
  const end = start + 61;
  const mid = 12;
  const reach = 24;
  const point = (deg: number) => {
    const rad = (deg * Math.PI) / 180;
    return `${round(mid + reach * Math.cos(rad))} ${round(mid + reach * Math.sin(rad))}`;
  };
  return { hex, d: `M${mid} ${mid}L${point(start)}L${point(end)}z` };
});

/** Checkerboard shades for see-through swatches in light and dark themes. */
const CLEAR_LIGHT = "light-dark(#FFFFFF, #E9EBEE)";
const CLEAR_CHECK = "light-dark(#C9CDD3, #A9AEB6)";

/** Accent shades for leopard rosettes and alternating snake scales. */
const LEOPARD_CENTER = "#A8682F";
const SNAKE_MID = "#8D6238";

const SWATCH_PX: Record<SwatchSize, number> = { sm: 12, md: 22, lg: 40 };

const LEOPARD_SPOTS: Record<
  SwatchSize,
  {
    readonly r: number;
    readonly points: readonly (readonly [number, number])[];
  }
> = {
  sm: {
    r: 1.9,
    points: [
      [3.5, 4],
      [8.5, 8],
    ],
  },
  md: {
    r: 2.6,
    points: [
      [5, 5],
      [15, 4],
      [10, 12],
      [19, 13],
      [4, 18],
      [14, 20],
    ],
  },
  lg: {
    r: 3.6,
    points: [
      [7, 7],
      [20, 6],
      [33, 9],
      [13, 18],
      [27, 20],
      [37, 24],
      [5, 29],
      [18, 32],
      [31, 35],
    ],
  },
};

function buildClearPath(size: SwatchSize): string {
  const s = SWATCH_PX[size];
  const n = size === "sm" ? 3 : 4;
  const w = s / n;
  const parts: string[] = [];
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      if ((x + y) % 2) {
        parts.push(
          `M${round(x * w)} ${round(y * w)}h${round(w)}v${round(w)}h${round(-w)}z`,
        );
      }
    }
  }
  return parts.join("");
}

function buildDotsPath(size: SwatchSize): string {
  const s = SWATCH_PX[size];
  const n = size === "sm" ? 2 : size === "md" ? 3 : 4;
  const w = s / n;
  const r = w * 0.25;
  const rr = round(r);
  const r2 = round(r * 2);
  const parts: string[] = [];
  for (let y = 0; y < n; y += 1) {
    const cy = round((y + 0.5) * w);
    for (let x = 0; x <= n; x += 1) {
      const cx = (x + (y % 2 ? 0 : 0.5)) * w;
      if (cx + r <= 0 || cx - r >= s) continue;
      parts.push(
        `M${round(cx - r)} ${cy}a${rr} ${rr} 0 1 0 ${r2} 0a${rr} ${rr} 0 1 0 ${-r2} 0`,
      );
    }
  }
  return parts.join("");
}

function buildSnakePaths(size: SwatchSize): {
  readonly main: string;
  readonly mid: string;
} {
  const s = SWATCH_PX[size];
  const n = size === "sm" ? 2 : size === "md" ? 3 : 4;
  const w = s / n;
  const d = w * 0.4;
  const main: string[] = [];
  const mid: string[] = [];
  for (let y = 0; y <= n * 2; y += 1) {
    const cy = (y * w) / 2;
    for (let x = 0; x <= n; x += 1) {
      const cx = (x + (y % 2 ? 0.5 : 0)) * w;
      if (cx + d <= 0 || cx - d >= s || cy + d <= 0 || cy - d >= s) continue;
      const diamond = `M${round(cx)} ${round(cy - d)}L${round(cx + d)} ${round(cy)}L${round(cx)} ${round(cy + d)}L${round(cx - d)} ${round(cy)}z`;
      if ((x + y) % 2) main.push(diamond);
      else mid.push(diamond);
    }
  }
  return { main: main.join(""), mid: mid.join("") };
}

const CLEAR_PATHS: Record<SwatchSize, string> = {
  sm: buildClearPath("sm"),
  md: buildClearPath("md"),
  lg: buildClearPath("lg"),
};

const DOTS_PATHS: Record<SwatchSize, string> = {
  sm: buildDotsPath("sm"),
  md: buildDotsPath("md"),
  lg: buildDotsPath("lg"),
};

const SNAKE_PATHS: Record<
  SwatchSize,
  { readonly main: string; readonly mid: string }
> = {
  sm: buildSnakePaths("sm"),
  md: buildSnakePaths("md"),
  lg: buildSnakePaths("lg"),
};

/**
 * Returns `drawing` only when its kind is known and its hex list is valid for
 * that kind; anything unrecognized or malformed returns null so callers fall
 * back to `pattern` and `hexes`.
 */
export function validColorDrawing(
  drawing: ProductColorFact["drawing"],
): ProductColorDrawing | null {
  if (!drawing) return null;
  const parsed = productColorDrawing.safeParse(drawing);
  if (!parsed.success) return null;
  const valid = parsed.data;
  if (valid.kind === "clear" || valid.kind === "rainbow") return valid;
  return valid.hexes.length >= 2 ? valid : null;
}

function segmentsBackground(hexes: readonly string[]): string {
  const stops = hexes.map(
    (hex, index) =>
      `${hex} ${round((index * 100) / hexes.length)}% ${round(((index + 1) * 100) / hexes.length)}%`,
  );
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

function stripeBackground(a: string, b: string, size: SwatchSize): string {
  const n = size === "sm" ? 4 : size === "md" ? 6 : 8;
  const band = round(55 / n);
  const period = round(100 / n);
  return `repeating-linear-gradient(135deg, ${b} 0 ${band}%, ${a} ${band}% ${period}%)`;
}

function plaidStyle(a: string, b: string, size: SwatchSize): CSSProperties {
  const n = size === "sm" ? 3 : size === "md" ? 4 : 6;
  const tint = `${b}8C`;
  const stops: string[] = [];
  for (let i = 1; i < n; i += 2) {
    const start = round((i * 100) / n);
    const end = round(((i + 0.7) * 100) / n);
    stops.push(
      `transparent ${start}%`,
      `${tint} ${start}%`,
      `${tint} ${end}%`,
      `transparent ${end}%`,
    );
  }
  const list = stops.join(", ");
  return {
    backgroundColor: a,
    backgroundImage: `linear-gradient(90deg, ${list}), linear-gradient(180deg, ${list})`,
  };
}

function drawSwatch(
  drawing: ProductColorDrawing,
  size: SwatchSize,
): { style?: CSSProperties; graphic?: ReactNode } {
  const s = SWATCH_PX[size];
  const [a, b] = drawing.hexes;
  switch (drawing.kind) {
    case "rainbow":
      return {
        graphic: (
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="block size-full"
          >
            {RAINBOW_WEDGES.map(({ hex, d }) => (
              <path key={hex} d={d} fill={hex} />
            ))}
          </svg>
        ),
      };
    case "segments":
      return { style: { background: segmentsBackground(drawing.hexes) } };
    case "stripe":
      return { style: { background: stripeBackground(a!, b!, size) } };
    case "plaid":
      return { style: plaidStyle(a!, b!, size) };
    case "clear":
      return {
        graphic: (
          <svg
            aria-hidden="true"
            viewBox={`0 0 ${s} ${s}`}
            className="block size-full"
          >
            <rect width={s} height={s} fill={CLEAR_LIGHT} />
            <path d={CLEAR_PATHS[size]} fill={CLEAR_CHECK} />
          </svg>
        ),
      };
    case "dots":
      return {
        style: { backgroundColor: a },
        graphic: (
          <svg
            aria-hidden="true"
            viewBox={`0 0 ${s} ${s}`}
            className="block size-full"
          >
            <path d={DOTS_PATHS[size]} fill={b} />
          </svg>
        ),
      };
    case "leopard": {
      const { r, points } = LEOPARD_SPOTS[size];
      const strokeWidth = round(r * 0.75);
      const dash = `${round(r * 1.9)} ${round(r * 0.7)}`;
      return {
        style: { backgroundColor: a },
        graphic: (
          <svg
            aria-hidden="true"
            viewBox={`0 0 ${s} ${s}`}
            className="block size-full"
          >
            {points.map(([x, y], index) => (
              <circle
                key={`${x}-${y}`}
                cx={x}
                cy={y}
                r={r}
                fill={LEOPARD_CENTER}
                stroke={b}
                strokeWidth={strokeWidth}
                strokeDasharray={dash}
                transform={`rotate(${index * 53} ${x} ${y})`}
              />
            ))}
          </svg>
        ),
      };
    }
    case "snake": {
      const paths = SNAKE_PATHS[size];
      return {
        style: { backgroundColor: a },
        graphic: (
          <svg
            aria-hidden="true"
            viewBox={`0 0 ${s} ${s}`}
            className="block size-full"
          >
            <path d={paths.mid} fill={SNAKE_MID} />
            <path d={paths.main} fill={b} />
          </svg>
        ),
      };
    }
  }
}

const SIZE_CLASSES: Record<SwatchSize, string> = {
  sm: "size-3 rounded-full",
  md: "size-5.5 rounded-[5px]",
  lg: "size-10 rounded-md",
};

/**
 * The shades of one color, already resolved by the server. Decorative: the
 * color's name always sits beside it. `many` colors draw nothing without a
 * drawing.
 */
export function ColorSwatch({
  color,
  size = "md",
  className,
}: {
  color: Pick<ProductColorFact, "pattern" | "hexes" | "drawing">;
  size?: SwatchSize;
  className?: string;
}) {
  const drawing = validColorDrawing(color.drawing);
  if (drawing) {
    const { style, graphic } = drawSwatch(drawing, size);
    return (
      <span
        aria-hidden="true"
        className={cn(
          // Dark needs the stronger edge, or a near-black shade melts into the page.
          "inline-block shrink-0 overflow-hidden border border-[light-dark(var(--hairline-strong),var(--input-border))]",
          SIZE_CLASSES[size],
          className,
        )}
        style={style}
      >
        {graphic}
      </span>
    );
  }
  if (color.pattern === "many") return null;
  const [first, second] = color.hexes;
  return (
    <span
      aria-hidden="true"
      className={cn(
        // Dark needs the stronger edge, or a near-black shade melts into the page.
        "inline-block shrink-0 border border-[light-dark(var(--hairline-strong),var(--input-border))]",
        SIZE_CLASSES[size],
        !first && "border-dashed border-input-border",
        className,
      )}
      style={{
        background:
          first && second
            ? `linear-gradient(90deg, ${first} 50%, ${second} 50%)`
            : first,
      }}
    />
  );
}

/** Swatch and the color's own name, as tables and records show it. */
export function ColorLabel({
  color,
  size,
}: {
  color: Pick<
    ProductColorFact,
    "pattern" | "hexes" | "drawing" | "name" | "families"
  >;
  size?: "sm" | "md";
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2 align-middle">
      <ColorSwatch color={color} size={size} />
      <span className="min-w-0">{color.name ?? color.families.join(", ")}</span>
    </span>
  );
}
