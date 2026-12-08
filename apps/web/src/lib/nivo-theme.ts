// Shared Sunroom Hybrid chart styling: warm semantic ink on the sheet surface,
// system sans for labels and tabular mono for figures, with a hairline grid.
// Kept dependency-free so lazy-loaded chart chunks (sunburst/treemap) don't
// pull in unrelated modules.
//
// NOTE: brand tokens are oklch/hex — never wrap them in hsl(var(...)); the
// result is an invalid color and nivo silently falls back to its defaults.
import { formatCompactCurrency } from "~/lib/number-format";

const figureText = {
  fill: "var(--muted-foreground)",
  fontSize: 10.5,
  fontFamily: "var(--font-mono)",
};

export const nivoChartTheme = {
  background: "transparent",
  text: {
    fill: "var(--foreground)",
    fontFamily: "var(--font-sans)",
    fontSize: 11,
  },
  axis: {
    domain: { line: { stroke: "var(--border)", strokeWidth: 1 } },
    ticks: {
      line: { stroke: "var(--border)", strokeWidth: 1 },
      text: figureText,
    },
    legend: {
      text: {
        fill: "var(--muted-foreground)",
        fontSize: 11,
        fontFamily: "var(--font-sans)",
      },
    },
  },
  grid: {
    line: { stroke: "var(--border)", strokeWidth: 1, strokeDasharray: "2 3" },
  },
  crosshair: {
    line: {
      stroke: "var(--muted-foreground)",
      strokeWidth: 1,
      strokeOpacity: 0.7,
    },
  },
  legends: {
    text: {
      fill: "var(--muted-foreground)",
      fontSize: 11,
      fontFamily: "var(--font-sans)",
    },
  },
  labels: {
    text: {
      fill: "var(--foreground)",
      fontSize: 10.5,
      fontFamily: "var(--font-mono)",
    },
  },
  tooltip: {
    container: {
      background: "var(--card)",
      color: "var(--foreground)",
      fontFamily: "var(--font-sans)",
      fontSize: 12,
    },
  },
};

/**
 * Nivo animates via react-spring, which interpolates colors by parsing numbers
 * out of each keyframe string — and it cannot parse `oklch()`. Our ramp mixes
 * both formats (`--chart-1` resolves to a hex brand token → 4 rgba numbers;
 * `--chart-2..8` are oklch → 3 numbers), so any chart whose series span the two
 * throws "The arity of each output value must be equal" on every transition.
 *
 * Turning the animation off is the fix rather than a workaround: DESIGN.md asks
 * for flat charts that "favor comparison over spectacle" and motion that is
 * short and mechanical, so a spring-tweened bar was never the intended register.
 * It also keeps the ramp authored in oklch, which is what the contrast math for
 * the slice labels is computed against.
 *
 * Spread into any nivo chart: <ResponsiveLine {...nivoMotion} />.
 */
export const nivoMotion = { animate: false } as const;

// Bar chrome shared by the nivo bar charts — a sheet-colored hairline between
// stacked segments and softly squared corners so bars read as printed figures,
// not stickers. Carries `nivoMotion`. Spread into <ResponsiveBar {...nivoBarChrome}>.
export const nivoBarChrome = {
  borderWidth: 1,
  borderColor: "var(--card)",
  borderRadius: 2,
  ...nivoMotion,
} as const;

// Value axis for the currency bar charts. Nivo otherwise emits a tick per
// gridline, and full "$120,000"-style labels collide once the range grows —
// cap the count and use compact "$120K" labels. Spread extra props alongside:
// axisBottom={nivoCurrencyAxis}.
export const nivoCurrencyAxis = {
  tickValues: 5,
  format: (v: number) => formatCompactCurrency(v),
} as const;

/**
 * How a series is drawn when it is not settled fact: `hatch` for projected,
 * committed or unreconciled amounts, `dots` for scenarios and estimates.
 */
export type SunroomPattern = "hatch" | "dots";

type SunroomPatternDatum = {
  id?: string | number;
  indexValue?: string | number;
};

/**
 * What nivo hands a fill matcher. Pie and line datums carry `id` themselves;
 * bars are typed as `ComputedBarDatum`, but nivo's bar binding passes its
 * `data` (the datum with `id` and `indexValue`), so read whichever holds them.
 */
type NivoFillDatum = SunroomPatternDatum & { data?: unknown };

function patternDatum(datum: NivoFillDatum): SunroomPatternDatum {
  if (datum.id !== undefined) return datum;
  if (typeof datum.data !== "object" || datum.data === null) return datum;
  const inner: { id?: unknown; indexValue?: unknown } = datum.data;
  const read = (value: unknown) =>
    typeof value === "string" || typeof value === "number" ? value : undefined;
  return { id: read(inner.id), indexValue: read(inner.indexValue) };
}

type SunroomPatternSeries = {
  /** The nivo datum id the pattern fills: a bar key, a slice id, a node id. */
  key: string;
  color: string;
  pattern: SunroomPattern;
  /** Matches other than by `id`, such as one bar of a single-key chart by its index. */
  match?: (datum: SunroomPatternDatum) => boolean;
};

function patternId(key: string, pattern: SunroomPattern) {
  return `sunroom-${pattern}-${key.replaceAll(/[^A-Za-z0-9_-]/gu, "_")}`;
}

/**
 * Nivo's native SVG `<pattern>` defs and fill rules for the series that are
 * not settled fact. Each series keeps its own hue as the stroke over the sheet
 * color, so a hatched bar still reads as its legend swatch. Spread the result
 * into any nivo chart that accepts `defs`/`fill`:
 * `<ResponsiveBar {...sunroomHatchDefs(series)} />`.
 */
export function sunroomHatchDefs(series: readonly SunroomPatternSeries[]) {
  const defs = series.map(({ key, color, pattern }) =>
    pattern === "hatch"
      ? {
          id: patternId(key, pattern),
          type: "patternLines" as const,
          background: "var(--card)",
          color,
          rotation: -45,
          lineWidth: 2.5,
          spacing: 5,
        }
      : {
          id: patternId(key, pattern),
          type: "patternDots" as const,
          background: "var(--card)",
          color,
          size: 3,
          padding: 2,
          stagger: true,
        },
  );
  const fill = series.map(({ key, pattern, match }) => ({
    match: (datum: NivoFillDatum) => {
      const resolved = patternDatum(datum);
      return match ? match(resolved) : resolved.id === key;
    },
    id: patternId(key, pattern),
  }));
  return { defs, fill };
}
